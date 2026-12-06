/**
 * Colab Runner 侧边栏可视化面板前端交互逻辑（纯原生 DOM，无第三方依赖）。
 */
(() => {
const state = {
  connected: false,
  status: null,
  jobs: [],
  presets: [],
  selectedJobId: null,
  logOffset: -1,
  currentBrowsePath: "/content/drive/MyDrive",
  currentBrowseEntries: [],
  fileFilterQuery: "",
  hasInitializedBrowse: false,
  pendingFileAction: null,
  hasAutoCollapsedConn: false,
  toastTimer: null,
};

const els = {
  statusBadge: document.getElementById("statusBadge"),
  autoRefreshToggle: document.getElementById("autoRefreshToggle"),
  refreshBtn: document.getElementById("refreshBtn"),
  toast: document.getElementById("toast"),
  connDetails: document.getElementById("connDetails"),
  connSummaryHint: document.getElementById("connSummaryHint"),
  bridgeErrorBanner: document.getElementById("bridgeErrorBanner"),
  copyBootstrapBtn: document.getElementById("copyBootstrapBtn"),
  manualScriptBox: document.getElementById("manualScriptBox"),
  closeScriptBoxBtn: document.getElementById("closeScriptBoxBtn"),
  bootstrapTextarea: document.getElementById("bootstrapTextarea"),
  smartPasteInput: document.getElementById("smartPasteInput"),
  urlInput: document.getElementById("urlInput"),
  tokenInput: document.getElementById("tokenInput"),
  connectBtn: document.getElementById("connectBtn"),
  disconnectBtn: document.getElementById("disconnectBtn"),
  envSection: document.getElementById("envSection"),
  gpuContainer: document.getElementById("gpuContainer"),
  envMetaRow: document.getElementById("envMetaRow"),
  jobForm: document.getElementById("jobForm"),
  jobNameInput: document.getElementById("jobNameInput"),
  jobCwdInput: document.getElementById("jobCwdInput"),
  jobCmdInput: document.getElementById("jobCmdInput"),
  syncLocalInput: document.getElementById("syncLocalInput"),
  syncRemoteInput: document.getElementById("syncRemoteInput"),
  datasetDriveInput: document.getElementById("datasetDriveInput"),
  datasetModeSelect: document.getElementById("datasetModeSelect"),
  datasetLocalInput: document.getElementById("datasetLocalInput"),
  startJobBtn: document.getElementById("startJobBtn"),
  savePresetBtn: document.getElementById("savePresetBtn"),
  presetCount: document.getElementById("presetCount"),
  presetsList: document.getElementById("presetsList"),
  jobsCount: document.getElementById("jobsCount"),
  jobsList: document.getElementById("jobsList"),
  activeLogTitle: document.getElementById("activeLogTitle"),
  logFollowToggle: document.getElementById("logFollowToggle"),
  refreshLogsBtn: document.getElementById("refreshLogsBtn"),
  copyLogsBtn: document.getElementById("copyLogsBtn"),
  jobLogOutput: document.getElementById("jobLogOutput"),
  uploadForm: document.getElementById("uploadForm"),
  uploadLocalInput: document.getElementById("uploadLocalInput"),
  uploadRemoteInput: document.getElementById("uploadRemoteInput"),
  uploadExcludeInput: document.getElementById("uploadExcludeInput"),
  uploadBtn: document.getElementById("uploadBtn"),
  downloadForm: document.getElementById("downloadForm"),
  downloadRemoteInput: document.getElementById("downloadRemoteInput"),
  downloadLocalInput: document.getElementById("downloadLocalInput"),
  downloadBtn: document.getElementById("downloadBtn"),
  parentDirBtn: document.getElementById("parentDirBtn"),
  browsePathInput: document.getElementById("browsePathInput"),
  browseGoBtn: document.getElementById("browseGoBtn"),
  browseRefreshBtn: document.getElementById("browseRefreshBtn"),
  mkdirOpenBtn: document.getElementById("mkdirOpenBtn"),
  driveMountNotice: document.getElementById("driveMountNotice"),
  breadcrumbsBar: document.getElementById("breadcrumbsBar"),
  fileFilterInput: document.getElementById("fileFilterInput"),
  fileActionBar: document.getElementById("fileActionBar"),
  fileActionLabel: document.getElementById("fileActionLabel"),
  fileActionInput: document.getElementById("fileActionInput"),
  fileActionConfirmBtn: document.getElementById("fileActionConfirmBtn"),
  fileActionCancelBtn: document.getElementById("fileActionCancelBtn"),
  filesList: document.getElementById("filesList"),
  filePreviewCard: document.getElementById("filePreviewCard"),
  filePreviewTitle: document.getElementById("filePreviewTitle"),
  filePreviewMeta: document.getElementById("filePreviewMeta"),
  filePreviewCopyBtn: document.getElementById("filePreviewCopyBtn"),
  filePreviewCloseBtn: document.getElementById("filePreviewCloseBtn"),
  filePreviewOutput: document.getElementById("filePreviewOutput"),
  useCurrentDirUploadBtn: document.getElementById("useCurrentDirUploadBtn"),
  driveScanRootInput: document.getElementById("driveScanRootInput"),
  scanDriveBtn: document.getElementById("scanDriveBtn"),
  driveDatasetsList: document.getElementById("driveDatasetsList"),
  execForm: document.getElementById("execForm"),
  execCwdInput: document.getElementById("execCwdInput"),
  execCmdInput: document.getElementById("execCmdInput"),
  execRunBtn: document.getElementById("execRunBtn"),
  execMeta: document.getElementById("execMeta"),
  execOutput: document.getElementById("execOutput"),
};

// ==================== 基础请求与提示 ====================

function hostFetch(path, options) {
  if (typeof window.sidecar?.fetch === "function") {
    return window.sidecar.fetch(path, options);
  }
  return fetch(path, options);
}

async function apiGet(path) {
  const res = await hostFetch(path, { method: "GET", cache: "no-store" });
  const data = await res.json();
  if (data && data.ok === false) {
    throw new Error(data.error || "请求失败");
  }
  return data;
}

async function apiPost(path, body = {}) {
  const res = await hostFetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (data && data.ok === false) {
    throw new Error(data.error || "操作失败");
  }
  return data;
}

function showToast(message, type = "ok") {
  clearTimeout(state.toastTimer);
  els.toast.textContent = message;
  els.toast.className = `toast ${type === "err" ? "toast-err" : "toast-ok"}`;
  state.toastTimer = setTimeout(() => {
    els.toast.classList.add("hidden");
  }, 4500);
}

function parseConnectionFromText(rawText) {
  const text = String(rawText || "").trim();
  if (!text) return null;
  const urlMatch = /https?:\/\/[^\s"'<>]+/i.exec(text);
  const tokenMatch =
    /(?:token|bearer)\s*[=:\s]\s*([a-zA-Z0-9._~+/-]{8,})/i.exec(text) ||
    /\b([a-f0-9]{24,})\b/i.exec(text);
  return {
    url: urlMatch ? urlMatch[0].replace(/[.,;)\]]+$/, "").replace(/\/+$/, "") : "",
    token: tokenMatch ? tokenMatch[1].trim() : "",
  };
}

function clearChildren(node) {
  while (node.firstChild) {
    node.removeChild(node.firstChild);
  }
}

function formatBytes(bytes) {
  const n = Number(bytes || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

// ==================== 状态与渲染 ====================

function renderConnectionState(data) {
  state.connected = Boolean(data.connected);

  if (data.url && !els.urlInput.value) {
    els.urlInput.value = data.url;
  }

  if (state.connected) {
    els.statusBadge.textContent = "已连接";
    els.statusBadge.className = "badge badge-ok";
    els.connSummaryHint.textContent = data.url || "已连接";
    els.disconnectBtn.classList.remove("hidden");
    els.bridgeErrorBanner.classList.add("hidden");
    if (!state.hasAutoCollapsedConn) {
      els.connDetails.open = false;
      state.hasAutoCollapsedConn = true;
    }
  } else {
    els.statusBadge.textContent = data.bridgeError ? "隧道断开" : "未连接";
    els.statusBadge.className = data.bridgeError ? "badge badge-err" : "badge";
    els.connSummaryHint.textContent = data.bridgeError ? "连接异常，请更新隧道" : "展开配置隧道";
    els.disconnectBtn.classList.toggle("hidden", !data.url);

    if (data.bridgeError) {
      els.bridgeErrorBanner.textContent = data.bridgeError;
      els.bridgeErrorBanner.classList.remove("hidden");
      els.connDetails.open = true;
    } else {
      els.bridgeErrorBanner.classList.add("hidden");
    }
  }
}

function renderEnvironment(status) {
  clearChildren(els.gpuContainer);
  clearChildren(els.envMetaRow);

  if (!status || !state.connected) {
    els.envSection.classList.add("hidden");
    return;
  }

  els.envSection.classList.remove("hidden");
  const gpus = Array.isArray(status.gpus) ? status.gpus : [];

  if (gpus.length === 0) {
    const emptyGpu = document.createElement("div");
    emptyGpu.className = "muted-text";
    emptyGpu.textContent = "当前运行时未检测到 NVIDIA GPU（CPU 模式）";
    els.gpuContainer.appendChild(emptyGpu);
  } else {
    for (const gpu of gpus) {
      const item = document.createElement("div");
      item.className = "gpu-item";

      const head = document.createElement("div");
      head.className = "gpu-head";

      const title = document.createElement("span");
      title.textContent = `GPU ${gpu.index}: ${gpu.name}`;

      const stats = document.createElement("span");
      stats.className = "muted-text";
      const used = gpu.memory_used_mb ?? 0;
      const total = gpu.memory_total_mb ?? 0;
      const util = gpu.utilization_gpu_pct ?? "-";
      const temp = gpu.temperature_c ?? "-";
      stats.textContent = `${used} / ${total} MB · 利用率 ${util}% · ${temp}°C`;

      head.append(title, stats);

      const bar = document.createElement("div");
      bar.className = "vram-bar";
      const fill = document.createElement("div");
      fill.className = "vram-fill";
      const pct = total > 0 ? Math.min(100, Math.round((used / total) * 100)) : 0;
      fill.style.width = `${pct}%`;
      bar.appendChild(fill);

      item.append(head, bar);
      els.gpuContainer.appendChild(item);
    }
  }

  const chips = [];
  if (status.disk) {
    chips.push(`磁盘剩余 ${status.disk.free_gb} / ${status.disk.total_gb} GB`);
  }
  if (status.torch?.installed) {
    const cudaText = status.torch.cuda_available ? `CUDA ${status.torch.cuda_version || "可用"}` : "无 CUDA";
    chips.push(`PyTorch ${status.torch.version} (${cudaText})`);
  }
  chips.push(status.drive_mounted ? "Drive 已挂载" : "Drive 未挂载");
  if (status.python_version) {
    chips.push(`Python ${status.python_version}`);
  }

  for (const label of chips) {
    const chip = document.createElement("span");
    chip.className = "meta-chip";
    chip.textContent = label;
    els.envMetaRow.appendChild(chip);
  }
}

function renderPresets(presets) {
  state.presets = Array.isArray(presets) ? presets : [];
  els.presetCount.textContent = `${state.presets.length} 个`;
  clearChildren(els.presetsList);

  if (state.presets.length === 0) {
    const empty = document.createElement("div");
    empty.className = "muted-text";
    empty.textContent = "暂无保存的预设。填写上方训练表单后点击「存为预设」，以后可直接一键启动。";
    els.presetsList.appendChild(empty);
    return;
  }

  for (const preset of state.presets) {
    const card = document.createElement("div");
    card.className = "list-item";

    const top = document.createElement("div");
    top.className = "item-top";

    const title = document.createElement("span");
    title.className = "item-title";
    title.textContent = preset.name;

    const actions = document.createElement("div");
    actions.className = "inline-actions";

    const runBtn = document.createElement("button");
    runBtn.type = "button";
    runBtn.className = "btn btn-primary btn-xs";
    runBtn.textContent = "一键启动";
    runBtn.addEventListener("click", () => launchFromPreset(preset));

    const fillBtn = document.createElement("button");
    fillBtn.type = "button";
    fillBtn.className = "btn btn-ghost btn-xs";
    fillBtn.textContent = "填入";
    fillBtn.addEventListener("click", () => {
      els.jobNameInput.value = preset.name || "";
      els.jobCwdInput.value = preset.cwd || "/content";
      els.jobCmdInput.value = preset.command || "";
      els.syncLocalInput.value = preset.local_sync_path || "";
      els.syncRemoteInput.value = preset.remote_sync_path || "";
      els.datasetDriveInput.value = preset.dataset_drive_path || "";
      els.datasetModeSelect.value = preset.dataset_mode || "env_only";
      els.datasetLocalInput.value = preset.dataset_local_path || "";
      showToast(`已填入预设「${preset.name}」`);
    });

    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className = "btn btn-danger btn-xs";
    delBtn.textContent = "删除";
    delBtn.addEventListener("click", async () => {
      try {
        const res = await apiPost("/api/presets/delete", { id: preset.id });
        renderPresets(res.presets);
        showToast(`已删除预设「${preset.name}」`);
      } catch (err) {
        showToast(err.message, "err");
      }
    });

    actions.append(runBtn, fillBtn, delBtn);
    top.append(title, actions);

    const code = document.createElement("div");
    code.className = "item-code";
    const syncNote = preset.local_sync_path ? ` · 代码: ${preset.local_sync_path}` : "";
    const dsNote = preset.dataset_drive_path ? ` · 数据集(${preset.dataset_mode || "env_only"}): ${preset.dataset_drive_path}` : "";
    code.textContent = `[${preset.cwd || "/content"}] ${preset.command}${syncNote}${dsNote}`;

    card.append(top, code);
    els.presetsList.appendChild(card);
  }
}

function getJobStatusBadge(status) {
  const span = document.createElement("span");
  if (status === "running") {
    span.className = "badge badge-ok";
    span.textContent = "运行中";
  } else if (status === "completed") {
    span.className = "badge";
    span.textContent = "已完成";
  } else if (status === "stopped") {
    span.className = "badge badge-warn";
    span.textContent = "已停止";
  } else {
    span.className = "badge badge-err";
    span.textContent = status || "失败";
  }
  return span;
}

function renderJobs(jobs) {
  state.jobs = Array.isArray(jobs) ? jobs : [];
  els.jobsCount.textContent = `${state.jobs.length} 个`;
  clearChildren(els.jobsList);

  if (state.jobs.length === 0) {
    const empty = document.createElement("div");
    empty.className = "muted-text";
    empty.textContent = state.connected ? "当前没有后台训练任务。" : "连接 Colab 后将在此显示训练任务。";
    els.jobsList.appendChild(empty);
    return;
  }

  for (const job of state.jobs) {
    const card = document.createElement("div");
    card.className = `list-item ${state.selectedJobId === job.job_id ? "selected" : ""}`;

    const top = document.createElement("div");
    top.className = "item-top";

    const left = document.createElement("div");
    left.className = "inline-actions";
    const title = document.createElement("span");
    title.className = "item-title";
    title.textContent = job.name;
    left.append(title, getJobStatusBadge(job.status));

    const actions = document.createElement("div");
    actions.className = "inline-actions";

    const logBtn = document.createElement("button");
    logBtn.type = "button";
    logBtn.className = "btn btn-secondary btn-xs";
    logBtn.textContent = "日志";
    logBtn.addEventListener("click", () => selectJobForLogs(job.job_id, job.name));
    actions.appendChild(logBtn);

    if (job.status === "running") {
      const stopBtn = document.createElement("button");
      stopBtn.type = "button";
      stopBtn.className = "btn btn-danger btn-xs";
      stopBtn.textContent = "停止";
      stopBtn.addEventListener("click", async () => {
        try {
          await apiPost("/api/jobs/stop", { job_id: job.job_id });
          showToast(`已请求停止任务 ${job.name}`);
          await refreshState();
          if (state.selectedJobId === job.job_id) {
            await fetchSelectedLogs(false);
          }
        } catch (err) {
          showToast(err.message, "err");
        }
      });
      actions.appendChild(stopBtn);
    }

    top.append(left, actions);

    const code = document.createElement("div");
    code.className = "item-code";
    const exitText = job.exit_code !== null && job.exit_code !== undefined ? ` · exit=${job.exit_code}` : "";
    code.textContent = `${job.job_id} · pid=${job.pid}${exitText}\n${job.command}`;

    card.append(top, code);
    els.jobsList.appendChild(card);
  }
}

async function refreshState() {
  try {
    const data = await apiGet("/api/state");
    state.status = data.status;
    renderConnectionState(data);
    renderEnvironment(data.status);
    renderPresets(data.presets);
    renderJobs(data.jobs);
  } catch (err) {
    showToast(`刷新状态失败: ${err.message}`, "err");
  }
}

// ==================== 日志拉取 ====================

async function selectJobForLogs(jobId, jobName) {
  state.selectedJobId = jobId;
  state.logOffset = -1;
  els.activeLogTitle.textContent = `${jobName} (${jobId})`;
  els.jobLogOutput.textContent = "正在加载日志...";
  renderJobs(state.jobs);
  await fetchSelectedLogs(false);
}

async function fetchSelectedLogs(incremental = true) {
  if (!state.selectedJobId || !state.connected) {
    return;
  }
  try {
    const useOffset = incremental && state.logOffset >= 0 ? state.logOffset : -1;
    const res = await apiPost("/api/jobs/logs", {
      job_id: state.selectedJobId,
      tail_lines: 120,
      byte_offset: useOffset,
    });

    if (useOffset >= 0) {
      if (res.content) {
        if (els.jobLogOutput.textContent === "正在加载日志...") {
          els.jobLogOutput.textContent = res.content;
        } else {
          els.jobLogOutput.textContent += res.content;
        }
      }
    } else {
      els.jobLogOutput.textContent = res.content || "(暂无日志输出)";
    }

    if (typeof res.next_offset === "number") {
      state.logOffset = res.next_offset;
    }
    els.activeLogTitle.textContent = `${res.name} (${res.job_id}) · ${res.status}${
      res.exit_code !== null && res.exit_code !== undefined ? ` · exit=${res.exit_code}` : ""
    }`;

    if (els.logFollowToggle.checked) {
      els.jobLogOutput.scrollTop = els.jobLogOutput.scrollHeight;
    }
  } catch (err) {
    els.activeLogTitle.textContent = `日志获取失败: ${err.message}`;
  }
}

// ==================== 启动训练 & 预设 ====================

async function launchTraining({
  name,
  command,
  cwd,
  sync_local_path,
  sync_remote_path,
  dataset_drive_path,
  dataset_local_path,
  dataset_mode,
}) {
  const res = await apiPost("/api/jobs/start", {
    name,
    command,
    cwd: cwd || "/content",
    sync_local_path,
    sync_remote_path,
    dataset_drive_path,
    dataset_local_path,
    dataset_mode,
  });
  const job = res.job;
  const dsTip = res.datasetResult?.resolved_path ? `（$DATASET_DIR=${res.datasetResult.resolved_path}）` : "";
  showToast(`已启动训练任务「${job.name}」${dsTip}`);
  await refreshState();
  await selectJobForLogs(job.job_id, job.name);
}

async function launchFromPreset(preset) {
  try {
    await launchTraining({
      name: preset.name,
      command: preset.command,
      cwd: preset.cwd,
      sync_local_path: preset.local_sync_path,
      sync_remote_path: preset.remote_sync_path,
      dataset_drive_path: preset.dataset_drive_path,
      dataset_local_path: preset.dataset_local_path,
      dataset_mode: preset.dataset_mode,
    });
  } catch (err) {
    showToast(`启动预设失败: ${err.message}`, "err");
  }
}

function switchTab(target) {
  document.querySelectorAll(".tab-btn").forEach((b) => {
    const isActive = b.dataset.tab === target;
    b.classList.toggle("active", isActive);
    b.setAttribute("aria-selected", String(isActive));
  });
  document.querySelectorAll(".tab-panel").forEach((panel) => {
    panel.classList.toggle("active", panel.id === `tab-${target}`);
  });
  if (target === "files" && state.connected && !state.hasInitializedBrowse) {
    state.hasInitializedBrowse = true;
    const defaultPath = state.status?.drive_mounted ? "/content/drive/MyDrive" : "/content";
    void browseRemoteDir(defaultPath);
  }
}

async function scanDrive() {
  if (!state.connected) {
    showToast("请先连接 Colab", "err");
    return;
  }
  const root = els.driveScanRootInput.value.trim() || "/content/drive/MyDrive";
  els.scanDriveBtn.disabled = true;
  clearChildren(els.driveDatasetsList);
  try {
    const res = await apiPost("/api/drive/datasets", { root });
    if (!res.mounted) {
      const tip = document.createElement("div");
      tip.className = "muted-text";
      tip.textContent = res.message || "Google Drive 尚未挂载或目录不存在";
      els.driveDatasetsList.appendChild(tip);
      return;
    }
    const items = Array.isArray(res.items) ? res.items : [];
    if (items.length === 0) {
      const empty = document.createElement("div");
      empty.className = "muted-text";
      empty.textContent = `在 ${res.root} 下未扫描到常见数据集文件或目录`;
      els.driveDatasetsList.appendChild(empty);
      return;
    }

    for (const item of items) {
      const card = document.createElement("div");
      card.className = "list-item";

      const top = document.createElement("div");
      top.className = "item-top";
      const title = document.createElement("span");
      title.className = "item-title";
      const kindLabel = item.kind === "archive" ? "[压缩包]" : item.kind === "dir" ? "[目录]" : "[数据]";
      const sizeInfo = item.kind === "dir" ? `${item.child_count ?? 0} 项` : formatBytes(item.size_bytes);
      title.textContent = `${kindLabel} ${item.name} (${sizeInfo})`;

      const actions = document.createElement("div");
      actions.className = "inline-actions";

      const useBtn = document.createElement("button");
      useBtn.type = "button";
      useBtn.className = "btn btn-primary btn-xs";
      useBtn.textContent = "设为训练数据集";
      useBtn.addEventListener("click", () => {
        els.datasetDriveInput.value = item.path;
        els.datasetModeSelect.value = item.kind === "archive" ? "extract" : "env_only";
        switchTab("jobs");
        showToast(`已绑定数据集 ${item.name}，可在训练表单查看`);
      });

      const prepBtn = document.createElement("button");
      prepBtn.type = "button";
      prepBtn.className = "btn btn-secondary btn-xs";
      prepBtn.textContent = item.kind === "archive" ? "解压到本地" : "软链到本地";
      prepBtn.addEventListener("click", async () => {
        prepBtn.disabled = true;
        try {
          const mode = item.kind === "archive" ? "extract" : "symlink";
          const prep = await apiPost("/api/drive/prepare", { drive_path: item.path, mode });
          showToast(prep.detail || `已准备到 ${prep.resolved_path}`);
        } catch (err) {
          showToast(err.message, "err");
        } finally {
          prepBtn.disabled = false;
        }
      });

      actions.append(useBtn, prepBtn);
      top.append(title, actions);

      const pathLine = document.createElement("div");
      pathLine.className = "item-code";
      pathLine.textContent = item.path;

      card.append(top, pathLine);
      els.driveDatasetsList.appendChild(card);
    }
  } catch (err) {
    showToast(err.message, "err");
  } finally {
    els.scanDriveBtn.disabled = false;
  }
}

// ==================== Drive / 远端文件管理器 ====================

const ARCHIVE_EXT_RE = /\.(zip|tar|tar\.gz|tgz)$/i;
const DATASET_EXT_RE = /\.(parquet|csv|tsv|jsonl|json|h5|hdf5|npz|pt|pth|bin|arrow|tfrecord|safetensors)$/i;

function classifyEntry(entry) {
  if (entry.type === "dir") return "dir";
  if (ARCHIVE_EXT_RE.test(entry.name)) return "archive";
  if (DATASET_EXT_RE.test(entry.name)) return "dataset";
  return "file";
}

function joinRemotePath(baseDir, name) {
  const sep = baseDir.includes("\\") && !baseDir.includes("/") ? "\\" : "/";
  const trimmed = baseDir.replace(/[\\/]+$/, "");
  return `${trimmed}${sep}${name}`;
}

function getParentDir(fullPath) {
  const sep = fullPath.includes("\\") && !fullPath.includes("/") ? "\\" : "/";
  const cleaned = fullPath.replace(/[\\/]+$/, "");
  const idx = cleaned.lastIndexOf(sep);
  if (idx <= 0) return sep === "\\" ? cleaned : "/";
  return cleaned.slice(0, idx) || (sep === "\\" ? cleaned : "/");
}

function renderBreadcrumbs(fullPath) {
  clearChildren(els.breadcrumbsBar);
  if (!fullPath) return;

  const isWin = fullPath.includes("\\") && !fullPath.includes("/");
  const sep = isWin ? "\\" : "/";
  const parts = fullPath.split(/[\\/]+/).filter(Boolean);

  const crumbs = [];
  if (!isWin && fullPath.startsWith("/")) {
    crumbs.push({ label: "/", path: "/" });
    let acc = "";
    for (const part of parts) {
      acc += `/${part}`;
      crumbs.push({ label: part, path: acc });
    }
  } else {
    let acc = "";
    for (let i = 0; i < parts.length; i += 1) {
      acc = i === 0 ? `${parts[i]}${sep}` : `${acc.replace(/[\\/]+$/, "")}${sep}${parts[i]}`;
      crumbs.push({ label: parts[i], path: acc });
    }
  }

  crumbs.forEach((crumb, idx) => {
    if (idx > 0) {
      const sepSpan = document.createElement("span");
      sepSpan.className = "crumb-sep";
      sepSpan.textContent = "›";
      els.breadcrumbsBar.appendChild(sepSpan);
    }
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "crumb-btn";
    btn.textContent = crumb.label;
    btn.addEventListener("click", () => void browseRemoteDir(crumb.path));
    els.breadcrumbsBar.appendChild(btn);
  });
}

function openFileAction(action) {
  state.pendingFileAction = action;
  els.fileActionBar.classList.remove("hidden");
  if (action.type === "mkdir") {
    els.fileActionLabel.textContent = `在 ${state.currentBrowsePath} 新建文件夹：`;
    els.fileActionInput.classList.remove("hidden");
    els.fileActionInput.value = "";
    els.fileActionInput.placeholder = "输入新文件夹名称";
    els.fileActionConfirmBtn.textContent = "创建";
    els.fileActionConfirmBtn.className = "btn btn-primary btn-xs";
    els.fileActionInput.focus();
  } else if (action.type === "rename") {
    els.fileActionLabel.textContent = `将「${action.entry.name}」重命名为：`;
    els.fileActionInput.classList.remove("hidden");
    els.fileActionInput.value = action.entry.name;
    els.fileActionInput.placeholder = "输入新名称";
    els.fileActionConfirmBtn.textContent = "确定";
    els.fileActionConfirmBtn.className = "btn btn-primary btn-xs";
    els.fileActionInput.focus();
  } else if (action.type === "delete") {
    els.fileActionLabel.textContent = `确认删除「${action.entry.path}」？（不可恢复）`;
    els.fileActionInput.classList.add("hidden");
    els.fileActionConfirmBtn.textContent = "确认删除";
    els.fileActionConfirmBtn.className = "btn btn-danger btn-xs";
  }
}

function closeFileAction() {
  state.pendingFileAction = null;
  els.fileActionBar.classList.add("hidden");
  els.fileActionInput.value = "";
}

async function confirmFileAction() {
  const act = state.pendingFileAction;
  if (!act) return;
  els.fileActionConfirmBtn.disabled = true;
  try {
    if (act.type === "mkdir") {
      const name = els.fileActionInput.value.trim();
      if (!name) throw new Error("请输入文件夹名称");
      const targetPath = joinRemotePath(state.currentBrowsePath, name);
      await apiPost("/api/files/mkdir", { remote_path: targetPath });
      showToast(`已创建文件夹: ${name}`);
    } else if (act.type === "rename") {
      const newName = els.fileActionInput.value.trim();
      if (!newName || newName === act.entry.name) {
        closeFileAction();
        return;
      }
      const parent = getParentDir(act.entry.path);
      const newPath = joinRemotePath(parent, newName);
      await apiPost("/api/files/rename", { old_path: act.entry.path, new_path: newPath });
      showToast(`已重命名为: ${newName}`);
    } else if (act.type === "delete") {
      await apiPost("/api/files/delete", { remote_path: act.entry.path });
      showToast(`已删除: ${act.entry.name}`);
    }
    closeFileAction();
    await browseRemoteDir(state.currentBrowsePath);
  } catch (err) {
    showToast(err.message, "err");
  } finally {
    els.fileActionConfirmBtn.disabled = false;
  }
}

async function previewRemote(entry) {
  try {
    const res = await apiPost("/api/files/preview", { remote_path: entry.path });
    els.filePreviewCard.classList.remove("hidden");
    els.filePreviewTitle.textContent = entry.name;
    if (res.is_binary) {
      els.filePreviewMeta.textContent = `${formatBytes(res.size_bytes)} · 二进制文件`;
      els.filePreviewOutput.textContent = "该文件包含二进制内容，请使用下方「下载到本地」或 Python 脚本读取。";
    } else {
      const truncNote = res.truncated ? "（仅显示前 64 KB）" : "";
      els.filePreviewMeta.textContent = `${formatBytes(res.size_bytes)}${truncNote}`;
      els.filePreviewOutput.textContent = res.content || "(空文件)";
    }
  } catch (err) {
    showToast(err.message, "err");
  }
}

function renderFilesList() {
  clearChildren(els.filesList);
  const query = state.fileFilterQuery.trim().toLowerCase();
  const filtered = state.currentBrowseEntries.filter((e) =>
    !query || e.name.toLowerCase().includes(query)
  );

  if (filtered.length === 0) {
    const empty = document.createElement("div");
    empty.className = "muted-text";
    empty.textContent = state.currentBrowseEntries.length === 0 ? "目录为空" : "没有匹配的文件";
    els.filesList.appendChild(empty);
    return;
  }

  for (const entry of filtered) {
    const kind = classifyEntry(entry);
    const item = document.createElement("div");
    item.className = "file-item";

    const mainBtn = document.createElement("button");
    mainBtn.type = "button";
    mainBtn.className = "file-main";

    const nameSpan = document.createElement("span");
    nameSpan.className = "file-name";
    const prefix =
      kind === "dir"
        ? "[目录] "
        : kind === "archive"
        ? "[压缩包] "
        : kind === "dataset"
        ? "[数据] "
        : "[文件] ";
    nameSpan.textContent = prefix + entry.name;

    const metaSpan = document.createElement("span");
    metaSpan.className = "file-meta";
    const dateStr = entry.mtime ? entry.mtime.slice(0, 10) : "";
    metaSpan.textContent = kind === "dir" ? dateStr || "目录" : `${formatBytes(entry.size)} ${dateStr}`.trim();

    mainBtn.append(nameSpan, metaSpan);
    mainBtn.addEventListener("click", () => {
      if (kind === "dir") {
        void browseRemoteDir(entry.path);
      } else {
        els.downloadRemoteInput.value = entry.path;
        showToast(`已填入下载源路径: ${entry.path}`);
      }
    });

    const actions = document.createElement("div");
    actions.className = "inline-actions";

    if (kind === "dir" || kind === "archive" || kind === "dataset") {
      const dsBtn = document.createElement("button");
      dsBtn.type = "button";
      dsBtn.className = "btn btn-primary btn-xs";
      dsBtn.textContent = "设为数据集";
      dsBtn.addEventListener("click", () => {
        els.datasetDriveInput.value = entry.path;
        els.datasetModeSelect.value = kind === "archive" ? "extract" : "env_only";
        switchTab("jobs");
        showToast(`已绑定数据集 ${entry.name}`);
      });
      actions.appendChild(dsBtn);
    }

    if (kind !== "dir") {
      const previewBtn = document.createElement("button");
      previewBtn.type = "button";
      previewBtn.className = "btn btn-secondary btn-xs";
      previewBtn.textContent = "预览";
      previewBtn.addEventListener("click", () => void previewRemote(entry));
      actions.appendChild(previewBtn);
    }

    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "btn btn-ghost btn-xs";
    copyBtn.textContent = "复制路径";
    copyBtn.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(entry.path);
        showToast(`已复制: ${entry.path}`);
      } catch {
        els.downloadRemoteInput.value = entry.path;
        showToast(`路径已填入下载框: ${entry.path}`);
      }
    });

    const renameBtn = document.createElement("button");
    renameBtn.type = "button";
    renameBtn.className = "btn btn-ghost btn-xs";
    renameBtn.textContent = "重命名";
    renameBtn.addEventListener("click", () => openFileAction({ type: "rename", entry }));

    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className = "btn btn-danger btn-xs";
    delBtn.textContent = "删除";
    delBtn.addEventListener("click", () => openFileAction({ type: "delete", entry }));

    actions.append(copyBtn, renameBtn, delBtn);
    item.append(mainBtn, actions);
    els.filesList.appendChild(item);
  }
}

