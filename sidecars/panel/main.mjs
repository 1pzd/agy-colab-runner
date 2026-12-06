/**
 * Colab Runner Sidecar 后端入口。
 * - 宿主模式下通过 sidecar_sdk 提供侧边栏 Web UI（AUX_PANE）与同端口控制 API，
 *   并启动 CDP 控制器在顶部工具栏 SlashDeck 左侧挂载快捷按钮与浮动控制台；
 * - 传入 --standalone [--port 18766] 时以标准 node:http 启动独立服务，供本地测试与调试使用。
 */

import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  clearConnection,
  connectColab,
  deletePreset,
  deleteRemote,
  downloadPath,
  execCommand,
  getBootstrapScript,
  getConnectionInfo,
  getJobLogs,
  getStatus,
  listFiles,
  listJobs,
  loadPresets,
  mkdirRemote,
  prepareDriveDataset,
  previewRemoteFile,
  renameRemote,
  savePreset,
  scanDriveDatasets,
  startJob,
  stopJob,
  uploadPath,
} from "../../server/colab-client.mjs";
import { createCdpOverlayManager } from "./cdp-overlay.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate",
};

async function readStaticFile(filename) {
  return fs.readFile(path.join(__dirname, filename), "utf-8");
}

async function buildPanelState() {
  const presets = await loadPresets();
  const conn = await getConnectionInfo();
  if (!conn) {
    return {
      ok: true,
      connected: false,
      url: null,
      connectedAt: null,
      status: null,
      jobs: [],
      presets,
      bridgeError: null,
    };
  }

  try {
    const [status, jobsResp] = await Promise.all([getStatus(), listJobs()]);
    return {
      ok: true,
      connected: true,
      url: conn.url,
      connectedAt: conn.connectedAt || null,
      status,
      jobs: Array.isArray(jobsResp?.jobs) ? jobsResp.jobs : [],
      presets,
      bridgeError: null,
    };
  } catch (err) {
    return {
      ok: true,
      connected: false,
      url: conn.url,
      connectedAt: conn.connectedAt || null,
      status: null,
      jobs: [],
      presets,
      bridgeError: err?.message || String(err),
    };
  }
}

async function handleAction(action, body = {}, onStateChanged = null) {
  switch (action) {
    case "getBootstrap":
      return {
        ok: true,
        script: await getBootstrapScript(),
      };

    case "getState":
      return buildPanelState();

    case "connect": {
      const res = await connectColab(body || {});
      await onStateChanged?.();
      return res;
    }

    case "disconnect": {
      const res = { ok: true, ...(await clearConnection()) };
      await onStateChanged?.();
      return res;
    }

    case "startJob": {
      let syncResult = null;
      let datasetResult = null;
      const syncLocal = String(body.sync_local_path || "").trim();
      const syncRemote =
        String(body.sync_remote_path || "").trim() ||
        String(body.cwd || "").trim() ||
        "/content";
      if (syncLocal) {
        syncResult = await uploadPath({
          local_path: syncLocal,
          remote_path: syncRemote,
        });
      }

      const jobEnv = body.env && typeof body.env === "object" ? { ...body.env } : {};
      const datasetDrive = String(body.dataset_drive_path || "").trim();
      if (datasetDrive) {
        datasetResult = await prepareDriveDataset({
          drive_path: datasetDrive,
          target_path: body.dataset_local_path,
          mode: body.dataset_mode || "env_only",
        });
        if (datasetResult?.resolved_path) {
          jobEnv.DATASET_DIR = datasetResult.resolved_path;
        }
        jobEnv.DRIVE_DATASET_PATH = datasetDrive;
      }

      const job = await startJob({
        name: body.name,
        command: body.command,
        cwd: body.cwd,
        env: Object.keys(jobEnv).length > 0 ? jobEnv : undefined,
      });
      await onStateChanged?.();
      return {
        ok: true,
        syncResult,
        datasetResult,
        job,
      };
    }

    case "jobLogs":
      return {
        ok: true,
        ...(await getJobLogs(body)),
      };

    case "stopJob": {
      const res = { ok: true, ...(await stopJob(body)) };
      await onStateChanged?.();
      return res;
    }

    case "exec":
      return {
        ok: true,
        ...(await execCommand(body)),
      };

    case "upload":
      return {
        ok: true,
        ...(await uploadPath(body)),
      };

    case "download":
      return {
        ok: true,
        ...(await downloadPath(body)),
      };

    case "listFiles":
      return {
        ok: true,
        ...(await listFiles(body)),
      };

    case "mkdir":
      return mkdirRemote(body);

    case "rename":
      return renameRemote(body);

    case "deleteFile":
      return deleteRemote(body);

    case "previewFile":
      return previewRemoteFile(body);

    case "scanDriveDatasets":
      return scanDriveDatasets(body);

    case "prepareDriveDataset":
      return prepareDriveDataset(body);

    case "savePreset": {
      const res = await savePreset(body);
      await onStateChanged?.();
      return res;
    }

    case "deletePreset": {
      const res = await deletePreset(body.id);
      await onStateChanged?.();
      return res;
    }

    default:
      throw new Error(`未知操作: ${action}`);
  }
}

