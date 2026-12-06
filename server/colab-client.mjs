/**
 * Colab Runner 共享核心客户端与状态持久化模块。
 * 同时服务于 MCP Server 与 Sidecar Web UI 后端。
 */

import fs from "node:fs/promises";
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const PLUGIN_ROOT = path.resolve(__dirname, "..");
export const STATE_DIR = path.join(PLUGIN_ROOT, ".state");
export const CONNECTION_FILE = path.join(STATE_DIR, "connection.json");
export const PRESETS_FILE = path.join(STATE_DIR, "presets.json");
export const BRIDGE_SCRIPT_FILE = path.join(PLUGIN_ROOT, "colab", "colab_bridge.py");

export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
export const DEFAULT_EXCLUDES = [
  ".git",
  "node_modules",
  "__pycache__",
  ".venv",
  "venv",
  ".mypy_cache",
  ".pytest_cache",
  "*.pyc",
];

// ==================== 连接配置与文本解析 ====================

export function normalizeUrl(rawUrl) {
  const trimmed = String(rawUrl || "").trim().replace(/\/+$/, "");
  if (!/^https?:\/\/.+/i.test(trimmed)) {
    throw new Error("URL 格式无效，必须以 http:// 或 https:// 开头");
  }
  return trimmed;
}

/**
 * 从用户粘贴的整段文本中自动提取 URL 和 Token。
 * 支持形如：`连接 Colab：URL=https://xxx.trycloudflare.com Token=abc123` 等多行格式。
 */
export function parseConnectionText(rawText) {
  const text = String(rawText || "").trim();
  if (!text) {
    return { url: "", token: "" };
  }
  const urlMatch = /https?:\/\/[^\s"'<>]+/i.exec(text);
  const url = urlMatch ? urlMatch[0].replace(/[.,;)\]]+$/, "").replace(/\/+$/, "") : "";

  const tokenMatch =
    /(?:token|bearer)\s*[=:\s]\s*([a-zA-Z0-9._~+/-]{8,})/i.exec(text) ||
    /\b([a-f0-9]{24,})\b/i.exec(text);
  const token = tokenMatch ? tokenMatch[1].trim() : "";

  return { url, token };
}

export async function getConnectionInfo() {
  try {
    const raw = await fs.readFile(CONNECTION_FILE, "utf-8");
    const parsed = JSON.parse(raw);
    if (!parsed?.url || !parsed?.token) {
      return null;
    }
    return parsed;
  } catch (err) {
    if (err?.code === "ENOENT") {
      return null;
    }
    throw new Error(`读取连接配置失败: ${err.message}`);
  }
}

export async function loadConnection() {
  const conn = await getConnectionInfo();
  if (!conn) {
    throw new Error(
      "尚未连接任何 Colab 实例。请先获取引导脚本并在 Colab 运行，再填入 URL 与 Token 建立连接。"
    );
  }
  return conn;
}

export async function saveConnection(url, token) {
  await fs.mkdir(STATE_DIR, { recursive: true });
  const payload = {
    url,
    token,
    connectedAt: new Date().toISOString(),
  };
  await fs.writeFile(CONNECTION_FILE, JSON.stringify(payload, null, 2), "utf-8");
  return payload;
}

export async function clearConnection() {
  await fs.rm(CONNECTION_FILE, { force: true }).catch(() => {});
  return { disconnected: true };
}

// ==================== 引导脚本与本地打包 ====================

export async function getBootstrapScript() {
  return fs.readFile(BRIDGE_SCRIPT_FILE, "utf-8");
}

function runLocalTar(args, contextLabel) {
  const result = spawnSync("tar", args, { encoding: "utf-8" });
  if (result.error) {
    throw new Error(`${contextLabel}失败：未能调用系统 tar 命令 (${result.error.message})`);
  }
  if (result.status !== 0) {
    const errOut = (result.stderr || result.stdout || "").trim();
    throw new Error(`${contextLabel}失败 (exit=${result.status}): ${errOut}`);
  }
}

// ==================== HTTP Bridge 调用 ====================