async function browseRemoteDir(targetPath) {
  if (!state.connected) {
    showToast("请先连接 Colab", "err");
    return;
  }
  const reqPath = String(targetPath || "/content").trim() || "/content";
  if (state.status && state.status.drive_mounted === false && reqPath.startsWith("/content/drive")) {
    els.driveMountNotice.textContent = "当前 Google Drive 未挂载，可点击上方「/content」浏览本地目录，或在 Colab 单元格授权挂载 Drive。";
    els.driveMountNotice.classList.remove("hidden");
  } else {
    els.driveMountNotice.classList.add("hidden");
  }

  try {
    const res = await apiPost("/api/files/list", { remote_path: reqPath, max_entries: 300 });
    state.currentBrowsePath = res.remote_path || reqPath;
    state.currentBrowseEntries = Array.isArray(res.entries) ? res.entries : [];
    els.browsePathInput.value = state.currentBrowsePath;
    closeFileAction();
    renderBreadcrumbs(state.currentBrowsePath);
    renderFilesList();
  } catch (err) {
    showToast(err.message, "err");
  }
}

// ==================== 事件绑定 ====================

els.refreshBtn.addEventListener("click", () => {
  void refreshState();
});

els.copyBootstrapBtn.addEventListener("click", async () => {
  try {
    const data = await apiGet("/api/bootstrap");
    const script = data.script || "";
    try {
      await navigator.clipboard.writeText(script);
      showToast("引导脚本已复制到剪贴板，请粘贴到 Colab 单元格运行。");
    } catch {
      els.bootstrapTextarea.value = script;
      els.manualScriptBox.classList.remove("hidden");
      els.bootstrapTextarea.focus();
      els.bootstrapTextarea.select();
      showToast("请在下方文本框中全选复制引导脚本");
    }
  } catch (err) {
    showToast(err.message, "err");
  }
});

