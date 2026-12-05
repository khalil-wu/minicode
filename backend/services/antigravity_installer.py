"""Managed Antigravity CLI installation backed by Google's official release manifest."""
from __future__ import annotations

import asyncio
import contextlib
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import shutil
import stat
import time
from typing import Any, Awaitable, Callable
from urllib.parse import urlsplit
import uuid

from backend.application_network import application_http_client
from backend.atomic_io import atomic_write_text, file_mutation_locks, run_blocking_io

ANTIGRAVITY_CLI_MANIFEST_BASE = (
    "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests"
)
MAX_MANIFEST_BYTES = 256 * 1024
MAX_DOWNLOAD_BYTES = 512 * 1024 * 1024
_VERSION_RE = re.compile(r"^\d+\.\d+\.\d+$")
_SHA512_RE = re.compile(r"^[a-fA-F0-9]{128}$")
_RELEASE_ID_RE = re.compile(r"^[a-f0-9]{64}$")
_REST_PATH_RE = re.compile(r"^\d+/")


def _managed_root(state_dir: Path) -> Path:
    return Path(state_dir) / "official-agents" / "managed" / "antigravity"


def _directory_size_bytes(path: Path) -> int:
    total = 0
    if not path.exists():
        return 0
    for root_dir, _, filenames in os.walk(path, followlinks=False):
        for name in filenames:
            entry = Path(root_dir) / name
            try:
                if entry.is_symlink():
                    continue
                total += entry.lstat().st_size
            except OSError:
                continue
    return total


_MANAGED_SIZE_CACHE_TTL_SECONDS = 30.0
_MANAGED_SIZE_CACHE: dict[str, tuple[float, int, int]] = {}


def _cached_directory_size_bytes(path: Path) -> int:
    key = str(path)
    try:
        st = path.stat()
        mtime_ns = st.st_mtime_ns
    except OSError:
        _MANAGED_SIZE_CACHE.pop(key, None)
        return 0
    now = time.monotonic()
    cached = _MANAGED_SIZE_CACHE.get(key)
    if cached is not None and cached[1] == mtime_ns and (now - cached[0]) < _MANAGED_SIZE_CACHE_TTL_SECONDS:
        return cached[2]
    size = _directory_size_bytes(path)
    _MANAGED_SIZE_CACHE[key] = (now, mtime_ns, size)
    return size


def managed_antigravity_info(state_dir: Path) -> dict[str, Any] | None:
    exe_path = resolve_managed_antigravity(state_dir)
    if not exe_path:
        return None
    return {
        "path": exe_path,
        "size_bytes": _cached_directory_size_bytes(_managed_root(state_dir)),
    }


async def uninstall_managed_antigravity(state_dir: Path) -> bool:
    root = _managed_root(state_dir)
    _MANAGED_SIZE_CACHE.pop(str(root), None)
    if not root.exists():
        return False
    lock_file = Path(state_dir) / "official-agents" / "managed" / ".antigravity.lock"
    lock_file.parent.mkdir(parents=True, exist_ok=True)
    with file_mutation_locks([lock_file]):
        if not root.exists():
            return False
        await run_blocking_io(shutil.rmtree, root, ignore_errors=True)
    _MANAGED_SIZE_CACHE.pop(str(root), None)
    return not root.exists()


def _is_musl_linux() -> bool:
    if platform.system() != "Linux":
        return False
    libc, _ = platform.libc_ver()
    if libc.lower() == "musl":
        return True
    return any(Path("/lib").glob("ld-musl-*.so*"))


def _normalize_system_arch(system: str | None = None, machine: str | None = None) -> tuple[str | None, str | None]:
    sys_name = system if system is not None else platform.system()
    arch_name = machine if machine is not None else platform.machine()
    normalized_sys = {
        "Darwin": "darwin",
        "darwin": "darwin",
        "Linux": "linux",
        "linux": "linux",
        "Windows": "win32",
        "win32": "win32",
        "windows": "win32",
    }.get(sys_name)
    normalized_arch = {
        "arm64": "arm64",
        "aarch64": "arm64",
        "x86_64": "x64",
        "amd64": "x64",
        "AMD64": "x64",
        "x64": "x64",
    }.get(arch_name)
    return normalized_sys, normalized_arch


