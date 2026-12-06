/**
 * @fileoverview Colab Runner 轻量零依赖 CDP 控制器。
 * 使用纯 Node 原生 RFC6455 WebSocket 连接 Antigravity 主窗口，
 * 负责向顶部工具栏（SlashDeck 左侧）挂载快捷按键并双向同步 Colab 状态与训练控制请求。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLIENT_SCRIPT_PATH = path.join(__dirname, 'injected-client.js');

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const SIDECAR_TITLE_RE =
  /^(?:(?:AGY\s+)?Claude\s+Studio|AGY\s+Claude\s+Style(?:\s+Studio)?|Antigravity\s+UI\s+(?:增强|增強|Enhanced|強化)|(?:Antigravity\s+)?Usage\s+Monitor|Swarm\s+Board|SlashDeck|斜杠命令手册|Colab\s+Runner)\s*$/i;

export function isLoopbackHttpUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || '').trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export function isAntigravityMainTarget(t) {
  if (!t || typeof t !== 'object' || !t.webSocketDebuggerUrl) return false;
  const type = String(t.type || '').trim().toLowerCase();
  const url = String(t.url || '').trim();
  const title = String(t.title || '').trim();
  if (!url) return false;
  if (/^(?:devtools|chrome|chrome-extension|data|about|vscode-webview|plugin|agy-favicon):/i.test(url)) return false;
  if (/sharedProcess\.html/i.test(url)) return false;

  let pathname = url;
  try {
    pathname = new URL(url).pathname || '';
  } catch {}
  if (/\/sidecars?\//i.test(pathname)) return false;
  if (SIDECAR_TITLE_RE.test(title) && !/\/c\/[0-9a-f-]{36}(?:[/?#]|$)/i.test(pathname)) return false;

  if (type !== 'page') {
    return (
      (type === 'iframe' || type === 'webview') &&
      isLoopbackHttpUrl(url) &&
      (/[?&]extension(?:View|Variant)=/i.test(url) ||
        /\/c\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?:[/?#]|$)/i.test(url))
    );
  }
  if (/^https?:/i.test(url)) return isLoopbackHttpUrl(url);
  return /^(?:file|vscode-file):\/\//i.test(url);
}

export function resolvePortCandidates() {
  const isWin = process.platform === 'win32';
  const isMac = process.platform === 'darwin';
  const appData = isMac
    ? path.join(os.homedir(), 'Library', 'Application Support')
    : isWin
    ? process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming')
    : process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');

  if (isMac) {
    return [
      path.join(appData, 'Antigravity', 'DevToolsActivePort'),
      path.join(appData, 'Antigravity IDE', 'DevToolsActivePort'),
    ];
  }
  if (isWin) {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return Array.from(
      new Set([
        path.join(appData, 'Antigravity', 'DevToolsActivePort'),
        path.join(localAppData, 'Antigravity', 'DevToolsActivePort'),
        path.join(appData, 'Antigravity IDE', 'DevToolsActivePort'),
        path.join(localAppData, 'Antigravity IDE', 'DevToolsActivePort'),
      ])
    );
  }
  return [
    path.join(appData, 'Antigravity', 'DevToolsActivePort'),
    path.join(appData, 'Antigravity IDE', 'DevToolsActivePort'),
  ];
}

export function readActiveCdpPorts() {
  if (process.env.AG_CDP_PORT) {
    const p = parseInt(process.env.AG_CDP_PORT, 10);
    return Number.isInteger(p) && p > 0 ? [p] : [];
  }
  const ports = [];
  const seen = new Set();
  for (const file of resolvePortCandidates()) {
    try {
      const content = fs.readFileSync(file, 'utf8');
      const port = parseInt(content.split(/\r?\n/)[0].trim(), 10);
      if (Number.isInteger(port) && port > 0 && !seen.has(port)) {
        seen.add(port);
        ports.push(port);
      }
    } catch {}
  }
  return ports;
}

/** 编码 RFC6455 客户端掩码帧 */
export function encodeWsFrame(opcode, payloadBuf, maskBytes = crypto.randomBytes(4)) {
  const len = payloadBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(6);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | len;
    maskBytes.copy(header, 2);
  } else if (len < 65536) {
    header = Buffer.alloc(8);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
    maskBytes.copy(header, 4);
  } else {
    header = Buffer.alloc(14);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
    maskBytes.copy(header, 10);
  }
  const masked = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i++) {
    masked[i] = payloadBuf[i] ^ maskBytes[i & 3];
  }
  return Buffer.concat([header, masked]);
}