els.closeScriptBoxBtn.addEventListener("click", () => {
  els.manualScriptBox.classList.add("hidden");
});

els.smartPasteInput.addEventListener("input", () => {
  const parsed = parseConnectionFromText(els.smartPasteInput.value);
  if (parsed?.url) els.urlInput.value = parsed.url;
  if (parsed?.token) els.tokenInput.value = parsed.token;
});

els.connectBtn.addEventListener("click", async () => {
  els.connectBtn.disabled = true;
  try {
    await apiPost("/api/connect", {
      url: els.urlInput.value.trim(),
      token: els.tokenInput.value.trim(),
      rawText: els.smartPasteInput.value.trim(),
    });
    state.hasAutoCollapsedConn = false;
    showToast("Colab 连接成功！");
    await refreshState();
  } catch (err) {
    showToast(err.message, "err");
  } finally {
    els.connectBtn.disabled = false;
  }
});

els.disconnectBtn.addEventListener("click", async () => {
  try {
    await apiPost("/api/disconnect", {});
    state.selectedJobId = null;
    state.logOffset = -1;
    els.tokenInput.value = "";
    els.smartPasteInput.value = "";
    showToast("已断开本地连接记录");
    await refreshState();
  } catch (err) {
    showToast(err.message, "err");
  }
});

