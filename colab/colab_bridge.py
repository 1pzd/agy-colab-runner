#!/usr/bin/env python3
"""
Colab Runner 远端桥接服务（零第三方依赖，纯 Python 3 标准库实现）。

在 Google Colab 代码单元格中运行本脚本：
1. 自动挂载 Google Drive（可通过 MOUNT_DRIVE 或环境变量关闭）。
2. 在 127.0.0.1 启动带 Bearer Token 鉴权的轻量 HTTP 控制服务。
3. 自动拉起 Cloudflare Quick Tunnel（*.trycloudflare.com）暴露安全入口并持续保活。
"""

from __future__ import annotations

import base64
import datetime
import hmac
import io
import json
import os
import platform
import re
import secrets
import shutil
import signal
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
import urllib.parse
import urllib.request
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

# ==================== 可调配置区 ====================
MOUNT_DRIVE = True
PORT = int(os.environ.get("COLAB_BRIDGE_PORT", "8765"))
TOKEN = os.environ.get("COLAB_BRIDGE_TOKEN") or secrets.token_hex(24)
# =====================================================

MAX_UPLOAD_BYTES = 50 * 1024 * 1024
DEFAULT_DOWNLOAD_MAX_BYTES = 25 * 1024 * 1024
MAX_DOWNLOAD_LIMIT_BYTES = 50 * 1024 * 1024
MAX_EXEC_STREAM_BYTES = 32 * 1024
DEFAULT_WORKSPACE = "/content" if os.path.isdir("/content") else os.getcwd()

JOBS_DIR = Path(tempfile.gettempdir()) / "colab_runner_jobs"
JOBS_DIR.mkdir(parents=True, exist_ok=True)

_JOBS_LOCK = threading.Lock()
_JOBS: dict[str, dict[str, Any]] = {}


def _now_iso() -> str:
    return datetime.datetime.now(datetime.timezone.utc).isoformat()


def _truncate_bytes(data: bytes, limit: int) -> tuple[str, bool]:
    if len(data) <= limit:
        return data.decode("utf-8", errors="replace"), False
    sliced = data[:limit]
    text = sliced.decode("utf-8", errors="replace")
    return text + f"\n... [输出已截断，仅保留前 {limit} 字节]", True


def _resolve_cwd(raw_cwd: str | None) -> str:
    if raw_cwd and raw_cwd.strip():
        target = os.path.expanduser(raw_cwd.strip())
        if not os.path.isdir(target):
            raise FileNotFoundError(f"工作目录不存在: {target}")
        return target
    return DEFAULT_WORKSPACE


def _build_shell_popen_kwargs(command: str, cwd: str, extra_env: dict[str, str] | None, *, detached: bool) -> tuple[Any, dict[str, Any]]:
    env = os.environ.copy()
    env.setdefault("PYTHONUNBUFFERED", "1")
    if extra_env:
        for k, v in extra_env.items():
            env[str(k)] = str(v)

    kwargs: dict[str, Any] = {
        "cwd": cwd,
        "env": env,
    }

    if os.name == "posix":
        bash_bin = shutil.which("bash")
        if bash_bin:
            args: Any = [bash_bin, "-lc", command]
            kwargs["shell"] = False
        else:
            args = command
            kwargs["shell"] = True
        if detached:
            kwargs["start_new_session"] = True
    else:
        args = command
        kwargs["shell"] = True
        if detached and hasattr(subprocess, "CREATE_NEW_PROCESS_GROUP"):
            kwargs["creationflags"] = subprocess.CREATE_NEW_PROCESS_GROUP

    return args, kwargs