/** 创建流式 RFC6455 帧解码器 */
export function createWsFrameDecoder({ onText, onPing, onClose }) {
  let buf = Buffer.alloc(0);
  let fragOpcode = 0;
  let fragChunks = [];

  return function push(chunk) {
    if (chunk && chunk.length) {
      buf = buf.length ? Buffer.concat([buf, chunk]) : Buffer.from(chunk);
    }
    while (buf.length >= 2) {
      const b0 = buf[0];
      const b1 = buf[1];
      const fin = Boolean(b0 & 0x80);
      const opcode = b0 & 0x0f;
      const masked = Boolean(b1 & 0x80);
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (buf.length < 4) return;
        payloadLen = buf.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (buf.length < 10) return;
        payloadLen = Number(buf.readBigUInt64BE(2));
        offset = 10;
      }

      const maskLen = masked ? 4 : 0;
      if (buf.length < offset + maskLen + payloadLen) return;

      let payload = buf.subarray(offset + maskLen, offset + maskLen + payloadLen);
      if (masked) {
        const m = buf.subarray(offset, offset + 4);
        const unmasked = Buffer.allocUnsafe(payloadLen);
        for (let i = 0; i < payloadLen; i++) unmasked[i] = payload[i] ^ m[i & 3];
        payload = unmasked;
      } else {
        payload = Buffer.from(payload);
      }
      buf = buf.subarray(offset + maskLen + payloadLen);

      if (opcode === 0x8) {
        onClose?.();
        return;
      }
      if (opcode === 0x9) {
        onPing?.(payload);
        continue;
      }
      if (opcode === 0xA) continue;

      if (opcode !== 0) {
        fragOpcode = opcode;
        fragChunks = [payload];
      } else {
        fragChunks.push(payload);
      }

      if (fin) {
        const full = fragChunks.length === 1 ? fragChunks[0] : Buffer.concat(fragChunks);
        fragChunks = [];
        if (fragOpcode === 0x1) {
          onText?.(full.toString('utf8'));
        }
      }
    }
  };
}

function openRfc6455Socket(wsUrl, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(wsUrl);
    const key = crypto.randomBytes(16).toString('base64');
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        req.destroy();
        reject(new Error('CDP WebSocket connect timeout'));
      }
    }, timeoutMs);

    const req = http.request({
      hostname: parsed.hostname,
      port: Number(parsed.port || 80),
      path: `${parsed.pathname}${parsed.search}`,
      method: 'GET',
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Key': key,
        'Sec-WebSocket-Version': '13',
      },
    });

    req.on('error', (err) => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        reject(err);
      }
    });

    req.on('upgrade', (_res, socket, head) => {
      clearTimeout(timer);
      if (settled) {
        socket.destroy();
        return;
      }
      settled = true;

      let closed = false;
      const onMsgCbs = new Set();
      const onCloseCbs = new Set();

      const emitClose = () => {
        if (closed) return;
        closed = true;
        for (const cb of onCloseCbs) {
          try { cb(); } catch {}
        }
      };

      const pushChunk = createWsFrameDecoder({
        onText(text) {
          for (const cb of onMsgCbs) {
            try { cb(text); } catch {}
          }
        },
        onPing(payload) {
          try { socket.write(encodeWsFrame(0xA, payload)); } catch {}
        },
        onClose() {
          try { socket.end(encodeWsFrame(0x8, Buffer.alloc(0))); } catch {}
          socket.destroy();
          emitClose();
        },
      });

      socket.on('data', pushChunk);
      socket.on('close', emitClose);
      socket.on('error', emitClose);
      if (head && head.length) pushChunk(head);

      resolve({
        get isOpen() { return !closed && !socket.destroyed; },
        sendText(text) {
          if (closed || socket.destroyed) throw new Error('WebSocket closed');
          socket.write(encodeWsFrame(0x1, Buffer.from(String(text), 'utf8')));
        },
        close() {
          if (closed) return;
          try { socket.write(encodeWsFrame(0x8, Buffer.alloc(0))); } catch {}
          socket.destroy();
          emitClose();
        },
        onMessage(cb) { onMsgCbs.add(cb); },
        onClose(cb) { onCloseCbs.add(cb); },
      });
    });

    req.end();
  });
}

