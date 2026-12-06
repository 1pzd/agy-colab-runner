#!/usr/bin/env node
/**
 * Colab Runner 本地 MCP Server（纯 Node.js ESM，零第三方依赖）。
 * 通过标准输入输出（stdio）提供 JSON-RPC 2.0 工具接口，转发控制指令至 Colab 桥接服务。
 */

import {
  connectColab,
  downloadPath,
  execCommand,
  getBootstrapScript,
  getJobLogs,
  getStatus,
  listFiles,
  listJobs,
  prepareDriveDataset,
  scanDriveDatasets,
  startJob,
  stopJob,
  uploadPath,
} from "./colab-client.mjs";

// ==================== 工具定义 ====================

const TOOLS = [
  {
    name: "colab_get_bootstrap_script",
    description:
      "获取需要在 Google Colab 单元格中运行的引导脚本（colab_bridge.py）及配置说明。首次连接或隧道断开需要重连时调用。",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "colab_connect",
    description:
      "保存 Google Colab 桥接隧道的 URL 和 Bearer Token，并立即验证连通性及返回 GPU/环境信息。",
    inputSchema: {
      type: "object",
      properties: {
        url: {
          type: "string",
          description: "Colab 引导脚本输出的公网隧道地址（例如 https://xxxx.trycloudflare.com）",
        },
        token: {
          type: "string",
          description: "Colab 引导脚本输出的一次性鉴权 Token",
        },
      },
      required: ["url", "token"],
      additionalProperties: false,
    },
  },
  {
    name: "colab_status",
    description:
      "查询当前已连接 Colab 的 GPU 型号与显存占用、磁盘剩余空间、PyTorch/CUDA 版本、Google Drive 挂载状态及活跃训练任务数。",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "colab_exec",
    description:
      "在 Colab 上同步执行短时间 Shell 命令（如检查环境、pip install、git clone/pull、查看文件等）。长时间训练请务必改用 colab_start_job。",
    inputSchema: {
      type: "object",
      properties: {
        command: {
          type: "string",
          description: "要执行的 Shell 命令",
        },
        cwd: {
          type: "string",
          description: "可选工作目录，默认使用 Colab 的 /content",
        },
        timeout_sec: {
          type: "number",
          description: "命令超时秒数，默认 120 秒（范围 1~1800）",
        },
        env: {
          type: "object",
          additionalProperties: { type: "string" },
          description: "可选额外环境变量键值对",
        },
      },
      required: ["command"],
      additionalProperties: false,
    },
  },
  {
    name: "colab_upload",
    description:
      "将本地文件或整个项目目录上传到 Colab。目录会自动打包为 tar.gz（默认跳过 .git、__pycache__、node_modules、.venv 等）并在远端安全解压。",
    inputSchema: {
      type: "object",
      properties: {
        local_path: {
          type: "string",
          description: "本地文件或目录的绝对路径",
        },
        remote_path: {
          type: "string",
          description: "Colab 上的目标文件路径或目录路径（例如 /content/my_project）",
        },
        exclude: {
          type: "array",
          items: { type: "string" },
          description: "目录打包时额外排除的模式列表",
        },
      },
      required: ["local_path", "remote_path"],
      additionalProperties: false,
    },
  },
  {
    name: "colab_download",
    description:
      "从 Colab 下载文件或目录（如训练脚本输出、小型评估报告、轻量化权重等）到本地。超大模型文件建议直接保存到 Google Drive。",
    inputSchema: {
      type: "object",
      properties: {
        remote_path: {
          type: "string",
          description: "Colab 上的源文件或目录路径",
        },
        local_path: {
          type: "string",
          description: "本地保存的文件路径或目标目录路径",
        },
      },
      required: ["remote_path", "local_path"],
      additionalProperties: false,
    },
  },
  {
    name: "colab_list_files",
    description: "列出 Colab 指定目录下的文件与子目录信息（名称、类型、大小、修改时间）。",
    inputSchema: {
      type: "object",
      properties: {
        remote_path: {
          type: "string",
          description: "要查看的 Colab 目录路径，默认 /content",
        },
        max_entries: {
          type: "number",
          description: "最多返回的条目数量，默认 200",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "colab_start_job",
    description:
      "在 Colab 后台独立进程中启动训练任务，自动开启 PYTHONUNBUFFERED=1 并将日志持续写入日志文件，立即返回 job_id。",
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "训练任务名称（例如 sft-qwen-lora）",
        },
        command: {
          type: "string",
          description: "训练启动命令（例如 python train.py --epochs 3）",
        },
        cwd: {
          type: "string",
          description: "训练脚本所在工作目录，默认 /content",
        },
        env: {
          type: "object",
          additionalProperties: { type: "string" },
          description: "可选训练环境变量（如 CUDA_VISIBLE_DEVICES、WANDB_MODE 等）",
        },
      },
      required: ["name", "command"],
      additionalProperties: false,
    },
  },
  {
    name: "colab_list_jobs",
    description: "列出 Colab 上所有已启动的后台训练任务及其运行状态、PID 与退出码。",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "colab_job_logs",
    description:
      "读取指定训练任务的最新日志或按字节偏移量增量拉取日志，同时返回任务当前状态与退出码。",
    inputSchema: {
      type: "object",
      properties: {
        job_id: {
          type: "string",
          description: "任务 ID（由 colab_start_job 或 colab_list_jobs 返回）",
        },
        tail_lines: {
          type: "number",
          description: "读取日志末尾的行数（默认 80）。若传入 byte_offset >= 0 则优先按偏移量增量读取。",
        },
        byte_offset: {
          type: "number",
          description: "增量读取起始字节偏移量（使用上次返回的 next_offset），默认 -1 表示读取末尾 tail_lines 行",
        },
      },
      required: ["job_id"],
      additionalProperties: false,
    },
  },
  {
    name: "colab_stop_job",
    description: "终止 Colab 上正在运行的指定后台训练任务（发送终止信号并清理进程组）。",
    inputSchema: {
      type: "object",
      properties: {
        job_id: {
          type: "string",
          description: "要停止的任务 ID",
        },
      },
      required: ["job_id"],
      additionalProperties: false,
    },
  },
  {
    name: "colab_scan_drive_datasets",
    description:
      "扫描 Google Drive 挂载目录（默认 /content/drive/MyDrive）下的数据集目录、压缩包与数据文件。",
    inputSchema: {
      type: "object",
      properties: {
        root: {
          type: "string",
          description: "扫描起点目录，默认 /content/drive/MyDrive",
        },
        max_depth: {
          type: "number",
          description: "最大扫描深度，默认 3（范围 1~6）",
        },
        max_items: {
          type: "number",
          description: "最多返回条数，默认 120",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "colab_prepare_dataset",
    description:
      "将 Google Drive 上的数据集准备好供 Colab 训练读取：支持直接读取（env_only）、软链到 /content/data（symlink）、拷贝到本地 SSD（copy）或解压 .zip/.tar.gz（extract）。",
    inputSchema: {
      type: "object",
      properties: {
        drive_path: {
          type: "string",
          description: "Google Drive 上的数据集文件、压缩包或目录路径",
        },
        target_path: {
          type: "string",
          description: "可选目标路径，留空自动放置到 /content/data/<名称>",
        },
        mode: {
          type: "string",
          enum: ["env_only", "symlink", "copy", "extract"],
          description: "准备模式：env_only / symlink / copy / extract",
        },
      },
      required: ["drive_path"],
      additionalProperties: false,
    },
  },
];

function formatJsonResult(obj) {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(obj, null, 2),
      },
    ],
  };
}