// 页签切换
document.querySelectorAll(".tab-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    switchTab(btn.dataset.tab);
  });
});

els.scanDriveBtn.addEventListener("click", () => {
  void scanDrive();
});

// 训练表单提交
els.jobForm.addEventListener("submit", async (evt) => {
  evt.preventDefault();
  els.startJobBtn.disabled = true;
  try {
    await launchTraining({
      name: els.jobNameInput.value.trim(),
      command: els.jobCmdInput.value.trim(),
      cwd: els.jobCwdInput.value.trim(),
      sync_local_path: els.syncLocalInput.value.trim(),
      sync_remote_path: els.syncRemoteInput.value.trim(),
      dataset_drive_path: els.datasetDriveInput.value.trim(),
      dataset_local_path: els.datasetLocalInput.value.trim(),
      dataset_mode: els.datasetModeSelect.value,
    });
  } catch (err) {
    showToast(err.message, "err");
  } finally {
    els.startJobBtn.disabled = false;
  }
});

els.savePresetBtn.addEventListener("click", async () => {
  try {
    const res = await apiPost("/api/presets/save", {
      name: els.jobNameInput.value.trim(),
      cwd: els.jobCwdInput.value.trim() || "/content",
      command: els.jobCmdInput.value.trim(),
      local_sync_path: els.syncLocalInput.value.trim(),
      remote_sync_path: els.syncRemoteInput.value.trim(),
      dataset_drive_path: els.datasetDriveInput.value.trim(),
      dataset_local_path: els.datasetLocalInput.value.trim(),
      dataset_mode: els.datasetModeSelect.value,
    });
    renderPresets(res.presets);
    showToast(`已保存预设「${res.preset.name}」`);
  } catch (err) {
    showToast(err.message, "err");
  }
});