class MiniCdpSession {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.sock = null;
    this.nextId = 1;
    this.pending = new Map();
    this.eventHandlers = new Map();
    this.closed = false;
  }

  async connect(timeoutMs = 3000) {
    const sock = await openRfc6455Socket(this.wsUrl, timeoutMs);
    this.sock = sock;

    sock.onMessage((text) => {
      let msg = null;
      try {
        msg = JSON.parse(text);
      } catch {
        return;
      }
      if (typeof msg?.id === 'number') {
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) entry.reject(new Error(msg.error.message || 'CDP error'));
        else entry.resolve(msg.result);
      } else if (msg?.method) {
        const list = this.eventHandlers.get(msg.method);
        if (list) {
          for (const fn of list) {
            try { fn(msg.params); } catch {}
          }
        }
      }
    });

    sock.onClose(() => {
      this.closed = true;
      for (const entry of this.pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(new Error('CDP WebSocket closed'));
      }
      this.pending.clear();
    });

    return this;
  }

  on(method, handler) {
    if (!this.eventHandlers.has(method)) this.eventHandlers.set(method, new Set());
    this.eventHandlers.get(method).add(handler);
  }

  send(method, params = {}, timeoutMs = 6000) {
    if (this.closed || !this.sock || !this.sock.isOpen) {
      return Promise.reject(new Error('CDP session not open'));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.sock.sendText(JSON.stringify({ id, method, params }));
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(err);
      }
    });
  }

  async evaluate(expression, returnByValue = true) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      returnByValue,
      awaitPromise: false,
    });
    if (res?.exceptionDetails) {
      throw new Error(res.exceptionDetails.text || 'Runtime.evaluate exception');
    }
    return res?.result?.value;
  }

  close() {
    this.closed = true;
    try { this.sock?.close(); } catch {}
  }
}