// ==================== 工具执行器 ====================

async function handleToolCall(name, args = {}) {
  switch (name) {
    case "colab_get_bootstrap_script": {
      const script = await getBootstrapScript();
      const guide = [
        "请按以下步骤在 Google Colab 中建立连接：",
        "1. 打开 Google Colab（建议在「代码执行程序 -> 更改运行时类型」中选择 GPU，例如 T4 / L4 / A100）。",
        "2. 新建一个代码单元格，粘贴下方完整 Python 脚本并点击运行。",
        "3. 如果启用了 Google Drive 挂载（默认开启），按弹窗提示完成授权。",
        "4. 等待几秒后，单元格下方会打印 `URL` 与 `Token`，将其发给我或调用 `colab_connect` 即可开始控制。",
        "",
        "```python",
        script.trimEnd(),
        "```",
      ].join("\n");
      return {
        content: [{ type: "text", text: guide }],
      };
    }

    case "colab_connect":
      return formatJsonResult(await connectColab(args));

    case "colab_status":
      return formatJsonResult(await getStatus());

    case "colab_exec":
      return formatJsonResult(await execCommand(args));

    case "colab_upload":
      return formatJsonResult(await uploadPath(args));

    case "colab_download":
      return formatJsonResult(await downloadPath(args));

    case "colab_list_files":
      return formatJsonResult(await listFiles(args));

    case "colab_start_job":
      return formatJsonResult(await startJob(args));

    case "colab_list_jobs":
      return formatJsonResult(await listJobs());

    case "colab_job_logs":
      return formatJsonResult(await getJobLogs(args));

    case "colab_stop_job":
      return formatJsonResult(await stopJob(args));

    case "colab_scan_drive_datasets":
      return formatJsonResult(await scanDriveDatasets(args));

    case "colab_prepare_dataset":
      return formatJsonResult(await prepareDriveDataset(args));

    default:
      throw new Error(`未知工具: ${name}`);
  }
}

// ==================== MCP stdio JSON-RPC 2.0 传输层 ====================