export async function requestBridge(conn, method, endpoint, body = null, timeoutMs = 180_000) {
  const targetUrl = `${conn.url}${endpoint}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  const headers = {
    Authorization: `Bearer ${conn.token}`,
    Accept: "application/json",
  };
  let payloadStr;
  if (body !== null) {
    headers["Content-Type"] = "application/json";
    payloadStr = JSON.stringify(body);
  }

  let res;
  try {
    res = await fetch(targetUrl, {
      method,
      headers,
      body: payloadStr,
      signal: controller.signal,
    });
  } catch (err) {
    clearTimeout(timer);
    if (err?.name === "AbortError") {
      throw new Error(
        `请求 Colab 桥接超时（>${Math.round(timeoutMs / 1000)}秒）。如果是长命令请改用后台训练任务，或检查 Colab 单元格是否仍在运行。`
      );
    }
    throw new Error(
      `无法连接到 Colab 隧道 (${conn.url}): ${err.message}。请确认 Colab 中的引导单元格仍在运行；若已重开运行时，请重新运行引导脚本并更新连接。`
    );
  }
  clearTimeout(timer);

  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = null;
  }

  if (!res.ok) {
    if (res.status === 401) {
      throw new Error("鉴权失败 (401)：Token 不匹配或 Colab 服务已重启，请用最新的 URL 与 Token 重新连接。");
    }
    if (res.status === 502 || res.status === 530 || res.status === 503) {
      throw new Error(
        `Cloudflare 隧道当前不可达 (HTTP ${res.status})：Colab 运行时可能已休眠或引导单元格已停止，请重新运行引导单元格并更新连接。`
      );
    }
    const detail = data?.error || text.slice(0, 300) || `HTTP ${res.status}`;
    throw new Error(`Colab 接口返回错误 (HTTP ${res.status}): ${detail}`);
  }

  return data ?? {};
}

export async function connectColab({ url, token, rawText } = {}) {
  let finalUrl = url ? String(url).trim() : "";
  let finalToken = token ? String(token).trim() : "";

  if ((!finalUrl || !finalToken) && rawText) {
    const parsed = parseConnectionText(rawText);
    if (!finalUrl) finalUrl = parsed.url;
    if (!finalToken) finalToken = parsed.token;
  }

  const normalizedUrl = normalizeUrl(finalUrl);
  if (!finalToken) {
    throw new Error("Token 不能为空");
  }

  const status = await requestBridge({ url: normalizedUrl, token: finalToken }, "GET", "/status", null, 30_000);
  await saveConnection(normalizedUrl, finalToken);
  return {
    connected: true,
    url: normalizedUrl,
    saved_to: CONNECTION_FILE,
    status,
  };
}

export async function getStatus() {
  const conn = await loadConnection();
  return requestBridge(conn, "GET", "/status", null, 30_000);
}

export async function execCommand({ command, cwd, timeout_sec, env } = {}) {
  const conn = await loadConnection();
  const cmd = String(command || "").trim();
  if (!cmd) {
    throw new Error("command 不能为空");
  }
  const timeoutSec = Number(timeout_sec ?? 120);
  const httpTimeoutMs = Math.max(30_000, Math.min(timeoutSec, 1800) * 1000 + 15_000);
  return requestBridge(
    conn,
    "POST",
    "/exec",
    {
      command: cmd,
      cwd,
      timeout: timeoutSec,
      env,
    },
    httpTimeoutMs
  );
}

export async function uploadPath({ local_path, remote_path, exclude } = {}) {
  const conn = await loadConnection();
  const localPath = path.resolve(String(local_path || ""));
  const remotePath = String(remote_path || "").trim();
  if (!remotePath) {
    throw new Error("remote_path 不能为空");
  }
  if (!local_path || !fsSync.existsSync(localPath)) {
    throw new Error(`本地路径不存在: ${localPath}`);
  }
  const stat = await fs.stat(localPath);

  if (stat.isFile()) {
    if (stat.size > MAX_UPLOAD_BYTES) {
      throw new Error(
        `文件体积 (${(stat.size / (1024 * 1024)).toFixed(2)} MB) 超过单次上传 50 MB 上限，大文件请改用 Google Drive 或 Git。`
      );
    }
    const buf = await fs.readFile(localPath);
    return requestBridge(
      conn,
      "POST",
      "/files/upload",
      {
        remote_path: remotePath,
        content_base64: buf.toString("base64"),
        is_tar_gz: false,
      },
      180_000
    );
  }

  if (stat.isDirectory()) {
    const tmpArchive = path.join(
      os.tmpdir(),
      `colab-upload-${Date.now()}-${crypto.randomBytes(4).toString("hex")}.tar.gz`
    );
    const extraExcludes = Array.isArray(exclude) ? exclude.map(String) : [];
    const excludes = [...DEFAULT_EXCLUDES, ...extraExcludes];
    const tarArgs = [
      ...excludes.map((pat) => `--exclude=${pat}`),
      "-czf",
      tmpArchive,
      "-C",
      localPath,
      ".",
    ];

    try {
      runLocalTar(tarArgs, "打包本地目录");
      const archiveStat = await fs.stat(tmpArchive);
      if (archiveStat.size > MAX_UPLOAD_BYTES) {
        throw new Error(
          `目录压缩包体积 (${(archiveStat.size / (1024 * 1024)).toFixed(2)} MB) 超过 50 MB 上限，请通过 exclude 排除大文件或使用 Google Drive / Git。`
        );
      }
      const archiveBuf = await fs.readFile(tmpArchive);
      return await requestBridge(
        conn,
        "POST",
        "/files/upload",
        {
          remote_path: remotePath,
          content_base64: archiveBuf.toString("base64"),
          is_tar_gz: true,
        },
        240_000
      );
    } finally {
      await fs.rm(tmpArchive, { force: true }).catch(() => {});
    }
  }

  throw new Error(`不支持的本地路径类型: ${localPath}`);
}

export async function downloadPath({ remote_path, local_path } = {}) {
  const conn = await loadConnection();
  const remotePath = String(remote_path || "").trim();
  const localPath = path.resolve(String(local_path || ""));
  if (!remotePath) {
    throw new Error("remote_path 不能为空");
  }
  if (!local_path) {
    throw new Error("local_path 不能为空");
  }

  const res = await requestBridge(
    conn,
    "POST",
    "/files/download",
    { remote_path: remotePath },
    180_000
  );
  const rawBuf = Buffer.from(String(res.content_base64 || ""), "base64");

  if (!res.is_tar_gz) {
    await fs.mkdir(path.dirname(localPath), { recursive: true });
    await fs.writeFile(localPath, rawBuf);
    return {
      ok: true,
      remote_path: res.remote_path,
      local_path: localPath,
      is_tar_gz: false,
      bytes_written: rawBuf.length,
    };
  }

  await fs.mkdir(localPath, { recursive: true });
  const tmpArchive = path.join(
    os.tmpdir(),
    `colab-download-${Date.now()}-${crypto.randomBytes(4).toString("hex")}.tar.gz`
  );
  try {
    await fs.writeFile(tmpArchive, rawBuf);
    runLocalTar(["-xzf", tmpArchive, "-C", localPath], "解压远端目录压缩包");
    return {
      ok: true,
      remote_path: res.remote_path,
      local_path: localPath,
      is_tar_gz: true,
      archive_bytes: rawBuf.length,
    };
  } finally {
    await fs.rm(tmpArchive, { force: true }).catch(() => {});
  }
}

export async function listFiles({ remote_path, max_entries } = {}) {
  const conn = await loadConnection();
  return requestBridge(
    conn,
    "POST",
    "/files/list",
    {
      remote_path,
      max_entries,
    },
    30_000
  );
}

export async function mkdirRemote({ remote_path } = {}) {
  const conn = await loadConnection();
  const remotePath = String(remote_path || "").trim();
  if (!remotePath) {
    throw new Error("remote_path 不能为空");
  }
  return requestBridge(conn, "POST", "/files/mkdir", { remote_path: remotePath }, 30_000);
}

export async function renameRemote({ old_path, new_path } = {}) {
  const conn = await loadConnection();
  const oldPath = String(old_path || "").trim();
  const newPath = String(new_path || "").trim();
  if (!oldPath || !newPath) {
    throw new Error("old_path 与 new_path 均为必填项");
  }
  return requestBridge(
    conn,
    "POST",
    "/files/rename",
    { old_path: oldPath, new_path: newPath },
    30_000
  );
}

export async function deleteRemote({ remote_path } = {}) {
  const conn = await loadConnection();
  const remotePath = String(remote_path || "").trim();
  if (!remotePath) {
    throw new Error("remote_path 不能为空");
  }
  return requestBridge(conn, "POST", "/files/delete", { remote_path: remotePath }, 30_000);
}

export async function previewRemoteFile({ remote_path, max_bytes } = {}) {
  const conn = await loadConnection();
  const remotePath = String(remote_path || "").trim();
  if (!remotePath) {
    throw new Error("remote_path 不能为空");
  }
  return requestBridge(
    conn,
    "POST",
    "/files/preview",
    { remote_path: remotePath, max_bytes },
    30_000
  );
}

export async function scanDriveDatasets({ root, max_depth, max_items } = {}) {
  const conn = await loadConnection();
  return requestBridge(
    conn,
    "POST",
    "/drive/datasets",
    {
      root: root || "/content/drive/MyDrive",
      max_depth,
      max_items,
    },
    45_000
  );
}

export async function prepareDriveDataset({ drive_path, target_path, mode } = {}) {
  const conn = await loadConnection();
  const drivePath = String(drive_path || "").trim();
  if (!drivePath) {
    throw new Error("drive_path 不能为空");
  }
  return requestBridge(
    conn,
    "POST",
    "/drive/prepare_dataset",
    {
      drive_path: drivePath,
      target_path,
      mode: mode || "env_only",
    },
    300_000
  );
}

export async function startJob({ name, command, cwd, env } = {}) {
  const conn = await loadConnection();
  const jobName = String(name || "").trim();
  const jobCmd = String(command || "").trim();
  if (!jobName || !jobCmd) {
    throw new Error("name 与 command 均为必填项");
  }
  return requestBridge(
    conn,
    "POST",
    "/jobs/start",
    {
      name: jobName,
      command: jobCmd,
      cwd,
      env,
    },
    30_000
  );
}

export async function listJobs() {
  const conn = await loadConnection();
  return requestBridge(conn, "GET", "/jobs", null, 30_000);
}

export async function getJobLogs({ job_id, tail_lines, byte_offset } = {}) {
  const conn = await loadConnection();
  const jobId = String(job_id || "").trim();
  if (!jobId) {
    throw new Error("job_id 不能为空");
  }
  const tail = Number(tail_lines ?? 80);
  const offset = Number(byte_offset ?? -1);
  const endpoint = `/jobs/${encodeURIComponent(jobId)}/logs?tail=${encodeURIComponent(
    tail
  )}&offset=${encodeURIComponent(offset)}`;
  return requestBridge(conn, "GET", endpoint, null, 30_000);
}

export async function stopJob({ job_id } = {}) {
  const conn = await loadConnection();
  const jobId = String(job_id || "").trim();
  if (!jobId) {
    throw new Error("job_id 不能为空");
  }
  return requestBridge(
    conn,
    "POST",
    `/jobs/${encodeURIComponent(jobId)}/stop`,
    {},
    30_000
  );
}

// ==================== 训练预设管理 ====================

export async function loadPresets() {
  try {
    const raw = await fs.readFile(PRESETS_FILE, "utf-8");
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    if (err?.code === "ENOENT") {
      return [];
    }
    throw new Error(`读取训练预设失败: ${err.message}`);
  }
}

export async function savePreset({
  id,
  name,
  cwd,
  command,
  local_sync_path,
  remote_sync_path,
  dataset_drive_path,
  dataset_local_path,
  dataset_mode,
} = {}) {
  const presetName = String(name || "").trim();
  const presetCommand = String(command || "").trim();
  if (!presetName || !presetCommand) {
    throw new Error("预设名称与训练命令不能为空");
  }

  const presets = await loadPresets();
  const now = new Date().toISOString();
  const targetId = String(id || "").trim() || `preset-${crypto.randomBytes(4).toString("hex")}`;

  const item = {
    id: targetId,
    name: presetName,
    cwd: String(cwd || "").trim() || "/content",
    command: presetCommand,
    local_sync_path: String(local_sync_path || "").trim(),
    remote_sync_path: String(remote_sync_path || "").trim(),
    dataset_drive_path: String(dataset_drive_path || "").trim(),
    dataset_local_path: String(dataset_local_path || "").trim(),
    dataset_mode: String(dataset_mode || "").trim() || "env_only",
    updatedAt: now,
  };

  const existingIdx = presets.findIndex((p) => p.id === targetId);
  if (existingIdx >= 0) {
    presets[existingIdx] = item;
  } else {
    presets.unshift(item);
  }

  await fs.mkdir(STATE_DIR, { recursive: true });
  await fs.writeFile(PRESETS_FILE, JSON.stringify(presets, null, 2), "utf-8");
  return { ok: true, preset: item, presets };
}

export async function deletePreset(id) {
  const targetId = String(id || "").trim();
  if (!targetId) {
    throw new Error("预设 id 不能为空");
  }
  const presets = await loadPresets();
  const next = presets.filter((p) => p.id !== targetId);
  await fs.mkdir(STATE_DIR, { recursive: true });
  await fs.writeFile(PRESETS_FILE, JSON.stringify(next, null, 2), "utf-8");
  return { ok: true, deleted_id: targetId, presets: next };
}