function createApiRoutes(onStateChanged = null) {
  return [
    { method: "GET", path: "/api/bootstrap", handler: () => handleAction("getBootstrap", {}, onStateChanged) },
    { method: "GET", path: "/api/state", handler: () => handleAction("getState", {}, onStateChanged) },
    { method: "POST", path: "/api/connect", handler: (b) => handleAction("connect", b, onStateChanged) },
    { method: "POST", path: "/api/disconnect", handler: (b) => handleAction("disconnect", b, onStateChanged) },
    { method: "POST", path: "/api/jobs/start", handler: (b) => handleAction("startJob", b, onStateChanged) },
    { method: "POST", path: "/api/jobs/logs", handler: (b) => handleAction("jobLogs", b, onStateChanged) },
    { method: "POST", path: "/api/jobs/stop", handler: (b) => handleAction("stopJob", b, onStateChanged) },
    { method: "POST", path: "/api/exec", handler: (b) => handleAction("exec", b, onStateChanged) },
    { method: "POST", path: "/api/upload", handler: (b) => handleAction("upload", b, onStateChanged) },
    { method: "POST", path: "/api/download", handler: (b) => handleAction("download", b, onStateChanged) },
    { method: "POST", path: "/api/files/list", handler: (b) => handleAction("listFiles", b, onStateChanged) },
    { method: "POST", path: "/api/files/mkdir", handler: (b) => handleAction("mkdir", b, onStateChanged) },
    { method: "POST", path: "/api/files/rename", handler: (b) => handleAction("rename", b, onStateChanged) },
    { method: "POST", path: "/api/files/delete", handler: (b) => handleAction("deleteFile", b, onStateChanged) },
    { method: "POST", path: "/api/files/preview", handler: (b) => handleAction("previewFile", b, onStateChanged) },
    { method: "POST", path: "/api/drive/datasets", handler: (b) => handleAction("scanDriveDatasets", b, onStateChanged) },
    { method: "POST", path: "/api/drive/prepare", handler: (b) => handleAction("prepareDriveDataset", b, onStateChanged) },
    { method: "POST", path: "/api/presets/save", handler: (b) => handleAction("savePreset", b, onStateChanged) },
    { method: "POST", path: "/api/presets/delete", handler: (b) => handleAction("deletePreset", b, onStateChanged) },
  ];
}

async function safeInvoke(handler, data) {
  try {
    return await handler(data);
  } catch (err) {
    return {
      ok: false,
      error: err?.message || String(err),
    };
  }
}