function sendMessage(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

function sendResult(id, result) {
  sendMessage({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message, data) {
  const errObj = { code, message };
  if (data !== undefined) {
    errObj.data = data;
  }
  sendMessage({ jsonrpc: "2.0", id, error: errObj });
}

async function dispatchJsonRpc(rawText) {
  let req;
  try {
    req = JSON.parse(rawText);
  } catch (err) {
    sendError(null, -32700, `JSON 解析失败: ${err.message}`);
    return;
  }

  if (Array.isArray(req)) {
    for (const item of req) {
      await handleSingleRequest(item);
    }
    return;
  }
  await handleSingleRequest(req);
}

async function handleSingleRequest(req) {
  if (!req || typeof req !== "object") {
    sendError(null, -32600, "无效的 JSON-RPC 请求");
    return;
  }

  const hasId = Object.prototype.hasOwnProperty.call(req, "id") && req.id !== undefined;
  const id = req.id;
  const method = req.method;
  const params = req.params || {};

  // 通知类消息无需响应
  if (!hasId) {
    return;
  }

  try {
    switch (method) {
      case "initialize": {
        const clientVersion =
          typeof params.protocolVersion === "string" && params.protocolVersion
            ? params.protocolVersion
            : "2024-11-05";
        sendResult(id, {
          protocolVersion: clientVersion,
          capabilities: {
            tools: {},
          },
          serverInfo: {
            name: "colab-runner",
            version: "1.0.0",
          },
        });
        return;
      }

      case "ping": {
        sendResult(id, {});
        return;
      }

      case "tools/list": {
        sendResult(id, { tools: TOOLS });
        return;
      }

      case "tools/call": {
        const toolName = params.name;
        const toolArgs = params.arguments || {};
        try {
          const result = await handleToolCall(toolName, toolArgs);
          sendResult(id, result);
        } catch (err) {
          sendResult(id, {
            content: [{ type: "text", text: `执行失败: ${err.message}` }],
            isError: true,
          });
        }
        return;
      }

      default:
        sendError(id, -32601, `不支持的方法: ${method}`);
    }
  } catch (err) {
    sendError(id, -32603, `内部错误: ${err.message}`);
  }
}

function startStdioLoop() {
  let buffer = Buffer.alloc(0);
  let pendingQueue = Promise.resolve();

  const enqueue = (rawJson) => {
    pendingQueue = pendingQueue
      .then(() => dispatchJsonRpc(rawJson))
      .catch((err) => {
        process.stderr.write(`[colab-runner] 未捕获处理异常: ${err?.stack || err}\n`);
      });
  };

  process.stdin.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);

    while (buffer.length > 0) {
      // 跳过前导空白符（含 \r \n），兼容多空行与帧间分隔
      let leading = 0;
      while (
        leading < buffer.length &&
        (buffer[leading] === 0x0d ||
          buffer[leading] === 0x0a ||
          buffer[leading] === 0x20 ||
          buffer[leading] === 0x09)
      ) {
        leading += 1;
      }
      if (leading > 0) {
        buffer = buffer.subarray(leading);
      }
      if (buffer.length === 0) {
        break;
      }

      // 兼容 Content-Length 帧头格式
      if (buffer.subarray(0, 15).toString("ascii").toLowerCase() === "content-length:") {
        const crlfSep = buffer.indexOf("\r\n\r\n");
        const lfSep = buffer.indexOf("\n\n");
        let headerEnd = -1;
        let sepLen = 0;
        if (crlfSep !== -1 && (lfSep === -1 || crlfSep < lfSep)) {
          headerEnd = crlfSep;
          sepLen = 4;
        } else if (lfSep !== -1) {
          headerEnd = lfSep;
          sepLen = 2;
        }
        if (headerEnd === -1) {
          break;
        }
        const headerText = buffer.subarray(0, headerEnd).toString("ascii");
        const match = /content-length:\s*(\d+)/i.exec(headerText);
        if (!match) {
          buffer = buffer.subarray(headerEnd + sepLen);
          continue;
        }
        const contentLength = Number(match[1]);
        const bodyStart = headerEnd + sepLen;
        if (buffer.length < bodyStart + contentLength) {
          break;
        }
        const payload = buffer.subarray(bodyStart, bodyStart + contentLength).toString("utf-8");
        buffer = buffer.subarray(bodyStart + contentLength);
        enqueue(payload);
        continue;
      }

      // 标准 newline-delimited JSON
      const newlineIdx = buffer.indexOf(0x0a);
      if (newlineIdx === -1) {
        break;
      }
      const line = buffer.subarray(0, newlineIdx).toString("utf-8").trim();
      buffer = buffer.subarray(newlineIdx + 1);
      if (line) {
        enqueue(line);
      }
    }
  });

  process.stdin.on("end", () => {
    pendingQueue.finally(() => process.exit(0));
  });
}

startStdioLoop();