export function createCdpOverlayManager({ getState, onBridgeRequest }) {
  const sessions = new Map();
  let pollTimer = null;
  let polling = false;
  let stopped = false;

  function readClientBundle() {
    const code = fs.readFileSync(CLIENT_SCRIPT_PATH, 'utf8');
    const hash = crypto.createHash('sha1').update(code).digest('hex').slice(0, 12);
    return { code, hash };
  }

  async function syncSessionPage(record, forceInject = false) {
    const { session, target } = record;
    if (session.closed) return;
    const { code, hash } = readClientBundle();
    const exists = await session.evaluate('Boolean(window.__agColabRunnerRuntime)').catch(() => false);
    if (forceInject || !exists || record.scriptHash !== hash) {
      await session.evaluate(code, false);
      record.scriptHash = hash;
    }
    const statePayload = await getState();
    await session.evaluate(
      `window.__agColabRunnerRuntime?.setState(${JSON.stringify(statePayload)})`,
      false
    );
    record.lastTitle = target?.title || '';
  }

  async function ensureConnectedAndSynced() {
    if (stopped || polling) return;
    polling = true;
    try {
      const ports = readActiveCdpPorts();
      const activeUrls = new Set();

      for (const port of ports) {
        let list = [];
        try {
          const res = await fetch(`http://127.0.0.1:${port}/json/list`, {
            signal: AbortSignal.timeout(1500),
          });
          if (!res.ok) continue;
          const raw = await res.json();
          if (Array.isArray(raw)) list = raw.filter(isAntigravityMainTarget);
        } catch {
          continue;
        }

        for (const target of list) {
          const wsUrl = target.webSocketDebuggerUrl;
          activeUrls.add(wsUrl);
          let record = sessions.get(wsUrl);
          if (!record || record.session.closed) {
            try {
              const session = await new MiniCdpSession(wsUrl).connect(2500);
              record = { session, scriptHash: '', target };
              sessions.set(wsUrl, record);

              await session.send('Runtime.enable').catch(() => {});
              await session.send('Runtime.addBinding', { name: '__agColabRunnerBridge' }).catch(() => {});

              session.on('Runtime.bindingCalled', (params) => {
                if (params?.name !== '__agColabRunnerBridge') return;
                let msg = null;
                try {
                  msg = JSON.parse(params.payload || '{}');
                } catch {}
                if (!msg || !msg.reqId) return;

                Promise.resolve()
                  .then(() => onBridgeRequest?.(msg.action, msg.payload || {}))
                  .then((result) => ({ ok: true, ...(result && typeof result === 'object' ? result : { data: result }) }))
                  .catch((err) => ({ ok: false, error: err?.message || String(err) }))
                  .then((reply) => {
                    if (session.closed) return;
                    return session
                      .evaluate(
                        `window.__agColabRunnerRuntime?.resolveRequest(${JSON.stringify(msg.reqId)}, ${JSON.stringify(reply)})`,
                        false
                      )
                      .catch(() => {});
                  });
              });

              session.on('Runtime.executionContextsCleared', () => {
                if (!stopped) {
                  setTimeout(() => void syncSessionPage(record, true).catch(() => {}), 250);
                }
              });

              await syncSessionPage(record, true);
            } catch {
              sessions.delete(wsUrl);
            }
          } else {
            record.target = target;
            await syncSessionPage(record, false).catch(() => {
              record.session.close();
              sessions.delete(wsUrl);
            });
          }
        }
      }

      for (const [wsUrl, record] of sessions.entries()) {
        if (!activeUrls.has(wsUrl) || record.session.closed) {
          record.session.close();
          sessions.delete(wsUrl);
        }
      }
    } finally {
      polling = false;
    }
  }

  async function pushStateToAllPages() {
    const statePayload = await getState();
    const serialized = JSON.stringify(statePayload);
    for (const [wsUrl, record] of sessions.entries()) {
      if (record.session.closed) {
        sessions.delete(wsUrl);
        continue;
      }
      await record.session
        .evaluate(`window.__agColabRunnerRuntime?.setState(${serialized})`, false)
        .catch(() => {});
    }
  }

  async function cleanupAllPages() {
    stopped = true;
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    const tasks = [];
    for (const [wsUrl, record] of sessions.entries()) {
      tasks.push(
        record.session
          .evaluate('typeof window.__agColabRunnerCleanup === "function" && window.__agColabRunnerCleanup()', false)
          .catch(() => {})
          .finally(() => {
            record.session.close();
            sessions.delete(wsUrl);
          })
      );
    }
    await Promise.allSettled(tasks);
  }

  function start(intervalMs = 4000) {
    stopped = false;
    void ensureConnectedAndSynced();
    if (!pollTimer) {
      pollTimer = setInterval(() => {
        void ensureConnectedAndSynced();
      }, intervalMs);
      pollTimer.unref?.();
    }
  }

  return {
    start,
    ensureConnectedAndSynced,
    pushStateToAllPages,
    cleanupAllPages,
    getConnectedCount: () => sessions.size,
  };
}