els.refreshLogsBtn.addEventListener("click", () => {
  void fetchSelectedLogs(false);
});

els.copyLogsBtn.addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(els.jobLogOutput.textContent || "");
    showToast("日志已复制到剪贴板");
  } catch {
    showToast("当前环境限制剪贴板写入，请手动选中复制", "err");
  }
});

// 上传/下载/文件浏览
els.uploadForm.addEventListener("submit", async (evt) => {
  evt.preventDefault();
  els.uploadBtn.disabled = true;
  try {
    const excludeRaw = els.uploadExcludeInput.value.trim();
    const exclude = excludeRaw
      ? excludeRaw.split(",").map((s) => s.trim()).filter(Boolean)
      : undefined;
    const res = await apiPost("/api/upload", {
      local_path: els.uploadLocalInput.value.trim(),
      remote_path: els.uploadRemoteInput.value.trim(),
      exclude,
    });
    const detail = res.is_tar_gz
      ? `目录解压 ${res.extracted_files} 个文件`
      : `写入 ${formatBytes(res.bytes_written)}`;
    showToast(`上传完成：${res.remote_path}（${detail}）`);
    void browseRemoteDir(state.currentBrowsePath);
  } catch (err) {
    showToast(err.message, "err");
  } finally {
    els.uploadBtn.disabled = false;
  }
});

