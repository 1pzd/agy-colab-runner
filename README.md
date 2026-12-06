# Colab Runner

在 Antigravity 中直接连接并控制 Google Colab 远程 GPU，用于同步代码与数据、执行命令、启动后台训练任务并实时查看训练日志与显存状态。

## 工作原理

1. **Colab 端引导脚本（`colab/colab_bridge.py`）**：纯 Python 3 标准库实现，零 `pip install` 依赖。在 Colab 单元格中运行后，会自动挂载 Google Drive（可配置）、生成一次性随机 Bearer Token，并通过 Cloudflare 免费临时隧道（`trycloudflare.com`）安全暴露本地控制端口。
2. **顶部工具栏快捷按键 & 浮动控制台（`sidecars/panel/cdp-overlay.mjs` + `injected-client.js`）**：自动挂载在 Antigravity 上侧边栏工具栏中（位于 SlashDeck 左侧），支持快捷键 `Alt + G` 唤起 SlashDeck 同款极简风格的浮动控制台，直接完成连接、显存查看、预设启动与实时日志追尾。
3. **侧边栏 Aux Pane 面板（`sidecars/panel/`）**：支持从侧边栏 `+` 菜单或 `[Colab Runner](sidecar://colab-runner/panel/)` 打开完整页面。
4. **本地 MCP Server（`server/mcp-server.mjs`）**：纯 Node.js ESM 实现，零外部 npm 依赖，向 Antigravity 提供连接管理、命令执行、文件/目录同步、后台训练任务调度与日志拉取工具（与可视化面板共享 `.state/` 连接配置）。
5. **专属 Skill（`skills/colab-training/SKILL.md`）**：指导 Agent 在训练全流程中选择正确的工具（后台长跑用任务机制而非同步超时命令、大模型/数据集优先走 Google Drive）。

## 安装方法

将仓库克隆到 Antigravity 插件目录即可立即生效（无需 `npm install`）：

```bash
git clone https://github.com/1pzd/agy-colab-runner.git ~/.gemini/config/plugins/colab-runner
```

Windows PowerShell：

```powershell
git clone https://github.com/1pzd/agy-colab-runner.git "$env:USERPROFILE\.gemini\config\plugins\colab-runner"
```

## 快速上手

### 方式一：直接在顶部工具栏或侧边栏操作（推荐）
1. 点击顶部工具栏 **SlashDeck 左侧的 Colab Runner 图标**（或按快捷键 `Alt + G`，也可以从侧边栏 `+` 菜单打开 **Colab Runner**）。
2. 在「连接设置」页签点击「一键复制引导脚本」，粘贴到 Google Colab 代码单元格中运行。
3. 复制 Colab 输出的整行 `URL=... Token=...` 贴入「智能粘贴」框并点击「连接 Colab」。
4. **本地代码 + Google Drive 数据集一键训练**：
   - 在「文件同步」页签点击「扫描 Drive 数据集」，可一键将 Drive 数据集设为训练绑定数据集（支持直接读取、软链、拷贝或自动解压 `.zip`/`.tar.gz` 到 Colab SSD）。
   - 在「训练任务」表单填写本地代码同步路径 + Drive 数据集并「存为预设」，训练启动时会自动同步本地代码、准备数据集，并注入环境变量 `$DATASET_DIR` 与 `$DRIVE_DATASET_PATH`。

### 方式二：通过对话控制
1. 在 Antigravity 中说：`帮我连接 Google Colab`。
2. 复制 Agent 给出的引导代码，粘贴到 Google Colab 的代码单元格中运行。
3. 将 Colab 输出的 `URL` 和 `Token` 发回给 Antigravity，即可开始下发训练任务。

## 安全说明

- 桥接服务仅监听 Colab 容器内部 `127.0.0.1`，所有状态查询与操作接口均强制校验 `Authorization: Bearer <TOKEN>`。
- Cloudflare Quick Tunnel 每次重启 Cell 都会生成随机临时域名，停止 Cell 后隧道即失效，不保存长期开放入口。
- 本地仅在 `${PLUGIN_ROOT}/.state/connection.json` 中缓存当前会话的连接信息，可随时覆盖或删除。