def antigravity_cli_target(
    system: str | None = None,
    machine: str | None = None,
    *,
    musl: bool | None = None,
) -> str | None:
    normalized_sys, normalized_arch = _normalize_system_arch(system, machine)
    if normalized_sys not in {"darwin", "linux", "win32"} or normalized_arch not in {"x64", "arm64"}:
        return None
    use_musl = _is_musl_linux() if musl is None else musl
    os_name = "windows" if normalized_sys == "win32" else normalized_sys
    cpu_name = "amd64" if normalized_arch == "x64" else "arm64"
    suffix = "_musl" if normalized_sys == "linux" and use_musl else ""
    return f"{os_name}_{cpu_name}{suffix}"


def parse_antigravity_cli_release(
    payload: Any,
    system: str | None = None,
    machine: str | None = None,
    *,
    musl: bool | None = None,
) -> dict[str, str] | None:
    if not isinstance(payload, dict):
        return None
    version = payload.get("version")
    url = payload.get("url")
    sha512 = payload.get("sha512")
    if (
        not isinstance(version, str)
        or not isinstance(url, str)
        or not isinstance(sha512, str)
        or not _VERSION_RE.fullmatch(version)
        or not _SHA512_RE.fullmatch(sha512)
    ):
        return None
    normalized_sys, normalized_arch = _normalize_system_arch(system, machine)
    use_musl = _is_musl_linux() if musl is None else musl
    if antigravity_cli_target(normalized_sys, normalized_arch, musl=use_musl) is None:
        return None
    assert normalized_sys is not None and normalized_arch is not None
    os_label = "mac" if normalized_sys == "darwin" else "windows" if normalized_sys == "win32" else "linux"
    cpu_label = "x64" if normalized_arch == "x64" else "arm64"
    suffix = "_musl" if normalized_sys == "linux" and use_musl else ""
    extension = "exe" if normalized_sys == "win32" else "tar.gz"
    folder_os = "windows" if normalized_sys == "win32" else normalized_sys
    folder_cpu = "arm" if normalized_arch == "arm64" else "x64"
    folder = f"{folder_os}-{folder_cpu}{'-musl' if suffix else ''}"
    prefix = f"https://storage.googleapis.com/antigravity-public/antigravity-cli/{version}-"
    if not url.startswith(prefix):
        return None
    rest = url[len(prefix):]
    if not _REST_PATH_RE.match(rest):
        return None
    expected_tail = f"{folder}/cli_{os_label}_{cpu_label}{suffix}.{extension}"
    if _REST_PATH_RE.sub("", rest, count=1) != expected_tail:
        return None
    parsed = urlsplit(url)
    if parsed.scheme != "https" or parsed.username or parsed.password or any(c.isspace() for c in url):
        return None
    return {
        "version": version,
        "url": url,
        "sha512": sha512.lower(),
        "executable_name": "agy.exe" if normalized_sys == "win32" else "antigravity",
        "format": "executable" if normalized_sys == "win32" else "tar.gz",
    }


def _safe_executable(path: Path, root: Path) -> bool:
    try:
        resolved = path.resolve(strict=True)
        resolved_root = root.resolve(strict=True)
    except OSError:
        return False
    return resolved.is_relative_to(resolved_root) and resolved.is_file() and os.access(resolved, os.X_OK)


def resolve_managed_antigravity(state_dir: Path) -> str | None:
    root = _managed_root(state_dir)
    active_path = root / "active.json"
    if not active_path.is_file():
        return None
    try:
        active = json.loads(active_path.read_text(encoding="utf-8"))
        release_id = active.get("releaseId")
        if not isinstance(release_id, str) or not _RELEASE_ID_RE.fullmatch(release_id):
            return None
        release_dir = root / "releases" / release_id
        record_path = release_dir / ".install-complete.json"
        record = json.loads(record_path.read_text(encoding="utf-8"))
        if record.get("releaseId") != release_id:
            return None
        exe_info = record.get("executable") or {}
        exe_name = exe_info.get("name")
        if not isinstance(exe_name, str) or not exe_name or "/" in exe_name or "\\" in exe_name or ".." in exe_name:
            return None
        candidate = release_dir / exe_name
        if not _safe_executable(candidate, release_dir):
            return None
        return str(candidate)
    except (OSError, ValueError, TypeError, AttributeError):
        return None


