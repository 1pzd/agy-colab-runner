---
name: colab-training
description: 在 Antigravity 中连接、控制与监控 Google Colab 远程 GPU 执行深度学习/机器学习训练任务。当用户提到 Colab、连上 Colab 跑训练、同步代码到 Colab、查看 Colab GPU/显存、在 Colab 启动或停止后台训练、拉取训练日志或回收模型权重时使用。
---

# Colab 远程训练控制工作流

本 Skill 配合 `colab-runner` 插件的侧边栏可视化面板与 MCP Server 使用，支持用户在侧边栏直接操作，或通过本地 Antigravity 对话驱动 Google Colab 免费版/Pro 远程 GPU 完成代码同步、环境准备、后台训练和日志追踪。

> [!TIP]
> **侧边栏图形面板入口**：当用户希望自己点选启动训练或查看实时显存/日志时，可直接在回答中给出侧边栏面板快捷链接 `[Colab Runner](sidecar://colab-runner/panel/)`，或提示从侧边栏 `+` 菜单打开 **Colab Runner**（两者共享 `.state/connection.json` 连接状态）。

## 1. 首次连接或隧道重连

1. 若尚未建立连接（或调用 `colab_status` 报错提示未连接 / 401 / 502 / 530 隧道断开）：
   - 调用 `colab_get_bootstrap_script` 获取完整的 Colab 引导脚本。
   - 把脚本与简明操作步骤展示给用户，请用户在 Google Colab（确认已开启 GPU 运行时）的一个代码单元格中粘贴运行，并保持该单元格处于运行状态。
2. 收到用户回复的 `URL` 和 `Token` 后，立即调用 `colab_connect({ url, token })`。
   - 验证连接成功后，向用户报告：GPU 型号与总显存、磁盘剩余空间、PyTorch/CUDA 版本，以及 `/content/drive/MyDrive` 是否已挂载。

## 2. 环境检查与目录规划

- 每次准备跑训练前，先调用 `colab_status` 确认：
  - **显存与 GPU**：确认当前分配到的卡型（如 T4 15GB、L4 24GB、A100 40GB/80GB）以合理设置 `batch_size` / 精度（`bf16`/`fp16`）。
  - **Google Drive**：若 `drive_mounted` 为 `true`，建议将**大数据集**与**最终 Checkpoint/权重**存放在 `/content/drive/MyDrive/...`，防止 Colab 会话超时回收导致成果丢失。
  - **工作目录**：代码可放在 `/content/workspace/...`（IO 更快），权重输出指向 Drive。

## 3. 代码与数据同步（三种模式按需组合）

- **模式 A：本地项目直传（适合中小型项目、微调脚本、本地修改频繁迭代）**
  - 使用 `colab_upload({ local_path, remote_path })` 上传单文件或整个目录。
  - 上传目录时会自动打包 `.tar.gz` 并在远端解压，默认排除 `.git`、`node_modules`、`__pycache__`、`.venv` 等；若本地有大型 `.pt`/`.safetensors`/数据集目录，务必通过 `exclude` 排除（单次上传上限 50MB）。
- **模式 B：Git 仓库拉取（适合开源仓库或已有远程仓库）**
  - 使用 `colab_exec({ command: "git clone ... || (cd repo && git pull)" })`。
- **模式 C：Google Drive 数据集与持久化产物（适合「本地训练代码 + Drive 数据集」工作流）**
  - 使用 `colab_scan_drive_datasets({ root: "/content/drive/MyDrive" })` 扫描 Drive 中的数据集目录、`.zip`/`.tar.gz` 压缩包与数据文件（`.parquet`/`.csv`/`.jsonl`/`.pt` 等）。
  - 使用 `colab_prepare_dataset({ drive_path, target_path, mode })` 准备数据集：支持直接读取（`env_only`）、软链到 `/content/data`（`symlink`）、拷贝到本地 SSD 加速（`copy`）或安全解压压缩包（`extract`）。
  - 在侧边栏面板或顶栏控制台的「训练任务」中绑定 Drive 数据集后，启动训练会自动注入环境变量 `$DATASET_DIR`（准备后的最终目录/文件路径）和 `$DRIVE_DATASET_PATH`（原始 Drive 路径），训练脚本直接读取 `os.environ["DATASET_DIR"]` 即可。
  - 若通过对话调用 `colab_start_job`，也可以手动传入 `env: { DATASET_DIR: ... }`。

## 4. 训练任务生命周期管理（关键规范）

> [!IMPORTANT]
> **严禁**把长时间训练脚本直接放进 `colab_exec` 中运行！`colab_exec` 仅用于短平快命令（如 `pip install`、`ls`、`git pull`、短测试），超长任务会阻塞并超时。

标准训练流程：
1. **依赖安装与冒烟测试**：先用 `colab_exec` 安装缺失依赖或跑 1~2 step 的快速检查。
2. **后台启动训练**：使用 `colab_start_job({ name, command, cwd, env })` 启动训练。
   - 服务会自动注入 `PYTHONUNBUFFERED=1`，确保日志实时刷入文件。
   - 记录返回的 `job_id`。
3. **巡检日志与显存**：
   - 使用 `colab_job_logs({ job_id, tail_lines: 80 })` 查看最新训练日志与任务状态（`running` / `completed` / `failed` / `stopped`）。
   - 如需持续跟踪增量输出，传上次返回的 `next_offset` 作为 `byte_offset`：`colab_job_logs({ job_id, byte_offset })`。
   - 可搭配 `colab_status` 或 `colab_exec({ command: "nvidia-smi" })` 观察显存利用率。
4. **异常中止**：若发现 loss 爆炸、参数错误或 OOM，调用 `colab_stop_job({ job_id })` 立即终止整个训练进程组，修改脚本后重新 `colab_upload` 并重跑。
5. **结果回收**：
   - 评估指标、小体积日志、轻量模型文件（≤25MB）可用 `colab_download({ remote_path, local_path })` 拉回本地。
   - 大体积权重文件请保存在 `/content/drive/MyDrive/...`，避免走临时隧道传输。