els.downloadForm.addEventListener("submit", async (evt) => {
  evt.preventDefault();
  els.downloadBtn.disabled = true;
  try {
    const res = await apiPost("/api/download", {
      remote_path: els.downloadRemoteInput.value.trim(),
      local_path: els.downloadLocalInput.value.trim(),
    });
    showToast(`下载完成：${res.local_path}`);
  } catch (err) {
    showToast(err.message, "err");
  } finally {
    els.downloadBtn.disabled = false;
  }
});

els.browseGoBtn.addEventListener("click", () => {
  void browseRemoteDir(els.browsePathInput.value);
});

els.browseRefreshBtn.addEventListener("click", () => {
  void browseRemoteDir(state.currentBrowsePath);
});

els.mkdirOpenBtn.addEventListener("click", () => {
  if (!state.connected) {
    showToast("请先连接 Colab", "err");
    return;
  }
  openFileAction({ type: "mkdir" });
});

els.fileActionConfirmBtn.addEventListener("click", () => {
  void confirmFileAction();
});

els.fileActionCancelBtn.addEventListener("click", () => {
  closeFileAction();
});

els.fileFilterInput.addEventListener("input", () => {
  state.fileFilterQuery = els.fileFilterInput.value;
  renderFilesList();
});

els.filePreviewCloseBtn.addEventListener("click", () => {
  els.filePreviewCard.classList.add("hidden");
});