def _locate_extracted_executable(extracted_dir: Path, preferred_name: str) -> Path | None:
    candidates_names = [preferred_name, "antigravity", "agy"]
    direct = [extracted_dir / name for name in candidates_names]
    for path in direct:
        if path.is_file() and not path.is_symlink():
            return path
    matches: list[Path] = []
    for name in candidates_names:
        for path in extracted_dir.rglob(name):
            if path.is_file() and not path.is_symlink():
                matches.append(path)
        if matches:
            matches.sort(key=lambda item: (len(item.parts), str(item)))
            return matches[0]
    return None


async def _emit_progress(
    on_progress: Callable[[str], Awaitable[None] | None] | None,
    message: str,
) -> None:
    if on_progress is None:
        return
    result = on_progress(message)
    if asyncio.iscoroutine(result):
        await result


async def install_managed_antigravity(
    state_dir: Path,
    *,
    on_progress: Callable[[str], Awaitable[None] | None] | None = None,
    http_factory: Callable[..., Any] | None = None,
    system: str | None = None,
    machine: str | None = None,
    musl: bool | None = None,
) -> dict[str, str]:
    from backend.services.official_agent_registry import extract_archive
    from backend.services.official_agents_service import OfficialAgentError

    target = antigravity_cli_target(system, machine, musl=musl)
    if target is None:
        raise OfficialAgentError("当前操作系统或 CPU 架构暂不支持托管 Antigravity CLI 安装。", 409)

    factory = http_factory or application_http_client
    root = _managed_root(state_dir)
    manifest_url = f"{ANTIGRAVITY_CLI_MANIFEST_BASE}/{target}.json"
    await _emit_progress(on_progress, "正在查询 Antigravity 官方版本信息…")
    try:
        async with asyncio.timeout(30):
            async with factory(
                manifest_url,
                timeout=30,
                follow_redirects=True,
                headers={"User-Agent": "MiniCode/0.1"},
            ) as client:
                response = await client.get(manifest_url)
                response.raise_for_status()
                if len(response.content) > MAX_MANIFEST_BYTES:
                    raise OfficialAgentError("Antigravity 官方版本清单过大。", 502)
                payload = json.loads(response.content)
    except OfficialAgentError:
        raise
    except Exception as exc:
        raise OfficialAgentError("无法获取 Antigravity 官方版本信息，请检查网络或代理设置后重试。", 502) from exc

    release = parse_antigravity_cli_release(payload, system, machine, musl=musl)
    if release is None:
        raise OfficialAgentError("Antigravity 官方版本清单校验失败。", 502)

    release_id = release["sha512"][:64]
    releases_dir = root / "releases"
    release_dir = releases_dir / release_id
    exe_name = release["executable_name"]
    existing_record = release_dir / ".install-complete.json"
    existing_exe = release_dir / exe_name
    if existing_record.is_file() and _safe_executable(existing_exe, release_dir):
        active_file = root / "active.json"
        root.mkdir(parents=True, exist_ok=True)
        with file_mutation_locks([active_file]):
            atomic_write_text(active_file, json.dumps({"releaseId": release_id}, ensure_ascii=False) + "\n")
        return {"version": release["version"], "path": str(existing_exe)}

    root.mkdir(parents=True, exist_ok=True)
    releases_dir.mkdir(parents=True, exist_ok=True)
    staging = root / f"staging-{uuid.uuid4().hex}"
    staging.mkdir(parents=True)
    archive_path = staging / ("download.exe" if release["format"] == "executable" else "download.tar.gz")

    try:
        digest = hashlib.sha512()
        downloaded = 0
        last_reported = 0.0
        await _emit_progress(on_progress, f"正在下载 Antigravity {release['version']}…")
        async with factory(
            release["url"],
            timeout=300,
            follow_redirects=True,
            headers={"User-Agent": "MiniCode/0.1"},
        ) as client:
            async with client.stream("GET", release["url"]) as response:
                response.raise_for_status()
                final_url = str(response.url)
                parsed = urlsplit(final_url)
                if parsed.scheme != "https" or parsed.username or parsed.password:
                    raise OfficialAgentError("Antigravity 下载重定向地址无效。", 502)
                content_length = response.headers.get("content-length")
                total_bytes = int(content_length) if content_length and content_length.isdigit() else 0
                if total_bytes > MAX_DOWNLOAD_BYTES:
                    raise OfficialAgentError("Antigravity 安装包体积超出安全上限。", 502)
                with archive_path.open("wb") as output:
                    async for chunk in response.aiter_bytes():
                        downloaded += len(chunk)
                        if downloaded > MAX_DOWNLOAD_BYTES:
                            raise OfficialAgentError("Antigravity 安装包下载超出大小限制。", 502)
                        output.write(chunk)
                        digest.update(chunk)
                        now = time.monotonic()
                        if now - last_reported >= 0.4:
                            last_reported = now
                            if total_bytes > 0:
                                pct = min(99, int(downloaded * 100 / total_bytes))
                                await _emit_progress(on_progress, f"正在下载 Antigravity {release['version']}（{pct}%）…")
                            else:
                                mb = downloaded / (1024 * 1024)
                                await _emit_progress(on_progress, f"正在下载 Antigravity {release['version']}（{mb:.1f} MB）…")

        if digest.hexdigest() != release["sha512"]:
            raise OfficialAgentError("Antigravity 安装包 SHA-512 校验失败，已中止安装。", 502)

        staged_release = staging / "release"
        staged_release.mkdir()
        if release["format"] == "executable":
            target_exe = staged_release / exe_name
            shutil.move(str(archive_path), str(target_exe))
            target_exe.chmod(0o755)
        else:
            await _emit_progress(on_progress, f"正在解压并校验 Antigravity {release['version']}…")
            extracted = staging / "extracted"
            extracted.mkdir()
            await run_blocking_io(extract_archive, archive_path, extracted)
            found_exe = _locate_extracted_executable(extracted, exe_name)
            if found_exe is None:
                raise OfficialAgentError("Antigravity 安装包中未找到可执行文件。", 502)
            target_exe = staged_release / exe_name
            shutil.move(str(found_exe), str(target_exe))
            target_exe.chmod(target_exe.stat().st_mode | stat.S_IXUSR | stat.S_IRUSR | stat.S_IXGRP | stat.S_IXOTH)

        record_payload = {
            "releaseId": release_id,
            "version": release["version"],
            "executable": {"name": exe_name, "bytes": target_exe.stat().st_size},
        }
        atomic_write_text(staged_release / ".install-complete.json", json.dumps(record_payload, ensure_ascii=False) + "\n")

        active_file = root / "active.json"
        with file_mutation_locks([active_file]):
            if release_dir.exists():
                await run_blocking_io(shutil.rmtree, release_dir, ignore_errors=True)
            shutil.move(str(staged_release), str(release_dir))
            atomic_write_text(active_file, json.dumps({"releaseId": release_id}, ensure_ascii=False) + "\n")

        final_exe = release_dir / exe_name
        if not _safe_executable(final_exe, release_dir):
            raise OfficialAgentError("Antigravity 运行时安装完成但可执行文件不可用。", 502)
        return {"version": release["version"], "path": str(final_exe)}
    except OfficialAgentError:
        raise
    except Exception as exc:
        raise OfficialAgentError("Antigravity 运行时安装失败，请检查网络或代理设置后重试。", 502) from exc
    finally:
        with contextlib.suppress(OSError):
            await run_blocking_io(shutil.rmtree, staging, ignore_errors=True)