def _collect_gpu_info() -> list[dict[str, Any]]:
    nvidia_smi = shutil.which("nvidia-smi")
    if not nvidia_smi:
        return []
    try:
        proc = subprocess.run(
            [
                nvidia_smi,
                "--query-gpu=name,memory.total,memory.used,memory.free,utilization.gpu,temperature.gpu",
                "--format=csv,noheader,nounits",
            ],
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
        if proc.returncode != 0 or not proc.stdout.strip():
            return []
        gpus: list[dict[str, Any]] = []
        for idx, line in enumerate(proc.stdout.strip().splitlines()):
            parts = [p.strip() for p in line.split(",")]
            if len(parts) < 6:
                continue
            gpus.append(
                {
                    "index": idx,
                    "name": parts[0],
                    "memory_total_mb": _safe_int(parts[1]),
                    "memory_used_mb": _safe_int(parts[2]),
                    "memory_free_mb": _safe_int(parts[3]),
                    "utilization_gpu_pct": _safe_int(parts[4]),
                    "temperature_c": _safe_int(parts[5]),
                }
            )
        return gpus
    except Exception:
        return []


def _safe_int(value: str) -> int | None:
    try:
        return int(float(value))
    except Exception:
        return None


def _collect_memory_info() -> dict[str, Any] | None:
    meminfo = Path("/proc/meminfo")
    if not meminfo.is_file():
        return None
    try:
        raw: dict[str, int] = {}
        for line in meminfo.read_text(encoding="utf-8", errors="ignore").splitlines():
            if ":" not in line:
                continue
            key, rest = line.split(":", 1)
            num_part = rest.strip().split()[0]
            raw[key.strip()] = int(num_part)
        total_kb = raw.get("MemTotal")
        avail_kb = raw.get("MemAvailable", raw.get("MemFree"))
        if total_kb is None:
            return None
        return {
            "total_mb": round(total_kb / 1024, 1),
            "available_mb": round(avail_kb / 1024, 1) if avail_kb is not None else None,
        }
    except Exception:
        return None


def _collect_torch_info() -> dict[str, Any]:
    try:
        import torch  # type: ignore

        cuda_available = bool(torch.cuda.is_available())
        return {
            "installed": True,
            "version": getattr(torch, "__version__", None),
            "cuda_available": cuda_available,
            "cuda_version": getattr(torch.version, "cuda", None),
            "device_count": int(torch.cuda.device_count()) if cuda_available else 0,
        }
    except Exception:
        return {"installed": False}


def _collect_status() -> dict[str, Any]:
    disk_target = "/content" if os.path.isdir("/content") else os.getcwd()
    usage = shutil.disk_usage(disk_target)
    with _JOBS_LOCK:
        active_jobs = sum(1 for j in _JOBS.values() if j["status"] == "running")
        total_jobs = len(_JOBS)

    return {
        "ok": True,
        "timestamp": _now_iso(),
        "hostname": platform.node(),
        "platform": platform.platform(),
        "python_version": platform.python_version(),
        "cpu_count": os.cpu_count(),
        "workspace": DEFAULT_WORKSPACE,
        "drive_mounted": os.path.isdir("/content/drive/MyDrive"),
        "disk": {
            "path": disk_target,
            "total_gb": round(usage.total / (1024**3), 2),
            "used_gb": round(usage.used / (1024**3), 2),
            "free_gb": round(usage.free / (1024**3), 2),
        },
        "memory": _collect_memory_info(),
        "gpus": _collect_gpu_info(),
        "torch": _collect_torch_info(),
        "jobs": {
            "active": active_jobs,
            "total": total_jobs,
        },
    }


def _safe_extract_tar_gz(raw_bytes: bytes, dest_dir: str) -> int:
    dest_path = Path(dest_dir).resolve()
    dest_path.mkdir(parents=True, exist_ok=True)
    extracted_count = 0

    with tarfile.open(fileobj=io.BytesIO(raw_bytes), mode="r:gz") as tf:
        members = tf.getmembers()
        for member in members:
            member_name = member.name.replace("\\", "/")
            if not member_name or member_name == ".":
                continue
            if member_name.startswith("/") or re.match(r"^[A-Za-z]:", member_name):
                raise ValueError(f"禁止解压绝对路径成员: {member.name}")
            parts = [p for p in member_name.split("/") if p and p != "."]
            if any(p == ".." for p in parts):
                raise ValueError(f"禁止路径穿越成员: {member.name}")
            if member.issym() or member.islnk():
                raise ValueError(f"为保证安全，禁止解压符号/硬链接成员: {member.name}")

            target_path = (dest_path / Path(*parts)).resolve()
            if target_path != dest_path and dest_path not in target_path.parents:
                raise ValueError(f"成员路径超出目标目录范围: {member.name}")

        for member in members:
            member_name = member.name.replace("\\", "/")
            if not member_name or member_name == ".":
                continue
            parts = [p for p in member_name.split("/") if p and p != "."]
            target_path = (dest_path / Path(*parts)).resolve()
            if member.isdir():
                target_path.mkdir(parents=True, exist_ok=True)
            elif member.isfile():
                target_path.parent.mkdir(parents=True, exist_ok=True)
                src = tf.extractfile(member)
                if src is not None:
                    with src, open(target_path, "wb") as dst:
                        shutil.copyfileobj(src, dst)
                    extracted_count += 1
    return extracted_count


DATASET_ARCHIVE_EXTS = (".zip", ".tar", ".tar.gz", ".tgz")
DATASET_DATA_EXTS = (
    ".parquet",
    ".csv",
    ".tsv",
    ".jsonl",
    ".json",
    ".h5",
    ".hdf5",
    ".npz",
    ".pt",
    ".pth",
    ".bin",
    ".arrow",
    ".tfrecord",
    ".safetensors",
)


def _strip_dataset_ext(filename: str) -> str:
    lower = filename.lower()
    for ext in (".tar.gz", ".tgz", ".tar", ".zip"):
        if lower.endswith(ext):
            return filename[: -len(ext)] or filename
    return Path(filename).stem or filename


def _scan_drive_datasets(root_dir: str, max_depth: int = 3, max_items: int = 120) -> dict[str, Any]:
    root_path = Path(os.path.expanduser(root_dir))
    if not root_path.exists() or not root_path.is_dir():
        return {
            "ok": True,
            "mounted": False,
            "root": str(root_path),
            "items": [],
            "message": "Google Drive 尚未挂载或目录不存在",
        }

    items: list[dict[str, Any]] = []
    skip_dirs = {".trash", ".trashes", ".ipynb_checkpoints", "__pycache__", ".git"}

    def walk_dir(current: Path, depth: int) -> None:
        if len(items) >= max_items:
            return
        try:
            entries = sorted(os.scandir(current), key=lambda e: e.name.lower())
        except OSError:
            return

        for entry in entries:
            if len(items) >= max_items:
                return
            name = entry.name
            if name.startswith(".") or name.lower() in skip_dirs:
                continue
            entry_path = Path(entry.path)
            try:
                if entry.is_dir(follow_symlinks=False):
                    child_count = 0
                    has_data_child = False
                    try:
                        with os.scandir(entry_path) as sub_it:
                            for sub in sub_it:
                                if sub.name.startswith("."):
                                    continue
                                child_count += 1
                                sub_lower = sub.name.lower()
                                if sub_lower.endswith(DATASET_ARCHIVE_EXTS) or sub_lower.endswith(DATASET_DATA_EXTS):
                                    has_data_child = True
                    except OSError:
                        pass

                    if has_data_child or depth == 1 or "data" in name.lower() or "dataset" in name.lower():
                        items.append(
                            {
                                "name": name,
                                "path": str(entry_path),
                                "kind": "dir",
                                "size_bytes": 0,
                                "child_count": child_count,
                            }
                        )
                    if depth < max_depth:
                        walk_dir(entry_path, depth + 1)
                elif entry.is_file(follow_symlinks=False):
                    lower = name.lower()
                    if lower.endswith(DATASET_ARCHIVE_EXTS):
                        items.append(
                            {
                                "name": name,
                                "path": str(entry_path),
                                "kind": "archive",
                                "size_bytes": entry.stat(follow_symlinks=False).st_size,
                            }
                        )
                    elif lower.endswith(DATASET_DATA_EXTS):
                        items.append(
                            {
                                "name": name,
                                "path": str(entry_path),
                                "kind": "data_file",
                                "size_bytes": entry.stat(follow_symlinks=False).st_size,
                            }
                        )
            except OSError:
                continue

    walk_dir(root_path, 1)
    return {
        "ok": True,
        "mounted": True,
        "root": str(root_path),
        "items": items,
    }


def _validate_archive_member(dest_path: Path, raw_name: str) -> Path | None:
    member_name = raw_name.replace("\\", "/")
    if not member_name or member_name == ".":
        return None
    if member_name.startswith("/") or re.match(r"^[A-Za-z]:", member_name):
        raise ValueError(f"禁止解压绝对路径成员: {raw_name}")
    parts = [p for p in member_name.split("/") if p and p != "."]
    if any(p == ".." for p in parts):
        raise ValueError(f"禁止路径穿越成员: {raw_name}")
    if not parts:
        return None
    target_path = (dest_path / Path(*parts)).resolve()
    if target_path != dest_path and dest_path not in target_path.parents:
        raise ValueError(f"成员路径超出目标目录范围: {raw_name}")
    return target_path


def _safe_extract_zip_file(zip_path: Path, dest_dir: Path) -> int:
    dest_path = dest_dir.resolve()
    dest_path.mkdir(parents=True, exist_ok=True)
    extracted = 0
    with zipfile.ZipFile(zip_path, "r") as zf:
        infos = zf.infolist()
        for info in infos:
            _validate_archive_member(dest_path, info.filename)
        for info in infos:
            target = _validate_archive_member(dest_path, info.filename)
            if target is None:
                continue
            if info.is_dir():
                target.mkdir(parents=True, exist_ok=True)
            else:
                target.parent.mkdir(parents=True, exist_ok=True)
                with zf.open(info, "r") as src, open(target, "wb") as dst:
                    shutil.copyfileobj(src, dst)
                extracted += 1
    return extracted


def _safe_extract_tar_file(tar_path: Path, dest_dir: Path) -> int:
    dest_path = dest_dir.resolve()
    dest_path.mkdir(parents=True, exist_ok=True)
    extracted = 0
    with tarfile.open(tar_path, "r:*") as tf:
        members = tf.getmembers()
        for member in members:
            _validate_archive_member(dest_path, member.name)
            if member.issym() or member.islnk():
                raise ValueError(f"为保证安全，禁止解压符号/硬链接成员: {member.name}")
        for member in members:
            target = _validate_archive_member(dest_path, member.name)
            if target is None:
                continue
            if member.isdir():
                target.mkdir(parents=True, exist_ok=True)
            elif member.isfile():
                target.parent.mkdir(parents=True, exist_ok=True)
                src = tf.extractfile(member)
                if src is not None:
                    with src, open(target, "wb") as dst:
                        shutil.copyfileobj(src, dst)
                    extracted += 1
    return extracted


def _prepare_drive_dataset(
    drive_path: str, target_path: str | None = None, mode: str = "env_only"
) -> dict[str, Any]:
    src = Path(os.path.expanduser(drive_path))
    if not src.exists():
        raise FileNotFoundError(f"Drive 数据集路径不存在: {drive_path}")

    clean_mode = str(mode or "env_only").strip().lower()
    if clean_mode not in ("env_only", "symlink", "copy", "extract"):
        raise ValueError(f"不支持的数据集准备模式: {clean_mode}")

    if clean_mode == "env_only":
        return {
            "ok": True,
            "mode": "env_only",
            "drive_path": str(src),
            "resolved_path": str(src),
            "detail": "直接读取 Drive 原始路径（$DATASET_DIR 已指向该路径）",
        }

    default_name = _strip_dataset_ext(src.name) if clean_mode == "extract" else src.name
    dest = Path(
        os.path.expanduser(target_path.strip())
        if target_path and target_path.strip()
        else str(Path(DEFAULT_WORKSPACE) / "data" / default_name)
    )

    if clean_mode == "symlink":
        dest.parent.mkdir(parents=True, exist_ok=True)
        if dest.is_symlink() or dest.is_file():
            dest.unlink()
        elif dest.is_dir():
            shutil.rmtree(dest)
        try:
            os.symlink(src, dest, target_is_directory=src.is_dir())
            return {
                "ok": True,
                "mode": "symlink",
                "drive_path": str(src),
                "resolved_path": str(dest),
                "detail": f"已建立软链接: {dest} -> {src}",
            }
        except OSError as exc:
            # Windows 无管理员/开发者模式权限时回退拷贝，确保流程不中断
            if src.is_dir():
                shutil.copytree(src, dest, dirs_exist_ok=True)
            else:
                shutil.copy2(src, dest)
            return {
                "ok": True,
                "mode": "copy",
                "drive_path": str(src),
                "resolved_path": str(dest),
                "detail": f"系统未允许创建软链接（{exc}），已自动回退为本地拷贝: {dest}",
            }

    if clean_mode == "copy":
        if src.is_dir():
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copytree(src, dest, dirs_exist_ok=True)
        else:
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(src, dest)
        return {
            "ok": True,
            "mode": "copy",
            "drive_path": str(src),
            "resolved_path": str(dest),
            "detail": f"已同步拷贝到本地目录/文件: {dest}",
        }

    # extract
    if not src.is_file():
        raise ValueError(f"extract 模式仅支持压缩包文件: {src}")
    lower = src.name.lower()
    if lower.endswith(".zip"):
        count = _safe_extract_zip_file(src, dest)
    elif lower.endswith((".tar", ".tar.gz", ".tgz")):
        count = _safe_extract_tar_file(src, dest)
    else:
        raise ValueError(f"暂不支持自动解压该格式（支持 .zip/.tar/.tar.gz/.tgz）: {src.name}")
    return {
        "ok": True,
        "mode": "extract",
        "drive_path": str(src),
        "resolved_path": str(dest),
        "extracted_files": count,
        "detail": f"已安全解压 {count} 个文件到 {dest}",
    }


def _is_protected_path(target: Path) -> bool:
    try:
        resolved = target.resolve()
    except OSError:
        resolved = target
    if resolved == resolved.parent:
        return True
    protected_raw = [
        "/",
        str(Path.home()),
        "/content",
        "/content/drive",
        "/content/drive/MyDrive",
        DEFAULT_WORKSPACE,
    ]
    for raw in protected_raw:
        try:
            if resolved == Path(raw).resolve():
                return True
        except OSError:
            continue
    return False


def _monitor_job(job_id: str, proc: subprocess.Popen[Any], log_handle: Any) -> None:
    try:
        rc = proc.wait()
    except Exception:
        rc = -1
    finally:
        try:
            log_handle.flush()
            log_handle.close()
        except Exception:
            pass
    with _JOBS_LOCK:
        job = _JOBS.get(job_id)
        if job is not None:
            if job["status"] == "running":
                job["status"] = "completed" if rc == 0 else "failed"
            job["exit_code"] = rc
            job["ended_at"] = _now_iso()
            job["proc"] = None


def _serialize_job(job: dict[str, Any]) -> dict[str, Any]:
    return {
        "job_id": job["job_id"],
        "name": job["name"],
        "command": job["command"],
        "cwd": job["cwd"],
        "status": job["status"],
        "pid": job["pid"],
        "exit_code": job["exit_code"],
        "started_at": job["started_at"],
        "ended_at": job["ended_at"],
        "log_path": job["log_path"],
    }


def _terminate_process_tree(proc: subprocess.Popen[Any]) -> None:
    if proc.poll() is not None:
        return
    if os.name == "posix":
        try:
            pgid = os.getpgid(proc.pid)
            os.killpg(pgid, signal.SIGTERM)
        except Exception:
            proc.terminate()
        try:
            proc.wait(timeout=3)
        except subprocess.TimeoutExpired:
            try:
                pgid = os.getpgid(proc.pid)
                os.killpg(pgid, signal.SIGKILL)
            except Exception:
                proc.kill()
            proc.wait(timeout=3)
    else:
        proc.terminate()
        try:
            proc.wait(timeout=3)
        except subprocess.TimeoutExpired:
            subprocess.run(
                ["taskkill", "/F", "/T", "/PID", str(proc.pid)],
                capture_output=True,
                check=False,
            )
            try:
                proc.wait(timeout=2)
            except Exception:
                proc.kill()


class BridgeHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, format: str, *args: Any) -> None:
        # 抑制默认控制台逐条访问日志，保持 Colab 单元格输出整洁
        return

    def _send_json(self, status_code: int, payload: dict[str, Any]) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status_code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _read_json_body(self) -> dict[str, Any]:
        raw_len = self.headers.get("Content-Length")
        if not raw_len:
            return {}
        length = int(raw_len)
        if length > 80 * 1024 * 1024:
            raise ValueError("请求体过大，超过 80MB 限制")
        data = self.rfile.read(length)
        if not data:
            return {}
        parsed = json.loads(data.decode("utf-8"))
        if not isinstance(parsed, dict):
            raise ValueError("JSON 请求体必须为对象")
        return parsed

    def _is_authorized(self) -> bool:
        auth = self.headers.get("Authorization", "")
        if not auth.startswith("Bearer "):
            return False
        provided = auth[len("Bearer ") :].strip()
        return hmac.compare_digest(provided, TOKEN)

    def do_GET(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        query = urllib.parse.parse_qs(parsed.query)

        if path == "/health":
            self._send_json(200, {"ok": True})
            return

        if not self._is_authorized():
            self._send_json(401, {"error": "未授权：缺少或无效的 Bearer Token"})
            return

        try:
            if path == "/status":
                self._send_json(200, _collect_status())
                return

            if path == "/jobs":
                with _JOBS_LOCK:
                    items = [_serialize_job(j) for j in _JOBS.values()]
                items.sort(key=lambda x: x["started_at"], reverse=True)
                self._send_json(200, {"jobs": items})
                return

            match = re.fullmatch(r"/jobs/([a-zA-Z0-9_-]+)/logs", path)
            if match:
                job_id = match.group(1)
                with _JOBS_LOCK:
                    job = _JOBS.get(job_id)
                    snapshot = dict(job) if job else None
                if snapshot is None:
                    self._send_json(404, {"error": f"任务不存在: {job_id}"})
                    return

                tail = int(query.get("tail", ["80"])[0])
                offset = int(query.get("offset", ["-1"])[0])
                log_file = Path(snapshot["log_path"])
                total_bytes = log_file.stat().st_size if log_file.exists() else 0

                if not log_file.exists():
                    content = ""
                    next_offset = 0
                elif offset >= 0:
                    start = min(offset, total_bytes)
                    read_limit = 256 * 1024
                    with open(log_file, "rb") as fh:
                        fh.seek(start)
                        chunk = fh.read(read_limit)
                    content = chunk.decode("utf-8", errors="replace")
                    next_offset = start + len(chunk)
                else:
                    tail = max(1, min(tail, 2000))
                    # 为大日志文件仅读取尾部最多 512KB 后按行截取
                    max_tail_bytes = 512 * 1024
                    with open(log_file, "rb") as fh:
                        if total_bytes > max_tail_bytes:
                            fh.seek(total_bytes - max_tail_bytes)
                        raw_tail = fh.read()
                    lines = raw_tail.decode("utf-8", errors="replace").splitlines()
                    content = "\n".join(lines[-tail:])
                    next_offset = total_bytes

                self._send_json(
                    200,
                    {
                        "job_id": job_id,
                        "name": snapshot["name"],
                        "status": snapshot["status"],
                        "exit_code": snapshot["exit_code"],
                        "started_at": snapshot["started_at"],
                        "ended_at": snapshot["ended_at"],
                        "total_bytes": total_bytes,
                        "next_offset": next_offset,
                        "content": content,
                    },
                )
                return

            self._send_json(404, {"error": f"未知接口: {path}"})
        except Exception as exc:
            self._send_json(500, {"error": str(exc)})

    def do_POST(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path

        if not self._is_authorized():
            self._send_json(401, {"error": "未授权：缺少或无效的 Bearer Token"})
            return

        try:
            body = self._read_json_body()

            if path == "/exec":
                command = str(body.get("command", "")).strip()
                if not command:
                    self._send_json(400, {"error": "command 不能为空"})
                    return
                cwd = _resolve_cwd(body.get("cwd"))
                timeout = float(body.get("timeout", 120))
                timeout = max(1.0, min(timeout, 1800.0))
                extra_env = body.get("env")
                if extra_env is not None and not isinstance(extra_env, dict):
                    self._send_json(400, {"error": "env 必须为键值对对象"})
                    return

                args, popen_kwargs = _build_shell_popen_kwargs(command, cwd, extra_env, detached=False)
                t0 = time.monotonic()
                try:
                    proc = subprocess.run(
                        args,
                        capture_output=True,
                        timeout=timeout,
                        check=False,
                        **popen_kwargs,
                    )
                    duration = round(time.monotonic() - t0, 3)
                    stdout_txt, stdout_trunc = _truncate_bytes(proc.stdout or b"", MAX_EXEC_STREAM_BYTES)
                    stderr_txt, stderr_trunc = _truncate_bytes(proc.stderr or b"", MAX_EXEC_STREAM_BYTES)
                    self._send_json(
                        200,
                        {
                            "exit_code": proc.returncode,
                            "stdout": stdout_txt,
                            "stderr": stderr_txt,
                            "stdout_truncated": stdout_trunc,
                            "stderr_truncated": stderr_trunc,
                            "duration_sec": duration,
                            "cwd": cwd,
                        },
                    )
                except subprocess.TimeoutExpired as tex:
                    duration = round(time.monotonic() - t0, 3)
                    stdout_txt, stdout_trunc = _truncate_bytes(tex.stdout or b"", MAX_EXEC_STREAM_BYTES)
                    stderr_txt, stderr_trunc = _truncate_bytes(tex.stderr or b"", MAX_EXEC_STREAM_BYTES)
                    self._send_json(
                        200,
                        {
                            "exit_code": -1,
                            "timed_out": True,
                            "stdout": stdout_txt,
                            "stderr": stderr_txt + f"\n[命令超时，超过 {timeout} 秒]",
                            "stdout_truncated": stdout_trunc,
                            "stderr_truncated": stderr_trunc,
                            "duration_sec": duration,
                            "cwd": cwd,
                        },
                    )
                return

            if path == "/jobs/start":
                command = str(body.get("command", "")).strip()
                if not command:
                    self._send_json(400, {"error": "command 不能为空"})
                    return
                name = str(body.get("name") or "train-job").strip()
                cwd = _resolve_cwd(body.get("cwd"))
                extra_env = body.get("env")
                if extra_env is not None and not isinstance(extra_env, dict):
                    self._send_json(400, {"error": "env 必须为键值对对象"})
                    return

                job_id = f"job-{datetime.datetime.now().strftime('%Y%m%d-%H%M%S')}-{secrets.token_hex(3)}"
                log_path = str(JOBS_DIR / f"{job_id}.log")
                log_handle = open(log_path, "ab")
                header = (
                    f"[colab-runner] job_id={job_id} name={name}\n"
                    f"[colab-runner] cwd={cwd}\n"
                    f"[colab-runner] command={command}\n"
                    f"[colab-runner] started_at={_now_iso()}\n"
                    + "-" * 60
                    + "\n"
                ).encode("utf-8")
                log_handle.write(header)
                log_handle.flush()

                args, popen_kwargs = _build_shell_popen_kwargs(command, cwd, extra_env, detached=True)
                proc = subprocess.Popen(
                    args,
                    stdout=log_handle,
                    stderr=subprocess.STDOUT,
                    stdin=subprocess.DEVNULL,
                    **popen_kwargs,
                )

                job_record: dict[str, Any] = {
                    "job_id": job_id,
                    "name": name,
                    "command": command,
                    "cwd": cwd,
                    "status": "running",
                    "pid": proc.pid,
                    "exit_code": None,
                    "started_at": _now_iso(),
                    "ended_at": None,
                    "log_path": log_path,
                    "proc": proc,
                }
                with _JOBS_LOCK:
                    _JOBS[job_id] = job_record
                    serialized = _serialize_job(job_record)

                t = threading.Thread(target=_monitor_job, args=(job_id, proc, log_handle), daemon=True)
                t.start()
                self._send_json(200, serialized)
                return

            stop_match = re.fullmatch(r"/jobs/([a-zA-Z0-9_-]+)/stop", path)
            if stop_match:
                job_id = stop_match.group(1)
                with _JOBS_LOCK:
                    job = _JOBS.get(job_id)
                    if job is None:
                        self._send_json(404, {"error": f"任务不存在: {job_id}"})
                        return
                    proc = job.get("proc")
                    if job["status"] != "running" or proc is None:
                        self._send_json(200, {"message": "任务已处于非运行状态", "job": _serialize_job(job)})
                        return
                    job["status"] = "stopped"

                _terminate_process_tree(proc)
                with _JOBS_LOCK:
                    job = _JOBS[job_id]
                    if job["ended_at"] is None:
                        job["ended_at"] = _now_iso()
                    if job["exit_code"] is None:
                        job["exit_code"] = proc.poll()
                    serialized = _serialize_job(job)
                self._send_json(200, {"message": "任务已终止", "job": serialized})
                return

            if path == "/files/upload":
                remote_path = str(body.get("remote_path", "")).strip()
                content_b64 = body.get("content_base64")
                is_tar_gz = bool(body.get("is_tar_gz", False))
                if not remote_path or not isinstance(content_b64, str):
                    self._send_json(400, {"error": "remote_path 与 content_base64 均为必填项"})
                    return

                raw_bytes = base64.b64decode(content_b64.encode("ascii"), validate=True)
                if len(raw_bytes) > MAX_UPLOAD_BYTES:
                    self._send_json(413, {"error": f"上传大小超过 {MAX_UPLOAD_BYTES // (1024 * 1024)}MB 限制"})
                    return

                target = Path(os.path.expanduser(remote_path))
                if is_tar_gz:
                    count = _safe_extract_tar_gz(raw_bytes, str(target))
                    self._send_json(
                        200,
                        {
                            "ok": True,
                            "remote_path": str(target),
                            "is_tar_gz": True,
                            "extracted_files": count,
                            "archive_bytes": len(raw_bytes),
                        },
                    )
                else:
                    target.parent.mkdir(parents=True, exist_ok=True)
                    target.write_bytes(raw_bytes)
                    self._send_json(
                        200,
                        {
                            "ok": True,
                            "remote_path": str(target),
                            "is_tar_gz": False,
                            "bytes_written": len(raw_bytes),
                        },
                    )
                return

            if path == "/files/download":
                remote_path = str(body.get("remote_path", "")).strip()
                if not remote_path:
                    self._send_json(400, {"error": "remote_path 不能为空"})
                    return
                max_bytes = int(body.get("max_bytes", DEFAULT_DOWNLOAD_MAX_BYTES))
                max_bytes = max(1024, min(max_bytes, MAX_DOWNLOAD_LIMIT_BYTES))

                target = Path(os.path.expanduser(remote_path))
                if not target.exists():
                    self._send_json(404, {"error": f"远端路径不存在: {remote_path}"})
                    return

                if target.is_file():
                    size = target.stat().st_size
                    if size > max_bytes:
                        self._send_json(
                            413,
                            {"error": f"文件过大（{size} 字节），超过下载限制 {max_bytes} 字节，建议先转存 Google Drive"},
                        )
                        return
                    raw_bytes = target.read_bytes()
                    self._send_json(
                        200,
                        {
                            "ok": True,
                            "remote_path": str(target),
                            "is_tar_gz": False,
                            "size_bytes": len(raw_bytes),
                            "content_base64": base64.b64encode(raw_bytes).decode("ascii"),
                        },
                    )
                    return

                if target.is_dir():
                    buf = io.BytesIO()
                    with tarfile.open(fileobj=buf, mode="w:gz") as tf:
                        for root, _, files in os.walk(target):
                            root_path = Path(root)
                            for fname in files:
                                full_path = root_path / fname
                                rel_path = full_path.relative_to(target)
                                tf.add(full_path, arcname=str(rel_path))
                                if buf.tell() > max_bytes:
                                    self._send_json(
                                        413,
                                        {"error": f"目录打包体积超过下载限制 {max_bytes} 字节，请改用 Google Drive"},
                                    )
                                    return
                    archive_bytes = buf.getvalue()
                    if len(archive_bytes) > max_bytes:
                        self._send_json(
                            413,
                            {"error": f"目录打包体积（{len(archive_bytes)} 字节）超过限制 {max_bytes} 字节"},
                        )
                        return
                    self._send_json(
                        200,
                        {
                            "ok": True,
                            "remote_path": str(target),
                            "is_tar_gz": True,
                            "size_bytes": len(archive_bytes),
                            "content_base64": base64.b64encode(archive_bytes).decode("ascii"),
                        },
                    )
                    return

                self._send_json(400, {"error": f"不支持的路径类型: {remote_path}"})
                return

            if path == "/files/list":
                raw_path = str(body.get("remote_path") or DEFAULT_WORKSPACE).strip()
                max_entries = int(body.get("max_entries", 200))
                max_entries = max(1, min(max_entries, 1000))
                target = Path(os.path.expanduser(raw_path))
                if not target.exists():
                    self._send_json(404, {"error": f"目录不存在: {raw_path}"})
                    return
                if not target.is_dir():
                    self._send_json(400, {"error": f"目标不是目录: {raw_path}"})
                    return

                entries: list[dict[str, Any]] = []
                with os.scandir(target) as it:
                    for entry in it:
                        try:
                            stat = entry.stat(follow_symlinks=False)
                            if entry.is_dir(follow_symlinks=False):
                                ftype = "dir"
                            elif entry.is_symlink():
                                ftype = "symlink"
                            elif entry.is_file(follow_symlinks=False):
                                ftype = "file"
                            else:
                                ftype = "other"
                            entries.append(
                                {
                                    "name": entry.name,
                                    "path": str(Path(target) / entry.name),
                                    "type": ftype,
                                    "size": stat.st_size,
                                    "mtime": datetime.datetime.fromtimestamp(
                                        stat.st_mtime, tz=datetime.timezone.utc
                                    ).isoformat(),
                                }
                            )
                        except OSError:
                            continue

                entries.sort(key=lambda e: (0 if e["type"] == "dir" else 1, e["name"].lower()))
                truncated = len(entries) > max_entries
                self._send_json(
                    200,
                    {
                        "remote_path": str(target),
                        "total_count": len(entries),
                        "truncated": truncated,
                        "entries": entries[:max_entries],
                    },
                )
                return

            if path == "/files/mkdir":
                remote_path = str(body.get("remote_path") or "").strip()
                if not remote_path:
                    self._send_json(400, {"error": "remote_path 不能为空"})
                    return
                target = Path(os.path.expanduser(remote_path))
                target.mkdir(parents=True, exist_ok=True)
                self._send_json(200, {"ok": True, "remote_path": str(target)})
                return

            if path == "/files/rename":
                old_raw = str(body.get("old_path") or "").strip()
                new_raw = str(body.get("new_path") or "").strip()
                if not old_raw or not new_raw:
                    self._send_json(400, {"error": "old_path 与 new_path 均为必填项"})
                    return
                old_target = Path(os.path.expanduser(old_raw))
                new_target = Path(os.path.expanduser(new_raw))
                if not old_target.exists() and not old_target.is_symlink():
                    self._send_json(404, {"error": f"源路径不存在: {old_raw}"})
                    return
                if _is_protected_path(old_target):
                    self._send_json(400, {"error": f"为保证安全，禁止重命名受保护目录: {old_raw}"})
                    return
                if new_target.exists() or new_target.is_symlink():
                    self._send_json(400, {"error": f"目标路径已存在: {new_raw}"})
                    return
                new_target.parent.mkdir(parents=True, exist_ok=True)
                os.rename(old_target, new_target)
                self._send_json(
                    200,
                    {"ok": True, "old_path": str(old_target), "new_path": str(new_target)},
                )
                return

            if path == "/files/delete":
                remote_path = str(body.get("remote_path") or "").strip()
                if not remote_path:
                    self._send_json(400, {"error": "remote_path 不能为空"})
                    return
                target = Path(os.path.expanduser(remote_path))
                if not target.exists() and not target.is_symlink():
                    self._send_json(404, {"error": f"路径不存在: {remote_path}"})
                    return
                if _is_protected_path(target):
                    self._send_json(400, {"error": f"为保证安全，禁止删除受保护根目录: {remote_path}"})
                    return
                if target.is_symlink() or target.is_file():
                    target.unlink()
                elif target.is_dir():
                    shutil.rmtree(target)
                else:
                    self._send_json(400, {"error": f"不支持的路径类型: {remote_path}"})
                    return
                self._send_json(200, {"ok": True, "deleted_path": str(target)})
                return

            if path == "/files/preview":
                remote_path = str(body.get("remote_path") or "").strip()
                if not remote_path:
                    self._send_json(400, {"error": "remote_path 不能为空"})
                    return
                max_bytes = max(1024, min(int(body.get("max_bytes", 65536)), 262144))
                target = Path(os.path.expanduser(remote_path))
                if not target.exists():
                    self._send_json(404, {"error": f"文件不存在: {remote_path}"})
                    return
                if not target.is_file():
                    self._send_json(400, {"error": f"仅支持预览普通文件: {remote_path}"})
                    return
                size_bytes = target.stat().st_size
                with open(target, "rb") as fh:
                    chunk = fh.read(max_bytes + 1)
                truncated = len(chunk) > max_bytes
                if truncated:
                    chunk = chunk[:max_bytes]
                is_binary = b"\x00" in chunk
                content = "" if is_binary else chunk.decode("utf-8", errors="replace")
                self._send_json(
                    200,
                    {
                        "ok": True,
                        "remote_path": str(target),
                        "size_bytes": size_bytes,
                        "is_binary": is_binary,
                        "truncated": truncated,
                        "content": content,
                    },
                )
                return

            if path == "/drive/datasets":
                root_dir = str(body.get("root") or "/content/drive/MyDrive").strip()
                max_depth = max(1, min(int(body.get("max_depth", 3)), 6))
                max_items = max(1, min(int(body.get("max_items", 120)), 500))
                self._send_json(200, _scan_drive_datasets(root_dir, max_depth=max_depth, max_items=max_items))
                return

            if path == "/drive/prepare_dataset":
                drive_path = str(body.get("drive_path") or "").strip()
                if not drive_path:
                    self._send_json(400, {"error": "drive_path 不能为空"})
                    return
                target_path = body.get("target_path")
                mode = str(body.get("mode") or "env_only").strip()
                self._send_json(200, _prepare_drive_dataset(drive_path, target_path, mode))
                return

            self._send_json(404, {"error": f"未知接口: {path}"})
        except FileNotFoundError as exc:
            self._send_json(404, {"error": str(exc)})
        except ValueError as exc:
            self._send_json(400, {"error": str(exc)})
        except Exception as exc:
            self._send_json(500, {"error": str(exc)})


def _maybe_mount_drive() -> None:
    if not MOUNT_DRIVE or os.environ.get("COLAB_BRIDGE_MOUNT_DRIVE") == "0":
        return
    if os.path.isdir("/content/drive/MyDrive"):
        print("[Colab Runner] Google Drive 已挂载: /content/drive/MyDrive")
        return
    try:
        from google.colab import drive  # type: ignore

        print("[Colab Runner] 正在挂载 Google Drive ...")
        drive.mount("/content/drive", force_remount=False)
        print("[Colab Runner] Google Drive 挂载完成。")
    except ImportError:
        # 非 Colab 环境跳过
        pass
    except Exception as exc:
        print(f"[Colab Runner] 警告：挂载 Google Drive 失败（不影响本地 /content 训练）: {exc}")


def _ensure_cloudflared() -> str:
    existing = shutil.which("cloudflared")
    if existing:
        return existing

    arch = platform.machine().lower()
    if arch in ("x86_64", "amd64"):
        bin_name = "cloudflared-linux-amd64"
    elif arch in ("aarch64", "arm64"):
        bin_name = "cloudflared-linux-arm64"
    else:
        raise RuntimeError(f"当前架构 {arch} 暂不支持自动下载 cloudflared，请手动安装后再运行。")

    target = Path("/tmp/cloudflared")
    if not target.exists() or target.stat().st_size < 1024 * 1024:
        url = f"https://github.com/cloudflare/cloudflared/releases/latest/download/{bin_name}"
        print(f"[Colab Runner] 正在下载 cloudflared: {url}")
        urllib.request.urlretrieve(url, str(target))
    target.chmod(0o755)
    return str(target)


def _start_cloudflare_tunnel(port: int) -> tuple[subprocess.Popen[str], str]:
    cf_bin = _ensure_cloudflared()
    proc = subprocess.Popen(
        [cf_bin, "tunnel", "--url", f"http://127.0.0.1:{port}", "--no-autoupdate"],
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        bufsize=1,
    )

    pattern = re.compile(r"https://[a-zA-Z0-9-]+\.trycloudflare\.com")
    deadline = time.monotonic() + 40.0
    captured_lines: list[str] = []

    def _drain_remaining() -> None:
        if proc.stdout is None:
            return
        for _ in proc.stdout:
            pass

    assert proc.stdout is not None
    while time.monotonic() < deadline:
        if proc.poll() is not None:
            break
        line = proc.stdout.readline()
        if not line:
            time.sleep(0.1)
            continue
        captured_lines.append(line.rstrip())
        m = pattern.search(line)
        if m:
            threading.Thread(target=_drain_remaining, daemon=True).start()
            return proc, m.group(0)

    _terminate_process_tree(proc)  # type: ignore[arg-type]
    tail = "\n".join(captured_lines[-10:])
    raise RuntimeError(f"获取 Cloudflare 隧道地址超时。cloudflared 输出:\n{tail}")


def main() -> None:
    _maybe_mount_drive()

    server = ThreadingHTTPServer(("127.0.0.1", PORT), BridgeHandler)
    server_thread = threading.Thread(target=server.serve_forever, daemon=True)
    server_thread.start()

    if os.environ.get("COLAB_BRIDGE_NO_TUNNEL") == "1":
        print(f"LOCAL_READY url=http://127.0.0.1:{PORT} token={TOKEN}", flush=True)
        try:
            while True:
                time.sleep(0.5)
        except KeyboardInterrupt:
            pass
        finally:
            server.shutdown()
            server.server_close()
        return

    print(f"[Colab Runner] 本地控制服务已在 127.0.0.1:{PORT} 启动，正在建立 Cloudflare 隧道...")
    cf_proc, public_url = _start_cloudflare_tunnel(PORT)

    banner = f"""
====================================================================
  Colab Runner 桥接已就绪！请保持当前单元格持续运行（不要停止）。
--------------------------------------------------------------------
  隧道地址 (URL):   {public_url}
  鉴权密钥 (Token): {TOKEN}
--------------------------------------------------------------------
  请复制下面这行发给 Antigravity：
  连接 Colab：URL={public_url} Token={TOKEN}
====================================================================
"""
    print(banner, flush=True)

    try:
        while True:
            if cf_proc.poll() is not None:
                print(f"[Colab Runner] 警告：cloudflared 隧道已退出（exit={cf_proc.returncode}），请重新运行本单元格。")
                break
            time.sleep(2.0)
    except KeyboardInterrupt:
        print("\n[Colab Runner] 收到停止信号，正在清理服务与隧道...")
    finally:
        try:
            _terminate_process_tree(cf_proc)  # type: ignore[arg-type]
        except Exception:
            pass
        server.shutdown()
        server.server_close()
        print("[Colab Runner] 已停止。")


if __name__ == "__main__":
    main()