function getArgPort(defaultPort = 18766) {
  const idx = process.argv.indexOf("--port");
  if (idx !== -1 && process.argv[idx + 1]) {
    const parsed = Number(process.argv[idx + 1]);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return defaultPort;
}

function startHostWatchdog({ lsAddress, onShutdown }) {
  const addr = String(lsAddress || "").trim();
  if (!addr || addr === "test.invalid") return { stop: () => {} };

  let failCount = 0;
  let stopped = false;
  const timer = setInterval(async () => {
    if (stopped) return;
    try {
      const res = await fetch(`http://${addr}/healthz`, { signal: AbortSignal.timeout(2000) });
      if (res.ok) {
        failCount = 0;
        return;
      }
      failCount += 1;
    } catch {
      failCount += 1;
    }
    if (failCount >= 2 && !stopped) {
      stopped = true;
      clearInterval(timer);
      onShutdown();
    }
  }, 3000);
  timer.unref?.();

  return {
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
}

async function startStandaloneServer() {
  const port = getArgPort(18766);
  const routes = createApiRoutes(null);

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || "/", `http://127.0.0.1:${port}`);
    const pathname = reqUrl.pathname;
    const method = (req.method || "GET").toUpperCase();

    if (method === "GET" && (pathname === "/" || pathname === "/index.html")) {
      const html = await readStaticFile("index.html");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", ...NO_STORE_HEADERS });
      res.end(html);
      return;
    }
    if (method === "GET" && pathname === "/styles.css") {
      const css = await readStaticFile("styles.css");
      res.writeHead(200, { "Content-Type": "text/css; charset=utf-8", ...NO_STORE_HEADERS });
      res.end(css);
      return;
    }
    if (method === "GET" && pathname === "/app.js") {
      const js = await readStaticFile("app.js");
      res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8", ...NO_STORE_HEADERS });
      res.end(js);
      return;
    }

    const route = routes.find((r) => r.method === method && r.path === pathname);
    if (!route) {
      res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: false, error: `未知路由: ${method} ${pathname}` }));
      return;
    }

    let bodyData = {};
    if (method === "POST") {
      const chunks = [];
      for await (const chunk of req) {
        chunks.push(chunk);
      }
      const rawBody = Buffer.concat(chunks).toString("utf-8").trim();
      if (rawBody) {
        try {
          bodyData = JSON.parse(rawBody);
        } catch (err) {
          res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: false, error: `JSON 解析失败: ${err.message}` }));
          return;
        }
      }
    }

    const result = await safeInvoke(route.handler, bodyData);
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", ...NO_STORE_HEADERS });
    res.end(JSON.stringify(result));
  });

  server.listen(port, "127.0.0.1", () => {
    console.log(`SIDECAR_STANDALONE_READY http://127.0.0.1:${port}`);
  });
}

async function startSidecarSdkServer() {
  const { Response, SidecarApp } = await import("sidecar_sdk");
  const app = new SidecarApp();

  let overlay = null;
  const pushState = () => overlay?.pushStateToAllPages().catch(() => {});

  overlay = createCdpOverlayManager({
    getState: buildPanelState,
    onBridgeRequest: (action, payload) => handleAction(action, payload, pushState),
  });

  app.page("/", async () => {
    const html = await readStaticFile("index.html");
    return new Response(html, {
      contentType: "text/html; charset=utf-8",
      headers: NO_STORE_HEADERS,
    });
  });

  app.page("/styles.css", async () => {
    const css = await readStaticFile("styles.css");
    return new Response(css, {
      contentType: "text/css; charset=utf-8",
      headers: NO_STORE_HEADERS,
    });
  });

  app.page("/app.js", async () => {
    const js = await readStaticFile("app.js");
    return new Response(js, {
      contentType: "application/javascript; charset=utf-8",
      headers: NO_STORE_HEADERS,
    });
  });

  for (const route of createApiRoutes(pushState)) {
    app.api(
      route.path,
      (data) => safeInvoke(route.handler, data),
      route.method
    );
  }

  let shuttingDown = false;
  let watchdog = null;

  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    const forceTimer = setTimeout(() => process.exit(0), 2000);
    forceTimer.unref?.();
    try {
      watchdog?.stop();
      await overlay.cleanupAllPages();
      await app.close?.();
    } catch {
      // ignore
    } finally {
      clearTimeout(forceTimer);
      process.exit(0);
    }
  };

  process.on("SIGTERM", () => {
    void shutdown();
  });
  process.on("SIGINT", () => {
    void shutdown();
  });
  process.stdin?.on?.("close", () => {
    void shutdown();
  });

  watchdog = startHostWatchdog({
    lsAddress: process.env.ANTIGRAVITY_LS_ADDRESS,
    onShutdown: () => {
      void shutdown();
    },
  });

  overlay.start(4000);
  await app.run();
}

if (process.argv.includes("--standalone")) {
  await startStandaloneServer();
} else {
  await startSidecarSdkServer();
}