els.filePreviewCopyBtn.addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(els.filePreviewOutput.textContent || "");
    showToast("文件内容已复制");
  } catch {
    showToast("当前环境限制剪贴板写入，请手动选中复制", "err");
  }
});

els.useCurrentDirUploadBtn.addEventListener("click", () => {
  els.uploadRemoteInput.value = state.currentBrowsePath || "/content";
  showToast(`上传目标已设为 ${els.uploadRemoteInput.value}`);
});

els.parentDirBtn.addEventListener("click", () => {
  const cur = (state.currentBrowsePath || "/content").replace(/[\\/]+$/, "");
  void browseRemoteDir(getParentDir(cur));
});

document.querySelectorAll(".quick-dir-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    void browseRemoteDir(btn.dataset.path);
  });
});

// 快捷命令执行
document.querySelectorAll(".cmd-chip").forEach((chip) => {
  chip.addEventListener("click", () => {
    els.execCmdInput.value = chip.dataset.cmd || "";
  });
});

els.execForm.addEventListener("submit", async (evt) => {
  evt.preventDefault();
  els.execRunBtn.disabled = true;
  els.execMeta.textContent = "执行中...";
  try {
    const res = await apiPost("/api/exec", {
      command: els.execCmdInput.value.trim(),
      cwd: els.execCwdInput.value.trim() || "/content",
    });
    els.execMeta.textContent = `exit=${res.exit_code} · 耗时 ${res.duration_sec}s`;
    const parts = [];
    if (res.stdout) parts.push(res.stdout);
    if (res.stderr) parts.push(`[stderr]\n${res.stderr}`);
    els.execOutput.textContent = parts.join("\n") || "(无输出)";
  } catch (err) {
    els.execMeta.textContent = "执行失败";
    els.execOutput.textContent = err.message;
  } finally {
    els.execRunBtn.disabled = false;
  }
});

// 定时轮询
setInterval(() => {
  if (els.autoRefreshToggle.checked && state.connected) {
    void refreshState();
  }
}, 5000);

setInterval(() => {
  if (els.logFollowToggle.checked && state.selectedJobId && state.connected) {
    void fetchSelectedLogs(true);
  }
}, 3000);

// 初始化加载
void refreshState();
})();
