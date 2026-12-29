"""Sandbox runner — executes commands under OS-level isolation."""
from __future__ import annotations

import asyncio
import codecs
from contextlib import suppress
from fnmatch import fnmatchcase
import inspect
import locale
import logging
import os
import posixpath
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import time
from uuid import uuid4
from dataclasses import dataclass, field, replace
from enum import Enum
from pathlib import Path, PurePosixPath
from typing import TYPE_CHECKING, Any, Awaitable, BinaryIO, Callable

if TYPE_CHECKING:
    from backend.sandbox.windows_native import WindowsNativeRuntime

from backend.config import DATA_ROOT
from backend.runtime_env import powershell_script, shell_subprocess_env
from backend.sandbox.mount_targets import BubblewrapMountTargets
from backend.sandbox.policy import (
    DEFAULT_PROTECTED_METADATA_NAMES,
    FileSystemAccessMode,
    ResolvedSandboxPolicy,
    SandboxEnforcement,
    SandboxPolicy,
)
from backend.sandbox.seatbelt_defaults import (
    MACOS_MACH_LOOKUP_DEFAULTS,
    MACOS_READ_ONLY_PLATFORM_DEFAULTS,
    MACOS_SEATBELT_IOKIT_ROOT_DOMAIN_POLICY,
    MACOS_SEATBELT_LIBOMP_SHM_POLICY,
    MACOS_SEATBELT_NETWORK_POLICY,
    MACOS_SEATBELT_PREFERENCES_POLICY,
    MACOS_SEATBELT_PTY_POLICY,
    MACOS_SEATBELT_SYSCTL_READ_ALLOWLIST,
    MACOS_SEATBELT_SYSCTL_WRITE_ALLOWLIST,
    MACOS_SEATBELT_TLS_TRUST_POLICY,
)
from backend.sandbox.result import SandboxResult
from backend.subprocesses import (
    SubprocessOutputLimitError,
    communicate_bounded,
    record_unproven_cleanup,
    spawn_exec,
    spawn_shell,
    terminate_process_tree,
)
from backend.tools.base import (
    MAX_TOOL_RESULT_BYTES,
    MAX_TOOL_RESULT_LINES,
    truncate_text_tail,
)

logger = logging.getLogger(__name__)

# Hardcode the system Seatbelt binary path (matching Codex `MACOS_PATH_TO_SEATBELT_EXECUTABLE`)
# so PATH hijacking cannot substitute a fake `sandbox-exec`.
MACOS_SEATBELT_EXECUTABLE = "/usr/bin/sandbox-exec"


def _macos_seatbelt_available() -> bool:
    return os.path.isfile(MACOS_SEATBELT_EXECUTABLE) and os.access(MACOS_SEATBELT_EXECUTABLE, os.X_OK)

# Compatibility alias for callers that imported the former runner-local cap.
# The actual contract is Pi's shared 2000-line/50-KiB tool-output boundary.
MAX_OUTPUT_LENGTH = MAX_TOOL_RESULT_BYTES
_CAPTURED_OUTPUT_BYTES = MAX_TOOL_RESULT_BYTES * 2
_LEGACY_MARKER_BUDGET = 160
_LEGACY_CAPTURED_BYTES = MAX_TOOL_RESULT_BYTES - _LEGACY_MARKER_BUDGET
_LEGACY_CAPTURED_HEAD_BYTES = _LEGACY_CAPTURED_BYTES // 2
_LEGACY_CAPTURED_TAIL_BYTES = _LEGACY_CAPTURED_BYTES - _LEGACY_CAPTURED_HEAD_BYTES
_CONTAINER_RUNTIME_CACHE_TTL_SECONDS = 10.0
_IO_DRAIN_TIMEOUT_SECONDS = 2.0
_container_runtime_cache: tuple[float, str, str, str, str] | None = None
_bubblewrap_probe_cache: tuple[float, bool, str] | None = None


async def _close_windows_job(job: Any) -> bool:
    import psutil

    try:
        # The Job's active count drops before exited members leave the process
        # table. Keep their identities so exit is proven like other tree kills,
        # including on a retry after the Job handle was already closed.
        members = getattr(job, "minicode_members", None)
        if not job.closed:
            import win32job

            members = []
            for pid in win32job.QueryInformationJobObject(job.job, win32job.JobObjectBasicProcessIdList):
                with suppress(psutil.Error):
                    members.append(psutil.Process(pid))
            job.minicode_members = members
        await job.aclose()
        _, alive = await asyncio.to_thread(psutil.wait_procs, members, 3.0)
    except Exception:
        logger.warning("Command Windows job (pid %s) could not be proven empty", job.pid, exc_info=True)
        return False
    if alive:
        logger.warning("Command Windows job members still present: %s", [process.pid for process in alive])
    return not alive


def _append_bounded_output(sink: bytearray, chunk: bytes) -> None:
    """Compatibility helper for callers of the former runner API."""

    sink.extend(chunk)
    if len(sink) <= _CAPTURED_OUTPUT_BYTES:
        return
    retained = bytes(sink)
    sink[:] = retained[:_LEGACY_CAPTURED_HEAD_BYTES] + retained[-_LEGACY_CAPTURED_TAIL_BYTES:]


def _decode_bounded_output(sink: bytearray, total_bytes: int) -> str:
    if total_bytes <= MAX_TOOL_RESULT_BYTES:
        return _decode_command_bytes(bytes(sink))
    retained = bytes(sink)
    return (
        f"{_decode_command_bytes(retained[:_LEGACY_CAPTURED_HEAD_BYTES])}\n\n"
        f"[... {total_bytes - len(retained)} bytes truncated; showing beginning and end ...]\n\n"
        f"{_decode_command_bytes(retained[-_LEGACY_CAPTURED_TAIL_BYTES:])}"
    )


@dataclass(frozen=True, slots=True)
class SandboxCapability:
    """Effective isolation available for one sandbox policy on this host."""

    available: bool
    backend: str
    filesystem_isolated: bool
    network_isolated: bool
    deny_read_isolated: bool = False
    protected_paths_isolated: bool = False
    reason: str = ""
    # Carry this inspection into the same launch; every new launch probes anew.
    windows_runtime: WindowsNativeRuntime | None = field(default=None, repr=False, compare=False)


class SandboxUnavailableError(RuntimeError):
    """Raised before process creation when the requested policy is unenforceable."""


@dataclass(frozen=True, slots=True)
class _SyntheticMountTarget:
    """Legacy container mount target created for namespace construction.

    Container bootstrap removes its exact empty host inode after readiness.
    Bubblewrap uses BubblewrapMountTargets and holds targets through child exit.
    """

    path: Path
    is_directory: bool
    device: int
    inode: int

    def remove_if_owned(self) -> None:
        try:
            stat = self.path.stat(follow_symlinks=False)
        except OSError:
            return
        if stat.st_dev != self.device or stat.st_ino != self.inode:
            return
        try:
            if self.is_directory:
                self.path.rmdir()
            elif stat.st_size == 0:
                self.path.unlink()
        except OSError:
            return


def _preferred_oem_encoding() -> str:
    """Best-effort name of the encoding native console tools emit on this host.

    On Windows this is the OEM/ANSI codepage (e.g. cp936 on zh-CN), which is what
    git/cmd/dir write when they have not been told to use UTF-8. Elsewhere it is
    the locale preferred encoding. Used as a fallback when bytes are not valid
    UTF-8 so non-ASCII output is not replaced with U+FFFD garbage.
    """
    if sys.platform == "win32":
        try:
            import ctypes  # noqa: PLC0415

            cp = ctypes.windll.kernel32.GetOEMCP()
            if cp:
                return f"cp{cp}"
        except Exception:
            pass
    try:
        return locale.getpreferredencoding(False) or "utf-8"
    except Exception:
        return "utf-8"


def _decode_command_bytes(data: bytes) -> str:
    """Decode finished command output, tolerating non-UTF-8 native tool output.

    Tries strict UTF-8 first (the common case once children are nudged toward
    UTF-8), then the host OEM/locale encoding for legacy native tools, and only
    then falls back to lossy UTF-8 so we never raise.
    """
    if not data:
        return ""
    try:
        return data.decode("utf-8")
    except UnicodeDecodeError:
        fallback = _preferred_oem_encoding()
        if fallback.lower() not in ("utf-8", "utf8"):
            try:
                return data.decode(fallback)
            except (UnicodeDecodeError, LookupError):
                pass
        return data.decode("utf-8", errors="replace")


class _OutputCapture:
    """Bounded streaming capture ported from Pi's OutputAccumulator design."""

    def __init__(self, *, preserve_full_output: bool, prefix: str) -> None:
        self._preserve_full_output = preserve_full_output
        self._prefix = prefix
        self._tail = bytearray()
        self._raw_chunks: list[bytes] = []
        self._file: BinaryIO | None = None
        self._path: Path | None = None
        self.total_bytes = 0
        self._completed_lines = 0
        self._has_open_line = False

    @property
    def total_lines(self) -> int:
        return self._completed_lines + (1 if self._has_open_line else 0)

    @property
    def path(self) -> str:
        return str(self._path) if self._path is not None else ""

    def append(self, data: bytes) -> None:
        if not data:
            return
        self.total_bytes += len(data)
        self._completed_lines += data.count(b"\n")
        self._has_open_line = not data.endswith(b"\n")
        self._tail.extend(data)
        del self._tail[:-_CAPTURED_OUTPUT_BYTES]

        try:
            if self._file is not None:
                self._file.write(data)
            elif self._preserve_full_output:
                self._raw_chunks.append(data)
                if self.total_bytes > MAX_TOOL_RESULT_BYTES or self.total_lines > MAX_TOOL_RESULT_LINES:
                    self._ensure_file()
        except OSError:
            self.close()
            raise

    def finish(self) -> None:
        if self._file is not None:
            try:
                self._file.flush()
                os.fsync(self._file.fileno())
                self._file.close()
            except OSError:
                self.close()
                raise
            self._file = None

    def close(self) -> None:
        """Discard an unfinished file; it cannot represent the complete stream."""
        if self._file is not None:
            with suppress(OSError):
                self._file.close()
            self._file = None
            cleanup_captured_output(self.path)
            self._path = None
        self._raw_chunks.clear()

    def snapshot(self) -> str:
        raw_tail = bytes(self._tail)
        if self.total_bytes > len(raw_tail):
            newline = raw_tail.find(b"\n")
            if newline >= 0:
                raw_tail = raw_tail[newline + 1 :]
        return truncate_text_tail(_decode_command_bytes(raw_tail)).content

    def _ensure_file(self) -> None:
        if self._path is not None:
            return
        output_dir = DATA_ROOT / "tool-results"
        output_dir.mkdir(parents=True, exist_ok=True)
        handle = tempfile.NamedTemporaryFile(
            mode="w+b",
            prefix=f"{self._prefix}-",
            suffix=".log",
            dir=output_dir,
            delete=False,
        )
        self._path = Path(handle.name)
        self._file = handle
        for chunk in self._raw_chunks:
            handle.write(chunk)
        self._raw_chunks.clear()


def read_captured_output(path: str, fallback: str = "") -> str:
    """Read a preserved command stream using the runner's host decoding rules."""

    if not path:
        return fallback
    try:
        return _decode_command_bytes(Path(path).read_bytes())
    except OSError:
        return fallback


def cleanup_captured_output(*paths: str) -> None:
    """Remove runner-owned temporary stream files after durable persistence."""

    for raw_path in paths:
        if not raw_path:
            continue
        with suppress(OSError):
            Path(raw_path).unlink()


def _container_runtime() -> tuple[str, str, str]:
    """Resolve a ready local container runtime and prebuilt sandbox image.

    Image pulls are deliberately disabled by the generated command, so this
    preflight cannot turn a no-network tool call into an implicit daemon-side
    download. The short cache avoids a CLI round-trip for every agent command.
    """
    global _container_runtime_cache
    requested = str(os.environ.get("MINICODE_SANDBOX_RUNTIME", "") or "").strip().lower()
    image = str(
        os.environ.get("MINICODE_SANDBOX_IMAGE", "minicode-agent-sandbox:latest")
        or ""
    ).strip()
    cache_key = f"{requested}\0{image}"
    now = time.monotonic()
    cached = _container_runtime_cache
    if cached is not None and cached[1] == cache_key and now - cached[0] < _CONTAINER_RUNTIME_CACHE_TTL_SECONDS:
        return cached[2], cached[3], cached[4]

    candidates = (requested,) if requested else ("docker", "podman")
    reasons: list[str] = []
    if not image:
        result = ("", "", "MINICODE_SANDBOX_IMAGE is empty")
        _container_runtime_cache = (now, cache_key, *result)
        return result
    for engine in candidates:
        if engine not in {"docker", "podman"}:
            reasons.append(f"Unsupported container runtime: {engine}")
            continue
        executable = shutil.which(engine)
        if not executable:
            reasons.append(f"{engine} is not installed")
            continue
        inspect_kwargs: dict[str, Any] = {
            "stdout": subprocess.DEVNULL,
            "stderr": subprocess.DEVNULL,
            "timeout": 4.0,
            "check": False,
        }
        no_window = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        if os.name == "nt" and no_window:
            inspect_kwargs["creationflags"] = no_window
        try:
            inspected = subprocess.run(
                [executable, "image", "inspect", image],
                **inspect_kwargs,
            )
        except (OSError, subprocess.TimeoutExpired) as exc:
            reasons.append(f"{engine} is unavailable: {exc}")
            continue
        if inspected.returncode != 0:
            reasons.append(
                f"{engine} image {image!r} is unavailable; build backend/sandbox/Dockerfile first"
            )
            continue
        result = (engine, image, "")
        _container_runtime_cache = (now, cache_key, *result)
        return result

    result = ("", image, "; ".join(reasons) or "No supported container runtime is available")
    _container_runtime_cache = (now, cache_key, *result)
    return result


def _bubblewrap_capability() -> tuple[bool, str]:
    """Probe the user-namespace operation that the generated wrapper needs."""

    global _bubblewrap_probe_cache
    if sys.platform != "linux":
        return False, "Bubblewrap is only available on Linux"
    now = time.monotonic()
    cached = _bubblewrap_probe_cache
    if cached is not None and now - cached[0] < 30.0:
        return cached[1], cached[2]
    executable = shutil.which("bwrap")
    if not executable:
        result = (False, "Bubblewrap (bwrap) is not installed")
        _bubblewrap_probe_cache = (now, *result)
        return result
    try:
        probe = subprocess.run(
            [
                executable,
                "--unshare-user",
                "--unshare-net",
                "--ro-bind",
                "/",
                "/",
                "--proc",
                "/proc",
                "--dev",
                "/dev",
                "--perms",
                "000",
                "--tmpfs",
                "/tmp",
                "--remount-ro",
                "/tmp",
                "--",
                "true",
            ],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
            timeout=3.0,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        result = (False, f"Bubblewrap probe failed: {exc}")
    else:
        detail = _decode_command_bytes(probe.stderr).strip()
        result = (
            probe.returncode == 0,
            "" if probe.returncode == 0 else f"Bubblewrap user namespace is unavailable: {detail or probe.returncode}",
        )
    _bubblewrap_probe_cache = (now, *result)
    return result


def cleanup_owned_container(engine: str, container_ref: str, cidfile: str = "") -> bool:
    """Remove one exactly owned container, retaining its CID file on failure."""
    try:
        removed = subprocess.run(
            [engine, "rm", "--force", container_ref],
            capture_output=True, timeout=5.0,
            creationflags=subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0,
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        logger.warning("Container cleanup failed for %s: %s", container_ref, exc)
        return False
    error = removed.stderr.decode("utf-8", errors="replace").lower()
    absent = "no such container" in error or "no container with name or id" in error
    if removed.returncode != 0 and not absent:
        logger.warning("Container cleanup failed for %s: %s", container_ref, error.strip())
        return False
    if cidfile:
        try:
            Path(cidfile).unlink(missing_ok=True)
        except OSError as exc:
            logger.warning("Container CID cleanup failed for %s: %s", container_ref, exc)
            return False
    return True


class SandboxRunner:
    """Execute shell commands within a SandboxPolicy.

    Isolation strategy by platform:
      - Linux: Bubblewrap filesystem namespace plus optional network namespace
      - macOS: sandbox-exec with a generated Seatbelt profile
      - Windows: MiniCode-owned container isolation; unsupported policies fail
        before process creation. Same-user low integrity is not a workspace
        sandbox: every previously Low-labelled workspace remains writable.

    Full-access policies still use process groups for reliable tree cleanup,
    but process grouping is never reported as a security boundary.
    """

    def __init__(self, policy: SandboxPolicy, *, env_filter: Callable[[dict[str, str]], dict[str, str]] | None = None) -> None:
        self._policy = policy
        self._env_filter = env_filter
        self._container_engine = ""
        self._container_cidfile: Path | None = None
        self._container_name = ""
        self.process: asyncio.subprocess.Process | None = None
        self._synthetic_mount_targets: list[_SyntheticMountTarget] = []
        self._bubblewrap_mount_targets: BubblewrapMountTargets | None = None
        self._synthetic_mount_overrides: dict[str, Path] = {}
        self._sandbox_ready_file: Path | None = None
        self._bubblewrap_seccomp_active: bool = False
        self._windows_private_desktop: Any | None = None
        self._windows_native_temp_dir: Path | None = None
        self._windows_native_cwd: Path | None = None
        self._windows_launcher_env: dict[str, str] = {}
        self._windows_cleanup_pending = False
        # Windows Job owning this run()'s process and every descendant. It
        # stays referenced until its descendants are proven gone.
        self._process_job: Any | None = None
        self._process_job_close: asyncio.Future[bool] | None = None

    def capability(self, *, cwd: str | Path | None = None) -> SandboxCapability:
        """Report the isolation that will actually be enforced.

        A process sandbox must enforce both the declared filesystem boundary
        and, when requested, network isolation. Process groups and command
        string validation are not filesystem sandboxes.
        """
        self._bubblewrap_seccomp_active = False
        resolved = self._policy.resolve(cwd=cwd)
        selection = self._policy.windows_sandbox_selection
        if selection == "mxc":
            return SandboxCapability(False, "windows-mxc", False, False,
                reason="Windows MXC sandbox is unavailable in this execution environment")
        if resolved.enforce_managed_network:
            if sys.platform == "linux":
                from backend.sandbox.linux_native import discover_runtime

                runtime, reason = discover_runtime(self._policy.linux_sandbox_executable)
                if runtime is None:
                    return SandboxCapability(False, "linux-managed-proxy", False, False, reason=reason)
                available, reason = _bubblewrap_capability()
                reason = reason or _sandbox_policy_preflight_error(resolved)
                if not available or reason:
                    return SandboxCapability(False, "linux-managed-proxy", False, False, reason=reason)
                return SandboxCapability(True, "linux-managed-proxy",
                    not resolved.full_disk_write, True,
                    deny_read_isolated=True, protected_paths_isolated=_protected_paths_fully_isolated(resolved),
                    reason=reason)
            if sys.platform == "darwin":
                if not _macos_seatbelt_available() or not _seatbelt_policy_supported(resolved):
                    return SandboxCapability(False, "seatbelt", False, False,
                        reason="macOS Seatbelt sandbox is unavailable for this managed network profile")
                return SandboxCapability(True, "seatbelt",
                    not resolved.full_disk_write, True,
                    deny_read_isolated=True, protected_paths_isolated=_protected_paths_fully_isolated(resolved))
            if sys.platform != "win32":
                return SandboxCapability(False, "unavailable", False, False,
                    reason="Local managed network routing is implemented only for the elevated Windows sandbox")
            if selection != "elevated":
                return SandboxCapability(False, "windows-elevated-wfp", False, False,
                    reason="Managed network routing requires the elevated Windows sandbox")
        if not resolved.enforce_managed_network and resolved.enforcement is SandboxEnforcement.DISABLED:
            return SandboxCapability(
                available=True,
                backend="full-access",
                filesystem_isolated=False,
                network_isolated=False,
            )
        if not resolved.enforce_managed_network and resolved.enforcement is SandboxEnforcement.EXTERNAL:
            # Codex treats ExternalSandbox as an already-established boundary:
            # MiniCode must not layer or second-guess a platform sandbox here.
            return SandboxCapability(
                available=True,
                backend="external-sandbox",
                filesystem_isolated=False,
                network_isolated=False,
                deny_read_isolated=False,
                protected_paths_isolated=False,
            )
        if sys.platform == "linux" and self._policy.use_legacy_landlock:
            from backend.sandbox.linux_native import discover_runtime, supports_legacy_landlock

            runtime, reason = discover_runtime(self._policy.linux_sandbox_executable)
            if runtime is None:
                return SandboxCapability(False, "linux-landlock", False, False, reason=reason)
            supported, support_reason = supports_legacy_landlock(resolved)
            if not supported:
                return SandboxCapability(False, "linux-landlock", False, False, reason=support_reason)
            return SandboxCapability(
                True,
                "linux-landlock",
                not resolved.full_disk_write,
                not resolved.allow_network,
                deny_read_isolated=False,
                protected_paths_isolated=_protected_paths_fully_isolated(resolved),
            )
        if sys.platform == "win32" and selection is not None:
            if selection == "disabled":
                return SandboxCapability(False, "none", False, False,
                    reason="No Windows platform sandbox was selected for this managed request")
            if selection not in {"restricted-token", "elevated"}:
                return SandboxCapability(False, "unknown", False, False,
                    reason=f"Unsupported Windows sandbox selection: {selection}")
            if selection == "restricted-token" and not resolved.full_disk_read:
                return SandboxCapability(False, "windows-restricted-token", False, False,
                    reason="windows unelevated restricted-token sandbox cannot enforce filesystem read restrictions directly")
            from backend.sandbox.windows_native import (
                discover_restricted_runtime,
                discover_runtime,
                has_reopened_writable_descendant,
                permission_profile_supports_windows_restricted_token_sandbox,
            )

            if selection == "restricted-token":
                if not permission_profile_supports_windows_restricted_token_sandbox(resolved):
                    return SandboxCapability(False, "windows-restricted-token", False, False,
                        reason="windows sandbox backend cannot enforce full_disk_write or non-managed permission profile; refusing to run unsandboxed")
                if has_reopened_writable_descendant(resolved.writable_roots):
                    return SandboxCapability(False, "windows-restricted-token", False, False,
                        reason="windows unelevated restricted-token sandbox cannot reopen writable descendants under read-only carveouts directly; refusing to run unsandboxed")
            runtime, reason = (discover_restricted_runtime() if selection == "restricted-token" else discover_runtime())
            if runtime is None:
                return SandboxCapability(False, f"windows-{selection}", False, False, reason=reason)
            if selection == "restricted-token":
                return SandboxCapability(True, "windows-restricted-token", True,
                    not resolved.allow_network, deny_read_isolated=False,
                    protected_paths_isolated=_protected_paths_fully_isolated(resolved), windows_runtime=runtime)
            if (
                _sandbox_policy_preflight_error(resolved)
                or _has_filesystem_root_write(resolved)
                or has_reopened_writable_descendant(resolved.writable_roots)
            ):
                return SandboxCapability(False, "windows-elevated-wfp", False, False,
                    reason=_sandbox_policy_preflight_error(resolved) or "elevated Windows sandbox cannot enforce this filesystem profile")
            return SandboxCapability(True, "windows-elevated-wfp", True,
                resolved.enforce_managed_network or not resolved.allow_network, deny_read_isolated=True,
                protected_paths_isolated=_protected_paths_fully_isolated(resolved), windows_runtime=runtime)
        if (
            sys.platform == "darwin"
            and _macos_seatbelt_available()
            and _seatbelt_policy_supported(resolved)
        ):
            return SandboxCapability(
                available=True,
                backend="seatbelt",
                filesystem_isolated=True,
                network_isolated=not resolved.allow_network,
                deny_read_isolated=True,
                protected_paths_isolated=_protected_paths_fully_isolated(resolved),
            )
        bwrap_available, bwrap_reason = _bubblewrap_capability()
        policy_preflight_error = _sandbox_policy_preflight_error(resolved)
        if (
            sys.platform == "linux"
            and (self._policy.use_native_seccomp or self._policy.linux_sandbox_executable is not None)
            and bwrap_available
            and not policy_preflight_error
        ):
            from backend.sandbox.linux_native import discover_runtime

            native_linux_runtime, _native_reason = discover_runtime(self._policy.linux_sandbox_executable)
            if native_linux_runtime is not None:
                return SandboxCapability(
                    available=True,
                    backend="linux-native-bwrap",
                    filesystem_isolated=not resolved.full_disk_write,
                    network_isolated=not resolved.allow_network,
                    deny_read_isolated=True,
                    protected_paths_isolated=_protected_paths_fully_isolated(resolved),
                )
        if bwrap_available and not policy_preflight_error:
            return SandboxCapability(
                available=True,
                backend="bubblewrap",
                filesystem_isolated=True,
                network_isolated=not resolved.allow_network,
                deny_read_isolated=True,
                protected_paths_isolated=_protected_paths_fully_isolated(resolved),
            )
        windows_native_reason = ""
        if (
            sys.platform == "win32"
            and not policy_preflight_error
            and not _has_filesystem_root_write(resolved)
        ):
            from backend.sandbox.windows_native import (
                discover_runtime,
                has_reopened_writable_descendant,
            )

            if has_reopened_writable_descendant(resolved.writable_roots):
                windows_native_reason = (
                    "windows elevated sandbox cannot reopen writable descendants under read-only carveouts directly; refusing to run unsandboxed"
                )
            else:
                native_runtime, windows_native_reason = discover_runtime()
                if native_runtime is not None:
                    return SandboxCapability(
                        available=True,
                        backend="windows-elevated-wfp",
                        filesystem_isolated=True,
                        network_isolated=not resolved.allow_network,
                        deny_read_isolated=True,
                        protected_paths_isolated=_protected_paths_fully_isolated(resolved),
                        windows_runtime=native_runtime,
                    )
        container_engine, container_image, container_reason = _container_runtime()
        container_can_represent = not _has_filesystem_root_write(resolved) and (
            not resolved.root_read_baseline or sys.platform == "win32"
        )
        if (
            container_engine
            and container_image
            and container_can_represent
            and not policy_preflight_error
        ):
            return SandboxCapability(
                available=True,
                backend=container_engine,
                filesystem_isolated=True,
                network_isolated=not resolved.allow_network,
                deny_read_isolated=True,
                protected_paths_isolated=_protected_paths_fully_isolated(resolved),
            )
        low_integrity_reason = ""
        if sys.platform == "win32" and not policy_preflight_error:
            low_integrity_reason = _low_integrity_unavailable_reason(resolved)
        if sys.platform == "win32":
            reason = "; ".join(
                part
                for part in (
                    policy_preflight_error,
                    windows_native_reason,
                    container_reason,
                    low_integrity_reason,
                )
                if part
            ) or "No enforceable Windows sandbox backend is available"
        elif sys.platform == "linux":
            reason = policy_preflight_error or bwrap_reason or "Bubblewrap is required to enforce the workspace filesystem boundary"
        else:
            reason = f"No supported OS sandbox backend is available for {sys.platform}"
        return SandboxCapability(
            available=False,
            backend="unavailable",
            filesystem_isolated=False,
            network_isolated=False,
            reason=reason,
        )

    def prepare_command(
        self,
        command: str,
        *,
        cwd: str | Path | None = None,
        host_command: str = "",
        argv: list[str] | None = None,
        tty: bool = False,
        on_capability: Callable[[SandboxCapability], None] | None = None,
    ) -> tuple[str | list[str], SandboxCapability]:
        """Return an enforceable command wrapper or fail before process creation."""
        self._cleanup_sandbox_setup_state()
        if self._windows_cleanup_pending:
            raise SandboxUnavailableError("Native Windows sandbox TEMP cleanup is still pending")
        capability = self.capability(cwd=cwd)
        if on_capability is not None:
            on_capability(capability)
        if not capability.available:
            raise SandboxUnavailableError(capability.reason)
        try:
            wrapped = self._wrap_command(
                command,
                capability,
                cwd=cwd,
                host_command=host_command,
                argv=argv,
                tty=tty,
            )
        except Exception:
            self._cleanup_sandbox_setup_state()
            raise
        return wrapped, capability

    async def spawn_interactive(
        self,
        argv: list[str],
        *,
        cwd: str | Path | None = None,
        container_argv: list[str] | None = None,
        stdin: Any = asyncio.subprocess.PIPE,
        stdout: Any = asyncio.subprocess.PIPE,
        stderr: Any = asyncio.subprocess.PIPE,
        creationflags: int | None = None,
        on_created: Callable[[asyncio.subprocess.Process], None] | None = None,
        on_exit: Callable[[], None] | None = None,
        on_capability: Callable[[SandboxCapability], None] | None = None,
    ) -> asyncio.subprocess.Process:
        """Start a long-lived stdio process behind the same sandbox boundary.

        Interactive services such as language servers need ownership of their
        stdin/stdout streams, so they cannot use ``run``.  This entry point
        deliberately shares command wrapping, environment construction and
        process-tree cleanup with normal sandboxed commands.
        """
        if not argv or not str(argv[0]).strip():
            raise ValueError("Sandbox process argv must not be empty")
        capability = self.capability(cwd=cwd)
        if on_capability is not None:
            on_capability(capability)
        if not capability.available:
            raise SandboxUnavailableError(capability.reason)

        effective_argv = (
            list(container_argv)
            if capability.backend in {"docker", "podman"} and container_argv
            else list(argv)
        )
        command = (
            "& " + " ".join("'" + value.replace("'", "''") + "'" for value in effective_argv)
            if os.name == "nt"
            else shlex.join(effective_argv)
        )
        host_command = (
            subprocess.list2cmdline(argv)
            if os.name == "nt"
            else shlex.join(argv)
        )
        process: asyncio.subprocess.Process | None = None
        try:
            wrapped = (
                list(argv)
                if capability.backend in {"full-access", "external-sandbox"}
                else self._wrap_command(
                    command, capability, cwd=cwd, host_command=host_command, argv=effective_argv,
                )
            )
            spawn_kwargs = {
                "stdin": stdin,
                "stdout": stdout,
                "stderr": stderr,
                "cwd": str(cwd) if cwd else None,
                "env": self._build_env(),
            }
            if self._bubblewrap_mount_targets is not None:
                spawn_kwargs["pass_fds"] = self._bubblewrap_mount_targets.preserved_fds
            if self._bubblewrap_seccomp_active:
                spawn_kwargs["posix_pipes"] = True
            if creationflags is not None:
                spawn_kwargs["creationflags"] = creationflags
            if on_exit is not None:
                spawn_kwargs["on_exit"] = on_exit
            if isinstance(wrapped, list):
                process = await spawn_exec(*wrapped, **spawn_kwargs)
            else:
                process = await spawn_shell(wrapped, **spawn_kwargs)
            self.process = process
            if on_created is not None:
                on_created(process)
            await self._await_sandbox_ready(process, capture_startup_output=True)
            return process
        except BaseException as exc:
            if process is None:
                self._cleanup_sandbox_setup_state()
            else:
                reaped = await asyncio.shield(self._kill_tree(process))
                record_unproven_cleanup(exc, reaped=reaped, proc=process)
            raise

    async def spawn_shell_interactive(
        self,
        command: str,
        *,
        cwd: str | Path | None = None,
        host_command: str = "",
        stdin: Any = asyncio.subprocess.PIPE,
        stdout: Any = asyncio.subprocess.PIPE,
        stderr: Any = asyncio.subprocess.PIPE,
        on_exit: Callable[[], None] | None = None,
    ) -> asyncio.subprocess.Process:
        """Start a long-lived shell command behind the declared sandbox."""
        if not str(command or "").strip():
            raise ValueError("Sandbox shell command must not be empty")
        wrapped, _ = self.prepare_command(command, cwd=cwd, host_command=host_command or command)
        process: asyncio.subprocess.Process | None = None
        try:
            spawn_kwargs = {
                "stdin": stdin,
                "stdout": stdout,
                "stderr": stderr,
                "cwd": str(cwd) if cwd else None,
                "env": self._build_env(),
                "on_exit": on_exit,
            }
            if self._bubblewrap_mount_targets is not None:
                spawn_kwargs["pass_fds"] = self._bubblewrap_mount_targets.preserved_fds
            if self._bubblewrap_seccomp_active:
                spawn_kwargs["posix_pipes"] = True
            if isinstance(wrapped, list):
                process = await spawn_exec(*wrapped, **spawn_kwargs)
            else:
                process = await spawn_shell(wrapped, **spawn_kwargs)
            self.process = process
            await self._await_sandbox_ready(process, capture_startup_output=True)
            return process
        except BaseException as exc:
            if process is None:
                self._cleanup_sandbox_setup_state()
            else:
                reaped = await asyncio.shield(self._kill_tree(process))
                record_unproven_cleanup(exc, reaped=reaped, proc=process)
            raise

    async def terminate(self, process: asyncio.subprocess.Process) -> bool:
        """Terminate an owned interactive process and release sandbox state.

        Returns whether the process tree's exit was observed.
        """
        return await self._kill_tree(process)

    def map_path_to_sandbox(self, path: str | Path) -> str:
        """Map a declared host path using the selected backend's actual mounts."""
        resolved = Path(path).expanduser().resolve()
        workspace = self._policy.workspace_root
        capability = self.capability(cwd=workspace)
        if capability.backend not in {"docker", "podman"}:
            return str(resolved)
        if workspace is None:
            raise SandboxUnavailableError("Container sandbox requires a workspace root")
        targets = _container_targets_for_path(
            resolved, self._policy.resolve(cwd=workspace), workspace.expanduser().resolve(),
        )
        if not targets:
            raise SandboxUnavailableError("Path is outside the sandbox's declared mounts")
        return targets[0]

    def map_path_from_sandbox(self, path: str) -> str:
        """Map a backend-visible declared path back to its host location."""
        workspace = self._policy.workspace_root
        capability = self.capability(cwd=workspace)
        if capability.backend not in {"docker", "podman"}:
            return path
        if workspace is None:
            return path
        normalized = posixpath.normpath(str(path or "").replace("\\", "/"))
        candidate = PurePosixPath(normalized)
        workspace = workspace.expanduser().resolve()
        policy = self._policy.resolve(cwd=workspace)
        roots = [workspace, *(item.root for item in policy.writable_roots), *policy.readable_roots]
        if policy.root_read_baseline and sys.platform == "win32":
            roots.extend(_windows_filesystem_roots())
        for root in roots:
            for target in _container_targets_for_path(root, policy, workspace):
                try:
                    relative = candidate.relative_to(PurePosixPath(target))
                except ValueError:
                    continue
                return str(root.joinpath(*relative.parts))
        return path

    async def run(self, command: str, **kwargs: Any) -> SandboxResult:
        """Run one command and retain any resource whose cleanup is pending."""
        try:
            result = await self._run(command, **kwargs)
        except BaseException as exc:
            container_removed = (
                await self._cleanup_container(force=True)
                if self.process is None else False
            )
            if (self.process is not None or self._process_job is not None
                    or not container_removed or self._windows_cleanup_pending):
                exc.cleanup_pending = True
                exc.cleanup_reason = "command_resource_cleanup_pending"
            raise
        if result.cleanup_pending:
            return result
        container_removed = await self._cleanup_container(force=True)
        if not container_removed:
            result = replace(result, cleanup_pending=True, cleanup_reason="container_cleanup_pending")
        else:
            self._cleanup_sandbox_setup_state()
        if self._windows_cleanup_pending and not result.cleanup_pending:
            result = replace(result, cleanup_pending=True, cleanup_reason="native_temp_cleanup_pending")
        if not result.cleanup_pending:
            self.process = None
        return result

    async def cleanup(self) -> bool:
        """Retry termination of resources retained by this runner."""
        if self.process is not None:
            return await self._kill_tree(self.process)
        if not await self._close_process_job():
            return False
        self._cleanup_sandbox_setup_state()
        return not self._windows_cleanup_pending and await self._cleanup_container(force=True)

    @property
    def container_ownership(self) -> dict[str, str]:
        return {
            "container_engine": self._container_engine,
            "container_ref": self._container_name,
            "container_cidfile": str(self._container_cidfile or ""),
        }

    async def _run(
        self,
        command: str,
        *,
        cwd: str | Path | None = None,
        stdin_data: bytes | None = None,
        keep_stdin_open: bool = False,
        cancel_event: asyncio.Event | None = None,
        stream_callback: Callable[..., Awaitable[None]] | None = None,
        host_command: str = "",
        process_started_callback: Callable[[int], Awaitable[None] | None] | None = None,
        process_ready_callback: Callable[
            [asyncio.subprocess.Process], Awaitable[None] | None
        ]
        | None = None,
        process_output_ready_callback: Callable[
            [asyncio.subprocess.Process], Awaitable[None] | None
        ]
        | None = None,
        preserve_full_output: bool = False,
        argv: list[str] | None = None,
        tty: bool = False,
        elicitations=None,
    ) -> SandboxResult:
        try:
            wrapped_command, capability = self.prepare_command(
                command,
                cwd=cwd,
                host_command=host_command,
                argv=argv,
                tty=tty,
            )
        except SandboxUnavailableError as exc:
            return SandboxResult(
                stdout="",
                stderr=f"Sandbox unavailable: {exc}",
                exit_code=126,
                sandbox_unavailable=True,
            )
        env = self._build_env()
        proc: asyncio.subprocess.Process | None = None
        stdout_task: asyncio.Task[int] | None = None
        stderr_task: asyncio.Task[int] | None = None
        stdin_task: asyncio.Task[None] | None = None
        wait_task: asyncio.Task[int] | None = None
        cancel_task: asyncio.Task[None] | None = None
        completion_task: asyncio.Future[tuple[None, int, int, int]] | None = None
        stdout_capture = _OutputCapture(
            preserve_full_output=preserve_full_output,
            prefix="minicode-stdout",
        )
        stderr_capture = _OutputCapture(
            preserve_full_output=preserve_full_output,
            prefix="minicode-stderr",
        )
        stdout_total = 0
        stderr_total = 0
        stream_totals = {"stdout": 0, "stderr": 0}
        cancel_tree_reaped = True
        # Set by the transport when the process exits; Process.wait() also
        # waits for pipe EOF, which a surviving descendant can hold open.
        exit_observed = asyncio.Event()

        try:
            if self._process_job is not None and not await self._close_process_job():
                raise OSError("A previous command's Windows job still has live processes")
            spawn_kwargs = {
                "stdin": (
                    asyncio.subprocess.PIPE
                    if stdin_data is not None or keep_stdin_open
                    else None
                ),
                "stdout": asyncio.subprocess.PIPE,
                "stderr": asyncio.subprocess.PIPE,
                "cwd": str(cwd) if cwd else None,
                "env": env,
            }
            preserved_fds = self._bubblewrap_mount_targets.preserved_fds if self._bubblewrap_mount_targets is not None else ()
            if preserved_fds:
                spawn_kwargs["pass_fds"] = preserved_fds
            if tty and capability.backend != "windows-elevated-wfp":
                from backend.terminal.pty_process import spawn_pty

                pty_kwargs = {"cwd": cwd, "env": env}
                if preserved_fds:
                    pty_kwargs["pass_fds"] = preserved_fds
                proc = await spawn_pty(wrapped_command, on_exit=exit_observed.set, **pty_kwargs)
                self.process = proc
            else:
                if os.name == "nt":
                    # Start suspended inside a kill-on-close Job so descendants
                    # that outlive or detach from the shell are still owned.
                    import win32process

                    from backend.workspace.executor_process_owner import (
                        WindowsProcessJob,
                    )

                    self._process_job = WindowsProcessJob()
                    spawn_kwargs["creationflags"] = win32process.CREATE_SUSPENDED
                if self._bubblewrap_seccomp_active:
                    spawn_kwargs["posix_pipes"] = True
                spawn = spawn_exec if isinstance(wrapped_command, list) else spawn_shell
                command_args = wrapped_command if isinstance(wrapped_command, list) else [wrapped_command]
                proc = await spawn(*command_args, on_exit=exit_observed.set, **spawn_kwargs)
                self.process = proc
                if self._process_job is not None:
                    try:
                        self._process_job.attach_suspended(proc)
                    except Exception as exc:
                        raise OSError(f"Could not place command process in its Windows job: {exc}") from exc
            if process_ready_callback is not None:
                ready_result = process_ready_callback(proc)
                if inspect.isawaitable(ready_result):
                    await ready_result
            if process_started_callback is not None:
                started_result = process_started_callback(proc.pid)
                if inspect.isawaitable(started_result):
                    await started_result
            if cancel_event:
                async def _wait_cancel() -> None:
                    nonlocal cancel_tree_reaped
                    await cancel_event.wait()
                    cancel_tree_reaped = await self._kill_tree(proc)
                cancel_task = asyncio.create_task(_wait_cancel())

            async def _forward_stream(piece: str, stream_name: str) -> None:
                if not stream_callback or not piece:
                    return
                try:
                    try:
                        parameters = tuple(
                            inspect.signature(stream_callback).parameters.values()
                        )
                        accepts_two = any(
                            parameter.kind == inspect.Parameter.VAR_POSITIONAL
                            for parameter in parameters
                        ) or sum(
                            parameter.kind
                            in {
                                inspect.Parameter.POSITIONAL_ONLY,
                                inspect.Parameter.POSITIONAL_OR_KEYWORD,
                            }
                            for parameter in parameters
                        ) >= 2
                    except (TypeError, ValueError):
                        accepts_two = True
                    result = (
                        stream_callback(piece, stream_name)
                        if accepts_two
                        else stream_callback(piece)
                    )
                    if inspect.isawaitable(result):
                        await result
                except Exception:
                    # Streaming is observational; a failed observer must not
                    # abort the owned process. Do not retry after TypeError:
                    # the callback may already have performed a side effect.
                    logger.debug("Sandbox stream callback failed", exc_info=True)

            async def _read_stream(
                stream: Any, capture: _OutputCapture, *, stream_name: str
            ) -> int:
                # Accumulate raw bytes and cap on byte length; the final decode
                # handles UTF-8/native fallback. For live forwarding we use an
                # incremental UTF-8 decoder so multi-byte characters split across
                # read() boundaries are not corrupted mid-stream.
                total = 0
                decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
                while stream is not None:
                    chunk = await stream.read(4096)
                    if not chunk:
                        break
                    total += len(chunk)
                    stream_totals[stream_name] = total
                    capture.append(chunk)
                    if stream_callback:
                        piece = decoder.decode(chunk)
                        await _forward_stream(piece, stream_name)
                if stream_callback:
                    tail = decoder.decode(b"", final=True)
                    await _forward_stream(tail, stream_name)
                return total

            async def _write_stdin() -> None:
                if proc is None or proc.stdin is None:
                    return
                if stdin_data is None and keep_stdin_open:
                    return
                try:
                    if stdin_data:
                        proc.stdin.write(stdin_data)
                    await proc.stdin.drain()
                except (BrokenPipeError, ConnectionResetError):
                    pass
                finally:
                    if not keep_stdin_open:
                        proc.stdin.close()

            try:
                stdin_task = asyncio.create_task(_write_stdin())
                stdout_task = asyncio.create_task(
                    _read_stream(proc.stdout, stdout_capture, stream_name="stdout")
                )
                stderr_task = asyncio.create_task(
                    _read_stream(proc.stderr, stderr_capture, stream_name="stderr")
                )
                wait_task = asyncio.create_task(proc.wait())

                def _raise_reader_failure(readers: tuple[asyncio.Task[Any], ...]) -> None:
                    for reader in readers:
                        if reader.done() and not reader.cancelled() and reader.exception() is not None:
                            raise reader.exception()

                async def _complete() -> tuple[Any, int, int, Any]:
                    # The command ends when its process exits. A background
                    # grandchild (`start /b`, `cmd &`) may inherit the pipes and
                    # hold them open; drain briefly instead of waiting for EOF.
                    readers = (stdin_task, stdout_task, stderr_task)
                    exit_task = asyncio.ensure_future(exit_observed.wait())
                    try:
                        while True:
                            _raise_reader_failure(readers)
                            if wait_task.done() or exit_task.done():
                                break
                            # Finished readers (EOF, stdin already written)
                            # would make wait() return at once; skip them.
                            await asyncio.wait({wait_task, exit_task, *(r for r in readers if not r.done())},
                                return_when=asyncio.FIRST_COMPLETED)
                    finally:
                        exit_task.cancel()
                    returncode = proc.returncode if not wait_task.done() else wait_task.result()
                    if returncode is None:
                        returncode = await wait_task
                    _, pending = await asyncio.wait(readers, timeout=_IO_DRAIN_TIMEOUT_SECONDS)
                    if pending and self._process_job is not None:
                        # Descendants still hold the pipes: end them, then
                        # collect what they already wrote.
                        await self._close_process_job()
                        _, pending = await asyncio.wait(pending, timeout=_IO_DRAIN_TIMEOUT_SECONDS)
                    for reader in pending:
                        reader.cancel()
                    if pending:
                        await asyncio.gather(*pending, return_exceptions=True)
                    _raise_reader_failure(readers)
                    stdout_bytes = stdout_task.result() if not stdout_task.cancelled() else stream_totals["stdout"]
                    stderr_bytes = stderr_task.result() if not stderr_task.cancelled() else stream_totals["stderr"]
                    return None, stdout_bytes, stderr_bytes, returncode

                completion_task = asyncio.create_task(_complete())
                # Setup diagnostics belong to the same output stream as the
                # command. Drain before waiting for the namespace handshake:
                # an early launcher exit otherwise loses its stderr entirely.
                await self._await_sandbox_ready(proc)
                if process_output_ready_callback is not None:
                    output_ready_result = process_output_ready_callback(proc)
                    if inspect.isawaitable(output_ready_result):
                        await output_ready_result
                if elicitations is not None:
                    done, _ = await elicitations.wait_any({completion_task}, self._policy.timeout or None)
                    if not done:
                        raise TimeoutError
                    _, stdout_total, stderr_total, _ = completion_task.result()
                elif self._policy.timeout is not None and self._policy.timeout > 0:
                    _, stdout_total, stderr_total, _ = await asyncio.wait_for(
                        asyncio.shield(completion_task),
                        timeout=self._policy.timeout,
                    )
                else:
                    _, stdout_total, stderr_total, _ = await asyncio.shield(completion_task)
            except asyncio.TimeoutError:
                tree_reaped = await self._kill_tree(proc)
                try:
                    _, stdout_total, stderr_total, _ = await asyncio.wait_for(
                        asyncio.shield(completion_task),
                        timeout=3.0,
                    )
                except (asyncio.TimeoutError, ProcessLookupError):
                    if completion_task is not None and not completion_task.done():
                        completion_task.cancel()
                        await asyncio.gather(completion_task, return_exceptions=True)
                stdout_capture.finish()
                stderr_capture.finish()
                return SandboxResult(
                    stdout=stdout_capture.snapshot(),
                    stderr=stderr_capture.snapshot(),
                    exit_code=-1,
                    timed_out=True,
                    stdout_path=stdout_capture.path,
                    stderr_path=stderr_capture.path,
                    stdout_total_bytes=stream_totals["stdout"],
                    stderr_total_bytes=stream_totals["stderr"],
                    cleanup_pending=not tree_reaped,
                    cleanup_reason=(
                        "" if tree_reaped else "process_tree_survived_timeout_kill"
                    ),
                )

            stdout_capture.finish()
            stderr_capture.finish()
            if cancel_event and cancel_event.is_set() and cancel_task is not None:
                # The root may exit from the cancel kill before that kill has
                # proven its tree gone; its verdict is the cleanup evidence.
                try:
                    await asyncio.shield(cancel_task)
                except Exception:
                    logger.warning("Command cancellation kill failed", exc_info=True)
                    cancel_tree_reaped = False
            # The root exited; anything left in its Job is an owned descendant.
            job_closed = await self._close_process_job()
            if cancel_event and cancel_event.is_set():
                cancel_tree_reaped = cancel_tree_reaped and job_closed
                return SandboxResult(
                    stdout=stdout_capture.snapshot(),
                    stderr=stderr_capture.snapshot(),
                    exit_code=-1,
                    cancelled=True,
                    stdout_path=stdout_capture.path,
                    stderr_path=stderr_capture.path,
                    stdout_total_bytes=stdout_total,
                    stderr_total_bytes=stderr_total,
                    cleanup_pending=not cancel_tree_reaped,
                    cleanup_reason=(
                        ""
                        if cancel_tree_reaped
                        else "process_tree_survived_cancellation_kill"
                    ),
                )

            stderr_text = stderr_capture.snapshot()

            if (
                capability.backend == "windows-elevated-wfp"
                and proc.returncode
                and stderr_text.lstrip().startswith("windows sandbox failed:")
            ):
                return SandboxResult(
                    stdout=stdout_capture.snapshot(),
                    stderr=stderr_text,
                    exit_code=126,
                    sandbox_unavailable=True,
                    stdout_path=stdout_capture.path,
                    stderr_path=stderr_capture.path,
                    stdout_total_bytes=stdout_total,
                    stderr_total_bytes=stderr_total,
                    cleanup_pending=not job_closed,
                    cleanup_reason="" if job_closed else "process_job_survived_completion",
                )

            return SandboxResult(
                stdout=stdout_capture.snapshot(),
                stderr=stderr_text,
                exit_code=proc.returncode or 0,
                stdout_path=stdout_capture.path,
                stderr_path=stderr_capture.path,
                stdout_total_bytes=stdout_total,
                stderr_total_bytes=stderr_total,
                cleanup_pending=not job_closed,
                cleanup_reason="" if job_closed else "process_job_survived_completion",
            )

        except asyncio.CancelledError:
            # Cancellation must terminate the whole process tree and drain
            # reader tasks before the coroutine leaves; otherwise Windows
            # Proactor transports can survive the agent turn and leak output.
            tree_reaped = await asyncio.shield(
                self._kill_tree(proc) if proc is not None else self._close_process_job())
            if completion_task is not None and not completion_task.done():
                try:
                    await asyncio.wait_for(
                        asyncio.shield(completion_task),
                        timeout=3.0,
                    )
                except (asyncio.TimeoutError, ProcessLookupError):
                    if not completion_task.done():
                        completion_task.cancel()
                        await asyncio.gather(completion_task, return_exceptions=True)
            stdout_capture.finish()
            stderr_capture.finish()
            return SandboxResult(
                stdout=stdout_capture.snapshot(),
                stderr=stderr_capture.snapshot(),
                exit_code=-1,
                cancelled=True,
                stdout_path=stdout_capture.path,
                stderr_path=stderr_capture.path,
                stdout_total_bytes=stream_totals["stdout"],
                stderr_total_bytes=stream_totals["stderr"],
                cleanup_pending=not tree_reaped,
                cleanup_reason=(
                    "" if tree_reaped else "process_tree_survived_cancellation_kill"
                ),
            )
        except SandboxUnavailableError as exc:
            if completion_task is not None:
                try:
                    await asyncio.wait_for(asyncio.shield(completion_task), timeout=3.0)
                except asyncio.TimeoutError:
                    completion_task.cancel()
                    await asyncio.gather(completion_task, return_exceptions=True)
            stdout_capture.finish()
            stderr_capture.finish()
            return SandboxResult(
                stdout=stdout_capture.snapshot(),
                stderr="\n".join(filter(None, (
                    stderr_capture.snapshot(), f"Sandbox unavailable: {exc}",
                ))),
                exit_code=126,
                sandbox_unavailable=True,
                stdout_path=stdout_capture.path,
                stderr_path=stderr_capture.path,
                stdout_total_bytes=stream_totals["stdout"],
                stderr_total_bytes=stream_totals["stderr"],
                cleanup_pending=self.process is not None,
                cleanup_reason="sandbox_setup_cleanup_pending" if self.process is not None else "",
            )
        except OSError as exc:
            tree_reaped = await asyncio.shield(
                self._kill_tree(proc) if proc is not None else self._close_process_job())
            stdout_capture.close()
            stderr_capture.close()
            cleanup_captured_output(stdout_capture.path, stderr_capture.path)
            return SandboxResult(
                stdout=stdout_capture.snapshot(),
                stderr="\n".join(filter(None, (stderr_capture.snapshot(), str(exc)))),
                exit_code=127 if proc is None and isinstance(exc, FileNotFoundError) else 1,
                execution_error=str(exc),
                stdout_total_bytes=stream_totals["stdout"],
                stderr_total_bytes=stream_totals["stderr"],
                cleanup_pending=not tree_reaped,
                cleanup_reason="" if tree_reaped else "process_tree_survived_execution_error_kill",
            )
        except Exception as exc:
            # Startup callbacks and stream readers share the process owner.
            # Propagate their error only after releasing that owned process.
            if proc is not None:
                tree_reaped = await asyncio.shield(self._kill_tree(proc))
                record_unproven_cleanup(exc, reaped=tree_reaped, proc=proc)
            else:
                await asyncio.shield(self._close_process_job())
            stdout_capture.close()
            stderr_capture.close()
            cleanup_captured_output(stdout_capture.path, stderr_capture.path)
            raise
        finally:
            pending = [
                task
                for task in (cancel_task, completion_task, stdin_task, stdout_task, stderr_task, wait_task)
                if task is not None
            ]
            for task in pending:
                if not task.done():
                    task.cancel()
            if pending:
                await asyncio.gather(
                    *pending,
                    return_exceptions=True,
                )
            stdout_capture.close()
            stderr_capture.close()
            # A cancelled Proactor StreamReader may retain its pipe transport
            # even after the process exits. Close that private transport only
            # as a final Windows cleanup fallback; normal EOF/drain paths above
            # have already completed first.
            for stream in (
                getattr(proc, "stdout", None) if proc is not None else None,
                getattr(proc, "stderr", None) if proc is not None else None,
            ):
                transport = getattr(stream, "_transport", None)
                if transport is not None:
                    with suppress(Exception):
                        transport.close()
            # A failed tree/container termination retains its setup resources
            # for cleanup(), rather than dropping their only owner here.
            if proc is None:
                self._cleanup_sandbox_setup_state()

    def _build_env(self) -> dict[str, str]:
        # Per-launch command overrides are applied after the configured policy,
        # matching Codex command/exec. The helper also makes runtime-owned
        # identity variables non-restorable.
        env = (dict(self._policy.captured_env) if self._policy.captured_env is not None
            else shell_subprocess_env(self._policy.shell_environment_policy,
                self._policy.env_overrides, vault_scope="run_command"))
        # Nudge child processes toward UTF-8 so their output decodes cleanly.
        # PYTHONUTF8/PYTHONIOENCODING cover Python children; PYTHONUNBUFFERED
        # keeps streamed output prompt. Native Windows tools that ignore these
        # are handled by the OEM-codepage fallback in _decode_command_bytes.
        env.setdefault("PYTHONUTF8", "1")
        env.setdefault("PYTHONIOENCODING", "utf-8")
        env.setdefault("PYTHONUNBUFFERED", "1")
        env = {
            key: value
            for key, value in env.items()
            if key.upper() != "MINICODE_WINDOWS_SANDBOX_POLICY_SCOPE"
            and not key.upper().startswith("CODEX_SANDBOX_LAUNCH_")
        }
        if self._env_filter is not None:
            env = self._env_filter(env)
        env.update(self._windows_launcher_env)
        return env

    def _wrap_command(
        self,
        command: str,
        capability: SandboxCapability,
        *,
        cwd: str | Path | None = None,
        host_command: str = "",
        argv: list[str] | None = None,
        tty: bool = False,
    ) -> str | list[str]:
        self._bubblewrap_seccomp_active = False
        resolved = self._policy.resolve(cwd=cwd)
        if not resolved.enforce_managed_network and resolved.enforcement in {
            SandboxEnforcement.DISABLED,
            SandboxEnforcement.EXTERNAL,
        }:
            return list(argv) if argv is not None else host_command or command

        shell_command = shlex.join(argv) if argv is not None else command

        if capability.backend in {"linux-managed-proxy", "linux-landlock", "linux-native-bwrap"}:
            from backend.sandbox.linux_native import command as linux_command, discover_runtime

            runtime, reason = discover_runtime(self._policy.linux_sandbox_executable)
            if runtime is None:
                raise SandboxUnavailableError(reason)
            effective_cwd = Path(cwd or self._policy.policy_cwd or Path.cwd()).resolve()
            return linux_command(
                runtime,
                resolved,
                policy_cwd=self._policy.policy_cwd or effective_cwd,
                command_cwd=effective_cwd,
                argv=list(argv) if argv is not None else ["sh", "-c", command],
                use_legacy_landlock=capability.backend == "linux-landlock",
                include_managed_network=None if capability.backend == "linux-managed-proxy" else False,
            )

        if capability.backend == "windows-restricted-token":
            from backend.sandbox.windows_native import (
                LAUNCH_PAYLOAD_ENV_ARG,
                POLICY_SCOPE_ENV,
                _json,
                _permission_profile,
                encode_launch_environment,
                has_reopened_writable_descendant,
                needs_launch_environment,
                permission_profile_supports_windows_restricted_token_sandbox,
                remove_skip_missing_path_entries,
                scrub_launch_transport_env,
                scrub_offline_proxy_env,
            )

            self._windows_launcher_env = {}
            runtime = capability.windows_runtime
            effective_cwd = Path(cwd or self._policy.policy_cwd or Path.cwd()).resolve()
            if resolved.enforce_managed_network:
                # Defense in depth matching codex-rs/sandboxing/src/manager.rs:367-373.
                raise SandboxUnavailableError(
                    "managed networking requires the elevated Windows sandbox backend"
                )
            if not permission_profile_supports_windows_restricted_token_sandbox(resolved):
                raise SandboxUnavailableError(
                    "windows sandbox backend cannot enforce full_disk_write or non-managed permission profile; refusing to run unsandboxed"
                )
            resolved = remove_skip_missing_path_entries(resolved, cwd=effective_cwd)
            if has_reopened_writable_descendant(resolved.writable_roots):
                raise SandboxUnavailableError(
                    "windows unelevated restricted-token sandbox cannot reopen writable descendants under read-only carveouts directly; refusing to run unsandboxed"
                )
            events = _resolved_path_events(resolved)
            deny_read = list(
                dict.fromkeys(
                    str(path.resolve())
                    for path, access in events
                    if access is FileSystemAccessMode.DENY
                )
            )
            deny_write = list(
                dict.fromkeys(
                    str(path.resolve())
                    for path, access in events
                    if access is not FileSystemAccessMode.WRITE
                    and any(
                        writable.is_path_writable(candidate)
                        for writable in resolved.writable_roots
                        if writable.root != Path(tempfile.gettempdir()).resolve()
                        for candidate in (path, *path.parents)
                    )
                )
            )
            write_roots_override: list[str] | None = None
            if not resolved.full_disk_write:
                write_roots_override = [
                    str(root.root.resolve())
                    for root in resolved.writable_roots
                    if root.root.resolve() != Path(tempfile.gettempdir()).resolve()
                ]
            child_env = {
                key: value
                for key, value in scrub_launch_transport_env(self._build_env()).items()
                if key.upper() != POLICY_SCOPE_ENV
            }
            if not resolved.allow_network and not resolved.enforce_managed_network:
                child_env = scrub_offline_proxy_env(child_env)
            request: dict[str, Any] = {
                "codexHome": str(runtime.home),
                "commandCwd": str(effective_cwd),
                "workspaceRoots": [str(root) for root in (self._policy.workspace_roots or (effective_cwd,))],
                "permissionProfile": _permission_profile(resolved, effective_cwd),
                "env": child_env,
                "tty": tty,
                "argv": list(argv) if argv is not None else ["cmd.exe", "/c", host_command or command],
                "proxyEnforced": bool(resolved.enforce_managed_network),
                "denyReadPathsOverride": deny_read,
                "denyWritePathsOverride": deny_write,
                "allowNetwork": bool(resolved.allow_network),
                "isolateTemp": True,
            }
            if resolved.network_proxy_restricting_sid:
                request["networkProxyRestrictingSid"] = resolved.network_proxy_restricting_sid
            if write_roots_override is not None:
                request["writeRootsOverride"] = write_roots_override
            payload = _json(request)
            if needs_launch_environment(payload):
                self._windows_launcher_env = encode_launch_environment(payload)
                return [
                    str(runtime.executable),
                    "--launch-restricted-windows-sandbox",
                    LAUNCH_PAYLOAD_ENV_ARG,
                ]
            return [
                str(runtime.executable),
                "--launch-restricted-windows-sandbox",
                payload,
            ]

        if capability.backend == "bubblewrap":
            ready_path = self._prepare_bubblewrap_mount_targets(resolved)
            seccomp_fd: int | None = None
            if sys.platform.startswith("linux") and self._bubblewrap_mount_targets is not None:
                from backend.sandbox.seccomp_bpf import build_linux_seccomp_bpf, seccomp_mode_for_policy

                seccomp_mode, allow_all_unix = seccomp_mode_for_policy(
                    resolved,
                    proxy_routing_active=False,
                )
                if seccomp_mode is not None:
                    bpf_bytes = build_linux_seccomp_bpf(
                        seccomp_mode,
                        allow_all_unix_sockets=allow_all_unix,
                    )
                    if bpf_bytes:
                        seccomp_fd = self._bubblewrap_mount_targets.seccomp_descriptor(bpf_bytes)
            self._bubblewrap_seccomp_active = seccomp_fd is not None
            logical_command_cwd = (
                Path(cwd)
                if cwd is not None and str(cwd).strip()
                else self._policy.policy_cwd
            )
            return _bubblewrap_command(
                shell_command,
                resolved,
                ready_path=ready_path,
                mount_path_overrides=self._synthetic_mount_overrides,
                private_mount_targets=self._bubblewrap_mount_targets,
                seccomp_fd=seccomp_fd,
                command_cwd=logical_command_cwd,
                sandbox_policy_cwd=self._policy.policy_cwd,
                executable=str(argv[0]) if argv else None,
            )

        if capability.backend == "seatbelt":
            raw_seatbelt_paths: list[Path] = [
                *(Path(p) for p in (self._policy.writable_roots or ())),
                *(Path(p) for p in (self._policy.workspace_roots or ())),
            ]
            if self._policy.workspace_root is not None:
                raw_seatbelt_paths.append(Path(self._policy.workspace_root))
            if cwd is not None and str(cwd).strip():
                raw_seatbelt_paths.append(Path(cwd))
            perm_profile = getattr(self._policy, "permission_profile", None)
            fs_profile = getattr(perm_profile, "file_system", None)
            for entry in getattr(fs_profile, "entries", ()) or ():
                if getattr(entry, "access", None) is FileSystemAccessMode.WRITE:
                    fs_path = getattr(entry, "path", None)
                    if (
                        getattr(fs_path, "kind", None) == "path"
                        and getattr(fs_path, "value", None) is not None
                    ):
                        raw_seatbelt_paths.append(Path(fs_path.value))
            for raw_root in raw_seatbelt_paths:
                symlink_component = _seatbelt_nested_symlink_component(raw_root)
                if symlink_component is not None:
                    raise SandboxUnavailableError(
                        f"Cannot enforce macOS Seatbelt sandbox for {raw_root} because it crosses nested symlink {symlink_component}"
                    )
            profile = _seatbelt_profile(
                resolved,
                profile=(
                    MacosSeatbeltProfile.PROCESS_WITH_INHERITED_TERMINAL
                    if tty
                    else MacosSeatbeltProfile.PROCESS
                ),
            )
            return [MACOS_SEATBELT_EXECUTABLE, "-p", profile, "--", "sh", "-c", shell_command]

        if capability.backend in {"docker", "podman"}:
            self._prepare_synthetic_mount_targets(resolved)
            return self._container_command(
                command,
                capability.backend,
                cwd=cwd,
                resolved=resolved,
                argv=argv,
                tty=tty,
            )

        if capability.backend == "windows-elevated-wfp":
            from backend.sandbox.windows_native import (
                command_launcher_env,
                pack_wrapper_args_for_launch,
                prepare_command,
            )

            self._windows_launcher_env = {}
            effective_cwd = (
                Path(cwd).expanduser().resolve()
                if cwd
                else (self._policy.workspace_root or Path.cwd()).expanduser().resolve()
            )
            events = _resolved_path_events(resolved)
            deny_read = [
                path for path, access in events if access is FileSystemAccessMode.DENY
            ]
            deny_write = [
                path
                for path, access in events
                if access is not FileSystemAccessMode.WRITE
                and any(
                    writable.is_path_writable(candidate)
                    for writable in resolved.writable_roots
                    # Native TEMP is a private directory, not the host TEMP
                    # used to resolve the legacy policy's tmpdir entry.
                    if writable.root != Path(tempfile.gettempdir()).resolve()
                    for candidate in (path, *path.parents)
                )
            ]
            wrapped, desktop, private_temp = prepare_command(
                command,
                cwd=effective_cwd,
                resolved=resolved,
                env=self._build_env(),
                workspace_roots=(self._policy.workspace_roots or (effective_cwd,)),
                deny_read_paths=deny_read,
                deny_write_paths=deny_write,
                argv=argv,
                tty=tty,
                runtime=capability.windows_runtime,
            )
            self._windows_private_desktop = desktop
            self._windows_native_temp_dir = private_temp
            self._windows_native_cwd = effective_cwd
            launcher_env = dict(command_launcher_env(wrapped, private_temp))
            wrapped, transport_env = pack_wrapper_args_for_launch(wrapped)
            launcher_env.update(transport_env)
            self._windows_launcher_env = launcher_env
            return wrapped

        raise SandboxUnavailableError(
            capability.reason or f"Unsupported sandbox backend: {capability.backend}"
        )

    def _prepare_bubblewrap_mount_targets(self, resolved: ResolvedSandboxPolicy) -> Path | None:
        targets = BubblewrapMountTargets()
        self._bubblewrap_mount_targets = targets
        # Captured permission profiles materialize metadata protection as READ
        # entries. Source classifies these names independently of root metadata.
        protected_names = {".git", ".agents", ".codex", ".aws", *DEFAULT_PROTECTED_METADATA_NAMES}
        protected_names.update(name for writable in resolved.writable_roots for name in writable.protected_metadata_names)
        overrides = {}
        denied_roots = [
            path.expanduser().absolute()
            for path, access in _resolved_path_events(resolved)
            if access is FileSystemAccessMode.DENY
        ]
        for path, access in _resolved_path_events(resolved):
            if access is FileSystemAccessMode.WRITE:
                continue
            if access is FileSystemAccessMode.DENY and _deepest_masking_anchor(path.expanduser().absolute(), denied_roots) is not None:
                continue
            writable_symlink = _first_writable_symlink_component(path, resolved)
            if writable_symlink is not None:
                raise SandboxUnavailableError(
                    f"Cannot enforce sandbox protection for {path} because it crosses writable symlink {writable_symlink}"
                )
            if path.exists():
                if _policy_path_is_writable(resolved, path.parent):
                    targets.acquire(path, kind="file", protected_metadata=access is FileSystemAccessMode.READ and path.name in protected_names)
                continue
            missing = _first_missing_component(path)
            if missing is None or not _policy_path_is_writable(resolved, missing.parent):
                continue
            protected = access is FileSystemAccessMode.READ and missing.name in protected_names
            targets.acquire(missing, kind="directory" if protected else "file",
                protected_metadata=protected)
            overrides[os.path.normcase(str(path.expanduser().absolute()))] = missing
        self._synthetic_mount_overrides = overrides
        if not targets.masks:
            return None
        handle = tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", prefix="minicode-sandbox-ready-", delete=False)
        handle.close()
        self._sandbox_ready_file = Path(handle.name)
        return self._sandbox_ready_file

    def _prepare_synthetic_mount_targets(
        self,
        resolved: ResolvedSandboxPolicy,
    ) -> Path | None:
        targets: dict[str, tuple[Path, bool]] = {}
        mount_overrides: dict[str, Path] = {}
        protected_names = {
            name.casefold()
            for root in resolved.writable_roots
            for name in root.protected_metadata_names
        }
        denied_roots = [
            path.expanduser().absolute()
            for path, access in _resolved_path_events(resolved)
            if access is FileSystemAccessMode.DENY
        ]
        for path, access in _resolved_path_events(resolved):
            if access is FileSystemAccessMode.WRITE:
                continue
            if access is FileSystemAccessMode.DENY and _deepest_masking_anchor(path.expanduser().absolute(), denied_roots) is not None:
                continue
            writable_symlink = _first_writable_symlink_component(path, resolved)
            if writable_symlink is not None:
                raise SandboxUnavailableError(
                    f"Cannot enforce sandbox protection for {path} because it crosses "
                    f"writable symlink {writable_symlink}"
                )
            if path.exists():
                continue
            missing = _first_missing_component(path)
            if missing is None or not _policy_path_is_writable(resolved, missing.parent):
                continue
            mount_overrides[os.path.normcase(str(path.expanduser().absolute()))] = missing
            is_directory = (
                missing.name.casefold() in protected_names
                and _protected_metadata_target_is_directory(missing.name)
            )
            targets[os.path.normcase(str(missing))] = (missing, is_directory)
        for writable in resolved.writable_roots:
            for name in writable.protected_metadata_names:
                protected = writable.root / name
                if protected.exists() or not _policy_path_is_writable(resolved, writable.root):
                    continue
                targets.setdefault(
                    os.path.normcase(str(protected)),
                    (protected, _protected_metadata_target_is_directory(name)),
                )

        created: list[_SyntheticMountTarget] = []
        try:
            for path, is_directory in targets.values():
                if path.exists():
                    continue
                if not path.parent.is_dir():
                    raise SandboxUnavailableError(
                        f"Sandbox cannot protect missing path because its parent is unavailable: {path}"
                    )
                try:
                    if is_directory:
                        path.mkdir()
                    else:
                        path.touch(exist_ok=False)
                except FileExistsError:
                    continue
                stat = path.stat(follow_symlinks=False)
                created.append(
                    _SyntheticMountTarget(
                        path=path,
                        is_directory=is_directory,
                        device=stat.st_dev,
                        inode=stat.st_ino,
                    )
                )
        except Exception:
            for target in reversed(created):
                target.remove_if_owned()
            raise

        self._synthetic_mount_overrides = mount_overrides
        if not created:
            return None
        handle = tempfile.NamedTemporaryFile(
            mode="w",
            encoding="utf-8",
            prefix="minicode-sandbox-ready-",
            delete=False,
        )
        handle.close()
        self._synthetic_mount_targets = created
        self._sandbox_ready_file = Path(handle.name)
        return self._sandbox_ready_file

    async def _await_sandbox_ready(
        self, process: asyncio.subprocess.Process, *, capture_startup_output: bool = False,
    ) -> None:
        ready_file = self._sandbox_ready_file
        if ready_file is None:
            return
        deadline = time.monotonic() + 5.0
        while time.monotonic() < deadline:
            try:
                if ready_file.read_text(encoding="utf-8") == "ready":
                    if self._bubblewrap_mount_targets is None:
                        self._cleanup_sandbox_setup_state()
                    return
            except OSError:
                pass
            if process.returncode is not None:
                break
            await asyncio.sleep(0.01)
        # Even an already-exited launcher still owns the container/setup
        # receipt. The same cleanup path must close it and clear self.process.
        await self._kill_tree(process)
        diagnostic = ""
        if capture_startup_output:
            # Interactive callers own their protocol streams after readiness.
            # Read them only on failed startup, once that child was stopped.
            try:
                stdout, stderr = await communicate_bounded(
                    process, timeout=3.0,
                    stdout_limit_bytes=MAX_TOOL_RESULT_BYTES,
                    stderr_limit_bytes=MAX_TOOL_RESULT_BYTES,
                )
                diagnostic = _decode_command_bytes(stderr or stdout).strip()
            except SubprocessOutputLimitError as exc:
                diagnostic = f"{_decode_command_bytes(exc.captured).strip()}\n{exc}"
        raise SandboxUnavailableError(
            "\n".join(filter(None, (
                "Sandbox namespace did not confirm protected-path setup before command execution",
                diagnostic,
            )))
        )

    def _cleanup_sandbox_setup_state(self) -> None:
        if self._bubblewrap_mount_targets is not None:
            self._bubblewrap_mount_targets.close()
            self._bubblewrap_mount_targets = None
        targets = self._synthetic_mount_targets
        self._synthetic_mount_overrides = {}
        ready_file = self._sandbox_ready_file
        self._synthetic_mount_targets = []
        self._sandbox_ready_file = None
        self._bubblewrap_seccomp_active = False
        for target in reversed(targets):
            target.remove_if_owned()
        if ready_file is not None:
            with suppress(OSError):
                ready_file.unlink()
        native_temp = self._windows_native_temp_dir
        private_desktop = self._windows_private_desktop
        if native_temp is not None and native_temp.exists():
            try:
                shutil.rmtree(native_temp)
            except OSError:
                from backend.sandbox.windows_native import cleanup_private_temp

                try:
                    if not cleanup_private_temp(
                        native_temp,
                        cwd=self._windows_native_cwd or self._policy.workspace_root or Path.cwd(),
                        desktop=private_desktop,
                    ):
                        raise RuntimeError("native TEMP cleanup helper failed")
                    shutil.rmtree(native_temp)
                except (OSError, RuntimeError, subprocess.TimeoutExpired) as exc:
                    self._windows_cleanup_pending = True
                    logger.warning("Native Windows sandbox TEMP cleanup pending: %s", exc)
                    return
        self._windows_native_temp_dir = None
        self._windows_native_cwd = None
        self._windows_launcher_env = {}
        self._windows_cleanup_pending = False
        self._windows_private_desktop = None
        if private_desktop is not None:
            private_desktop.close()

    async def _close_process_job(self) -> bool:
        """Terminate this run's Windows Job and wait until it has no live process.

        Concurrent callers (cancel watcher, timeout, completion) share one
        shielded close, so none reports success before the Job is empty.
        ``False`` keeps the Job for ``cleanup()``.
        """
        job = self._process_job
        if job is None:
            return True
        task = self._process_job_close
        # An unproven close is retried; after the handle is closed the retry
        # re-checks the saved member identities.
        if task is None or (task.done() and (task.cancelled() or not task.result())):
            task = self._process_job_close = asyncio.ensure_future(_close_windows_job(job))
        closed = await asyncio.shield(task)
        if closed and self._process_job is job:
            self._process_job = None
            self._process_job_close = None
        return closed

    async def _kill_tree(self, proc: asyncio.subprocess.Process) -> bool:
        # The sandbox owns container cleanup, while the host child still uses
        # the shared process-group lifecycle used by every other execution path.
        # The Job goes first: it also reaches descendants whose parent already
        # exited, which a parent/child tree walk cannot find.
        job_closed = await self._close_process_job()
        reaped = await terminate_process_tree(proc) and job_closed
        container_removed = await self._cleanup_container(force=True)
        if reaped and container_removed:
            self._cleanup_sandbox_setup_state()
        completed = reaped and container_removed and not self._windows_cleanup_pending
        if completed and self.process is proc:
            self.process = None
        return completed

    def _container_command(
        self,
        command: str,
        engine: str,
        *,
        cwd: str | Path | None,
        resolved: ResolvedSandboxPolicy,
        argv: list[str] | None = None,
        tty: bool = False,
    ) -> list[str]:
        _runtime, image, reason = _container_runtime()
        if not image:
            raise SandboxUnavailableError(reason or "MiniCode sandbox image is not configured")
        writable_roots = tuple(root.root for root in resolved.writable_roots)
        readable_roots = tuple(resolved.readable_roots)
        workspace_root = (
            self._policy.workspace_root.expanduser().resolve()
            if self._policy.workspace_root is not None
            else writable_roots[0]
            if writable_roots
            else None
        )
        if workspace_root is None:
            raise SandboxUnavailableError("Container sandbox requires a workspace root")
        effective_cwd = Path(cwd).expanduser().resolve() if cwd else workspace_root
        try:
            relative_cwd = effective_cwd.relative_to(workspace_root)
        except ValueError as exc:
            raise SandboxUnavailableError(
                f"Command cwd must stay inside the sandbox workspace: {workspace_root}"
            ) from exc

        container_token = uuid4().hex
        container_name = f"minicode-sandbox-{container_token}"
        cidfile = Path(tempfile.gettempdir()) / f"{container_name}.cid"
        self._container_engine = engine
        self._container_cidfile = cidfile
        self._container_name = container_name
        container_cwd = "/workspace"
        if relative_cwd.parts:
            container_cwd += "/" + "/".join(relative_cwd.parts)

        workspace_is_writable = any(root == workspace_root for root in writable_roots)
        # Commands originate from the Windows host and commonly contain
        # absolute workspace paths (for example, a tool-generated `touch
        # C:\\repo\\file`). A Linux container only knows its bind-mount
        # targets, so translate known policy paths before invoking pwsh/sh.
        # This is deliberately limited to declared roots; arbitrary host paths
        # stay unmapped and therefore remain inaccessible inside the sandbox.
        path_mappings: list[tuple[str, str]] = [
            (str(workspace_root), "/workspace"),
            (str(workspace_root).replace("\\", "/"), "/workspace"),
        ]
        host_filesystem_roots: tuple[tuple[Path, str], ...] = ()
        if resolved.root_read_baseline and sys.platform == "win32":
            host_filesystem_roots = tuple(
                (root, f"/host-roots/{root.drive[:1].upper()}")
                for root in _windows_filesystem_roots()
            )
            for host_root, target in host_filesystem_roots:
                path_mappings.extend(
                    (
                        (str(host_root), f"{target}/"),
                        (str(host_root).replace("\\", "/"), f"{target}/"),
                    )
                )
        writable_index = 1
        for root in writable_roots:
            if root == workspace_root:
                continue
            try:
                relative_root = root.relative_to(workspace_root)
            except ValueError:
                target = f"/writable/{writable_index}"
                writable_index += 1
            else:
                target = "/workspace"
                if relative_root.parts:
                    target += "/" + "/".join(relative_root.parts)
            path_mappings.extend(
                (
                    (str(root), target),
                    (str(root).replace("\\", "/"), target),
                )
            )
        for index, root in enumerate(readable_roots):
            readable = root.expanduser().resolve()
            target, _needs_mount = _container_readable_target(
                readable,
                index,
                resolved,
                workspace_root,
            )
            path_mappings.extend(
                (
                    (str(readable), target),
                    (str(readable).replace("\\", "/"), target),
                )
            )
        mapping_rules: list[tuple[re.Pattern[str], str]] = []
        for host_path, container_path in sorted(
            set(path_mappings), key=lambda item: len(item[0]), reverse=True
        ):
            if host_path:
                suffix = r"[^'\"\r\n;|<>()]*" if host_path.endswith(("\\", "/")) else r"(?:[\\/][^'\"\r\n;|<>()]*)?"
                boundary = "" if host_path.endswith(("\\", "/")) else r"(?=$|[\\/\s'\";)<>|])"
                mapping_rules.append((re.compile(
                    re.escape(host_path) + boundary + "(" + suffix + ")",
                    flags=re.IGNORECASE if sys.platform == "win32" else 0,
                ), container_path))

        def map_host_paths(text: str) -> str:
            for pattern, container_path in mapping_rules:
                text = pattern.sub(
                    lambda match, target=container_path: target + match.group(1).replace("\\", "/"),
                    text,
                )
            return text

        container_command = map_host_paths(command)
        ready_file = self._sandbox_ready_file
        powershell_command = (Path(argv[0]).stem in {"powershell", "pwsh"}) if argv is not None else sys.platform == "win32"
        if ready_file is not None and argv is None:
            if powershell_command:
                container_command = (
                    "Set-Content -LiteralPath '/minicode-control-ready' "
                    "-NoNewline -Value 'ready'; "
                    f"{container_command}"
                )
            else:
                container_command = (
                    "printf ready > /minicode-control-ready; "
                    f"{container_command}"
                )
        args = [
            engine,
            "run",
            "-i",
            *(["-t"] if tty else []),
            "--rm",
            "--init",
            "--pull=never",
            f"--name={container_name}",
            f"--cidfile={cidfile}",
            "--label=com.minicode.sandbox=true",
            f"--label=com.minicode.owner_pid={os.getpid()}",
            "--read-only",
            "--cap-drop=ALL",
            "--security-opt=no-new-privileges",
            "--pids-limit=512",
            (
                "--tmpfs=/tmp:rw,nosuid,nodev,size=512m"
                if _policy_path_is_writable(resolved, Path(tempfile.gettempdir()))
                else "--tmpfs=/tmp:ro,nosuid,nodev,mode=0555,size=4k"
            ),
            *(
                [f"--volume={workspace_root}:/workspace:{'rw' if workspace_is_writable else 'ro'}"]
                if resolved.resolve_access(workspace_root).can_read else []
            ),
            f"--workdir={container_cwd}",
            "--env=HOME=/tmp",
            "--env=PYTHONUTF8=1",
            "--env=PYTHONUNBUFFERED=1",
        ]
        for host_root, target in host_filesystem_roots:
            args.append(f"--volume={host_root}:{target}:ro")
        if ready_file is not None:
            args.append(f"--volume={ready_file}:/minicode-control-ready:rw")
        if os.name != "nt" and hasattr(os, "getuid") and hasattr(os, "getgid"):
            args.append(f"--user={os.getuid()}:{os.getgid()}")
        if not resolved.allow_network:
            args.append("--network=none")
        writable_index = 1
        for root in writable_roots:
            # The workspace mount above already carries rw when the workspace
            # itself is writable. Adding the same target a second time makes
            # Docker reject the container before the command starts.
            if root == workspace_root:
                continue
            try:
                relative_root = root.relative_to(workspace_root)
            except ValueError:
                target = f"/writable/{writable_index}"
                writable_index += 1
            else:
                target = "/workspace"
                if relative_root.parts:
                    target += "/" + "/".join(relative_root.parts)
            args.append(f"--volume={root}:{target}:rw")
        for index, root in enumerate(readable_roots):
            readable = root.expanduser().resolve()
            target, needs_mount = _container_readable_target(
                readable,
                index,
                resolved,
                workspace_root,
            )
            if needs_mount:
                args.append(f"--volume={readable}:{target}:ro")
        args.extend(
            _container_policy_masks(
                resolved,
                workspace_root,
                mount_path_overrides=self._synthetic_mount_overrides,
            )
        )
        for key, value in self._policy.env_overrides.items():
            if key:
                args.append(f"--env={key}={value}")
        if argv is not None:
            # A program's own argv keeps every argument, translated into the
            # container's path domain. The old layout replaced the final
            # argument with the joined command text and fit only a
            # shell-with-payload convention no in-tree caller uses.
            program = Path(argv[0]).stem
            if program == "powershell":
                program = "pwsh"
            mapped_tail = [map_host_paths(argument) for argument in argv[1:]]
            if ready_file is not None:
                # The interactive child must confirm protected-path setup
                # before the program runs; sh -lc writes the receipt and then
                # hands the real program its argv intact.
                args.extend((image, "/bin/sh", "-lc",
                    "printf ready > /minicode-control-ready; exec \"$0\" \"$@\"",
                    program, *mapped_tail))
            else:
                args.extend((image, program, *mapped_tail))
        elif sys.platform == "win32":
            args.extend(
                (
                    image,
                    "pwsh",
                    "-NoLogo",
                    "-NoProfile",
                    "-NonInteractive",
                    "-Command",
                    powershell_script(container_command),
                )
            )
        else:
            args.extend((image, "/bin/sh", "-lc", container_command))
        # The container CLI is an executable with a structured argv contract.
        # Keeping that structure makes spawn_exec launch it directly, so the
        # host shell never interprets command text, mount paths, or env values.
        # The final pwsh/sh argument is still interpreted inside the container.
        return args

    async def _cleanup_container(self, *, force: bool = False) -> bool:
        cidfile = self._container_cidfile
        engine = self._container_engine
        container_name = self._container_name
        if cidfile is None and not container_name:
            return True
        container_id = ""
        if cidfile is not None:
            with suppress(OSError):
                container_id = cidfile.read_text(encoding="utf-8").strip()
        container_ref = container_name or container_id
        if engine and container_ref:
            if not await asyncio.to_thread(cleanup_owned_container, engine, container_ref, str(cidfile or "")):
                return False
        elif cidfile is not None:
            cidfile.unlink(missing_ok=True)
        self._container_cidfile = None
        self._container_engine = ""
        self._container_name = ""
        return True


def _shell_quote(s: str) -> str:
    return "'" + s.replace("'", "'\\''") + "'"


def _container_policy_masks(
    resolved: ResolvedSandboxPolicy,
    workspace_root: Path,
    *,
    mount_path_overrides: dict[str, Path] | None = None,
) -> list[str]:
    """Translate layered filesystem entries into nested container mounts.

    Docker and Podman apply nested mounts independently of their parent mount,
    so the same broad-to-specific order used by Codex's bubblewrap backend can
    reopen a narrow read/write path after masking a broader denied directory.
    """

    args: list[str] = []
    events = _resolved_path_events(resolved)
    # workspace_root selects cwd; it is not itself a filesystem grant. With
    # no workspace read grant the base host bind is absent. Keep the implicit
    # deny in the mount graph so precise child READ/WRITE grants still reopen
    # only those child mounts, rather than exposing the rest of the checkout.
    workspace_readable = resolved.resolve_access(workspace_root).can_read
    if not workspace_readable and not any(path == workspace_root for path, _ in events):
        events = sorted(
            [*events, (workspace_root, FileSystemAccessMode.DENY)],
            key=lambda item: (len(item[0].parts), str(item[0])),
        )
    for path, access in events:
        ancestors = [
            ancestor_access
            for ancestor, ancestor_access in events
            if path != ancestor and path.is_relative_to(ancestor)
        ]
        if access is FileSystemAccessMode.WRITE and not any(
            ancestor_access is not FileSystemAccessMode.WRITE
            for ancestor_access in ancestors
        ):
            continue
        if access is FileSystemAccessMode.READ and not any(
            ancestor_access is not FileSystemAccessMode.READ
            for ancestor_access in ancestors
        ):
            continue
        source = _mount_event_path(path, access, mount_path_overrides)
        targets = _container_targets_for_path(source, resolved, workspace_root)
        # Paths outside every declared bind are already absent from the
        # container namespace; adding a host mount would broaden access.
        for target in targets:
            if path == workspace_root and target == "/workspace" and not workspace_readable:
                continue  # The base image directory replaces the absent host bind.
            if access is FileSystemAccessMode.WRITE:
                if source.exists():
                    args.append(f"--volume={source}:{target}:rw")
                continue
            if access is FileSystemAccessMode.READ:
                if source.is_dir():
                    args.append(f"--volume={source}:{target}:ro")
                elif source.exists():
                    args.append(f"--volume={source}:{target}:ro")
                continue
            if source.is_file():
                args.append(f"--volume=/dev/null:{target}:ro")
            else:
                args.append(f"--tmpfs={target}:ro,nosuid,nodev,noexec,mode=000,size=4k")
    return args


def _container_targets_for_path(
    path: Path,
    resolved: ResolvedSandboxPolicy,
    workspace_root: Path,
) -> tuple[str, ...]:
    candidate = path.expanduser().absolute()
    targets: list[str] = []
    relative = _relative_path(candidate, workspace_root)
    if relative is not None:
        targets.append(_container_join("/workspace", relative))

    writable_index = 1
    for writable in resolved.writable_roots:
        root = writable.root.expanduser().absolute()
        if root == workspace_root or _relative_path(root, workspace_root) is not None:
            continue
        relative = _relative_path(candidate, root)
        if relative is not None:
            targets.append(_container_join(f"/writable/{writable_index}", relative))
        writable_index += 1

    for index, root in enumerate(resolved.readable_roots):
        readable = root.expanduser().absolute()
        relative = _relative_path(candidate, readable)
        if relative is not None:
            readable_target, _needs_mount = _container_readable_target(
                readable,
                index,
                resolved,
                workspace_root,
            )
            targets.append(_container_join(readable_target, relative))
    if resolved.root_read_baseline and sys.platform == "win32":
        for host_root in _windows_filesystem_roots():
            relative = _relative_path(candidate, host_root)
            if relative is not None:
                targets.append(
                    _container_join(
                        f"/host-roots/{host_root.drive[:1].upper()}",
                        relative,
                    )
                )
    return tuple(dict.fromkeys(targets))


def _container_readable_target(
    readable: Path,
    index: int,
    resolved: ResolvedSandboxPolicy,
    workspace_root: Path,
) -> tuple[str, bool]:
    relative = _relative_path(readable, workspace_root)
    if relative is not None:
        return _container_join("/workspace", relative), False

    writable_index = 1
    for writable in resolved.writable_roots:
        root = writable.root.expanduser().absolute()
        if root == workspace_root or _relative_path(root, workspace_root) is not None:
            continue
        relative = _relative_path(readable, root)
        if relative is not None:
            return _container_join(f"/writable/{writable_index}", relative), False
        writable_index += 1
    return f"/readable/{index}", True


def _windows_filesystem_roots() -> tuple[Path, ...]:
    if sys.platform != "win32":
        return ()
    try:
        import ctypes  # noqa: PLC0415

        mask = int(ctypes.windll.kernel32.GetLogicalDrives())
    except Exception:
        mask = 0
    roots = [
        Path(f"{chr(ord('A') + index)}:\\")
        for index in range(26)
        if mask & (1 << index)
    ]
    if not roots:
        anchor = Path.cwd().anchor
        if anchor:
            roots.append(Path(anchor))
    return tuple(root.resolve() for root in roots if root.exists())


def _relative_path(path: Path, root: Path) -> Path | None:
    try:
        return path.relative_to(root)
    except ValueError:
        return None


def _container_join(root: str, relative: Path) -> str:
    if not relative.parts:
        return root
    return f"{root}/{'/'.join(relative.parts)}"


WSLG_DISTRO_ROOT = "/mnt/wslg/distro"


def ensure_supported_wslg_path(
    path: str | Path,
    *,
    alias: str | Path = WSLG_DISTRO_ROOT,
) -> None:
    """Reject explicit or symlink-resolved paths under the WSLg duplicate distro root.

    Mirrors ``codex-rs/linux-sandbox/src/wslg.rs:34-46``.
    """
    raw = Path(path)
    alias_path = Path(alias)
    under_alias = raw.is_relative_to(alias_path)
    if not under_alias:
        try:
            under_alias = raw.resolve(strict=True).is_relative_to(alias_path)
        except OSError:
            under_alias = False
    if under_alias:
        raise SandboxUnavailableError(
            f"restricted sandboxes do not support paths under {alias_path}: {raw}; "
            "use the corresponding path under the primary filesystem root instead"
        )


def _bubblewrap_command(
    command: str,
    policy: ResolvedSandboxPolicy | SandboxPolicy,
    *,
    ready_path: Path | None = None,
    mount_path_overrides: dict[str, Path] | None = None,
    private_mount_targets: BubblewrapMountTargets | None = None,
    mask_wsl_interop: bool | None = None,
    mask_wslg_distro: bool | None = None,
    seccomp_fd: int | None = None,
    daemon_socket_dirs: tuple[Path, ...] | list[Path] | None = None,
    mount_proc: bool = True,
    inherit_pid_namespace: bool = False,
    command_cwd: Path | None = None,
    sandbox_policy_cwd: Path | None = None,
    executable: str | None = None,
    home_dir: str | Path | None = None,
) -> str:
    """Build Codex-style layered mounts for a canonical filesystem policy."""
    from backend.sandbox.daemon_mounts import (
        append_daemon_socket_masks,
        daemon_socket_mask_paths,
        shared_daemon_socket_directories,
    )

    resolved = _resolved_policy(policy)
    isolated_net = not resolved.allow_network or resolved.enforce_managed_network

    # codex-rs/linux-sandbox/src/bwrap.rs:235-250, 262-300:
    # Full disk write without unreadable globs under isolated networking uses
    # the minimal full-filesystem bwrap wrapper flags.
    if resolved.full_disk_write and not resolved.unreadable_globs and isolated_net:
        args = [
            "bwrap",
            "--new-session",
            "--die-with-parent",
            "--bind",
            "/",
            "/",
            "--dev",
            "/dev",
            "--bind-try",
            "/dev/shm",
            "/dev/shm",
            "--unshare-user",
            "--unshare-ipc",
        ]
        if not inherit_pid_namespace:
            args.append("--unshare-pid")
        args.append("--unshare-net")
        if mount_proc:
            args.extend(("--proc", "/proc"))
        if seccomp_fd is not None:
            args.extend(("--seccomp", str(seccomp_fd)))
        if ready_path is not None:
            args.extend(("--bind", str(ready_path), "/dev/minicode-control-ready"))
            command = "printf ready > /dev/minicode-control-ready; " + command
        args.extend(("--cap-drop", "ALL"))
        if home_dir is not None and str(home_dir):
            args.extend(("--setenv", "HOME", str(home_dir)))
        args.extend(("--", "sh", "-c", command))
        return " ".join(_shell_quote(part) for part in args)

    should_mask_wslg = Path(WSLG_DISTRO_ROOT).exists() if mask_wslg_distro is None else bool(mask_wslg_distro)
    masked_wslg_root = Path(WSLG_DISTRO_ROOT) if should_mask_wslg else None
    if should_mask_wslg:
        # codex-rs/linux-sandbox/src/bwrap.rs:310-326: reject explicit grants,
        # policy/command cwds, and command executables pointing under WSLg's
        # duplicate distro root before constructing mounts.
        wslg_candidates: list[Path] = [
            *(path for path, access in resolved.resolved_entries if access.can_read),
            *resolved.readable_roots,
            *(wr.root for wr in resolved.writable_roots),
        ]
        if sandbox_policy_cwd is not None:
            wslg_candidates.append(Path(sandbox_policy_cwd))
        if command_cwd is not None:
            wslg_candidates.append(Path(command_cwd))
        exe_token = executable
        if exe_token is None and command:
            try:
                tokens = shlex.split(command)
            except ValueError:
                tokens = []
            if tokens:
                exe_token = tokens[0]
        if exe_token and "/" in exe_token:
            exe_path = Path(exe_token)
            if not exe_path.is_absolute():
                base_cwd = command_cwd if command_cwd is not None else sandbox_policy_cwd
                if base_cwd is not None:
                    exe_path = Path(base_cwd) / exe_path
            wslg_candidates.append(exe_path)
        for candidate in wslg_candidates:
            ensure_supported_wslg_path(candidate, alias=WSLG_DISTRO_ROOT)

    resolved_daemon_dirs: list[Path] = []
    seen_daemon_dirs: set[str] = set()
    raw_daemon_dirs = (
        tuple(daemon_socket_dirs)
        if daemon_socket_dirs is not None
        else tuple(d for d in shared_daemon_socket_directories() if d.exists())
    )
    for raw_daemon_dir in raw_daemon_dirs:
        if sys.platform == "linux" and raw_daemon_dir.exists() and Path("/proc/self/mountinfo").exists():
            try:
                expanded_dirs = daemon_socket_mask_paths(raw_daemon_dir, masked_root=masked_wslg_root)
            except PermissionError as exc:
                raise SandboxUnavailableError(str(exc)) from exc
            except OSError as exc:
                raise SandboxUnavailableError(str(exc)) from exc
        else:
            expanded_dirs = [raw_daemon_dir]
        for candidate_dir in expanded_dirs:
            key = str(candidate_dir)
            if key not in seen_daemon_dirs:
                seen_daemon_dirs.add(key)
                resolved_daemon_dirs.append(candidate_dir)

    args = [
        "bwrap",
        "--new-session",
        "--die-with-parent",
    ]

    if resolved.root_read_baseline:
        args.extend(("--ro-bind", "/", "/"))
        try:
            append_daemon_socket_masks(args, Path("/"), resolved_daemon_dirs)
        except PermissionError as exc:
            raise SandboxUnavailableError(str(exc)) from exc
    else:
        args.extend(("--tmpfs", "/"))
        if resolved.include_platform_defaults:
            for raw_path in (
                "/usr",
                "/bin",
                "/sbin",
                "/lib",
                "/lib64",
                "/etc",
                "/nix/store",
                "/run/current-system/sw",
            ):
                if Path(raw_path).exists():
                    args.extend(("--ro-bind", raw_path, raw_path))
                    try:
                        append_daemon_socket_masks(args, Path(raw_path), resolved_daemon_dirs)
                    except PermissionError as exc:
                        raise SandboxUnavailableError(str(exc)) from exc
            if inherit_pid_namespace and Path("/proc").exists():
                # codex-rs/linux-sandbox/src/bwrap.rs:479-484
                args.extend(("--ro-bind", "/proc", "/proc"))

    # Recreate a minimal runtime after the root baseline. Later, increasingly
    # specific path mounts implement Codex's "most specific entry wins" rule.
    args.extend(("--dev", "/dev", "--bind-try", "/dev/shm", "/dev/shm"))
    denied_roots = [
        path.expanduser().absolute()
        for path, access in _resolved_path_events(resolved)
        if access is FileSystemAccessMode.DENY
    ]
    for path, access in _resolved_path_events(resolved):
        target = _mount_event_path(path, access, mount_path_overrides)
        private_kind = private_mount_targets.masks.get(target) if private_mount_targets is not None else None
        if private_kind is not None and access is not FileSystemAccessMode.WRITE:
            if private_kind == "directory":
                args.extend(("--perms", "555" if access is FileSystemAccessMode.READ else "000",
                    "--tmpfs", str(target), "--remount-ro", str(target)))
            else:
                descriptor = private_mount_targets.bind_data_descriptor()
                if access is FileSystemAccessMode.DENY:
                    args.extend(("--perms", "000"))
                args.extend(("--ro-bind-data", str(descriptor), str(target)))
            continue
        _append_bwrap_path_event(
            args,
            target,
            access,
            denied_roots=denied_roots,
            resolved=resolved,
        )
        if access in {FileSystemAccessMode.READ, FileSystemAccessMode.WRITE} and target.exists():
            try:
                append_daemon_socket_masks(args, target, resolved_daemon_dirs)
            except PermissionError as exc:
                raise SandboxUnavailableError(str(exc)) from exc
        if private_mount_targets is not None and access is FileSystemAccessMode.WRITE and target.exists():
            registry = private_mount_targets.registry_root
            registry_mount = registry if registry.is_relative_to(target) else target if target.is_relative_to(registry) else None
            if registry_mount is not None:
                # Source applies registry protection immediately after a write
                # bind exposes it, before a later deny can hide its parent.
                registry.mkdir(parents=True, exist_ok=True)
                args.extend(("--ro-bind", str(registry_mount), str(registry_mount)))
                try:
                    append_daemon_socket_masks(args, registry_mount, resolved_daemon_dirs)
                except PermissionError as exc:
                    raise SandboxUnavailableError(str(exc)) from exc

    # Mask WSL interop sockets (/run/WSL) and WSLg duplicate distro root (/mnt/wslg/distro)
    # after all filesystem binds so processes inside bwrap cannot bypass filesystem isolation.
    should_mask_wsl = Path("/run/WSL").exists() if mask_wsl_interop is None else bool(mask_wsl_interop)
    if should_mask_wsl:
        args.extend(("--tmpfs", "/run/WSL"))
    if should_mask_wslg:
        args.extend(("--perms", "000", "--tmpfs", WSLG_DISTRO_ROOT, "--remount-ro", WSLG_DISTRO_ROOT))
    if (should_mask_wsl or should_mask_wslg) and not mount_proc:
        # codex-rs/linux-sandbox/src/bwrap.rs:344-349: without a fresh procfs,
        # hide host procfs so process root links cannot bypass masked WSL views.
        args.extend(("--tmpfs", "/proc"))

    # codex-rs/linux-sandbox/src/bwrap.rs:354-366: no --unshare-uts.
    args.append("--unshare-user")
    if not inherit_pid_namespace:
        args.append("--unshare-pid")
    args.append("--unshare-ipc")
    if isolated_net:
        args.append("--unshare-net")
    if mount_proc:
        args.extend(("--proc", "/proc"))
    if command_cwd is not None:
        # codex-rs/linux-sandbox/src/bwrap.rs:367-374, 1071-1075
        logical_cwd = Path(command_cwd)
        try:
            canonical_cwd = logical_cwd.resolve(strict=True)
        except OSError:
            canonical_cwd = logical_cwd
        if canonical_cwd != logical_cwd:
            args.extend(("--chdir", str(canonical_cwd)))

    if ready_path is not None:
        args.extend(("--bind", str(ready_path), "/dev/minicode-control-ready"))
        command = "printf ready > /dev/minicode-control-ready; " + command

    if seccomp_fd is not None:
        args.extend(("--seccomp", str(seccomp_fd)))
    args.extend(("--cap-drop", "ALL"))
    if home_dir is not None and str(home_dir):
        args.extend(("--setenv", "HOME", str(home_dir)))
    args.extend(("--", "sh", "-c", command))
    return " ".join(_shell_quote(part) for part in args)


_MACOS_TOP_LEVEL_SYSTEM_ALIASES = frozenset({"tmp", "var", "etc"})
# codex-rs/sandboxing/src/seatbelt_scratch.rs:36-40
_MACOS_SEATBELT_SCRATCH_PATHS: tuple[Path, ...] = (
    Path("/private/tmp"),
    Path("/private/var/tmp"),
)


class MacosSeatbeltProfile(str, Enum):
    """Codex ``MacosSeatbeltProfile`` variants (codex-rs/sandboxing/src/seatbelt.rs:34-39)."""

    PROCESS = "Process"
    PROCESS_WITH_INHERITED_TERMINAL = "ProcessWithInheritedTerminal"
    FILE_SYSTEM_HELPER = "FileSystemHelper"


def _macos_tiocsti_ioctl_command() -> int:
    if sys.platform == "darwin":
        import termios

        return int(termios.TIOCSTI)
    # macOS <sys/ttycom.h>: _IOW('t', 114, char) == 0x80017472 (2147578994).
    return 0x80017472


def _normalize_top_level_system_alias(path: Path) -> Path:
    raw = path.expanduser().absolute()
    if len(raw.parts) >= 2 and raw.parts[0] == "/" and raw.parts[1] in _MACOS_TOP_LEVEL_SYSTEM_ALIASES:
        return Path("/private") / Path(*raw.parts[1:])
    return raw


def _seatbelt_nested_symlink_component(path: Path) -> Path | None:
    """Return the first user-controllable symlink component, matching Codex `nested_symlink_component`.

    Exempts macOS top-level system aliases (`/tmp`, `/var`, `/etc`).
    """
    raw = path.expanduser().absolute()
    if len(raw.parts) <= 1:
        return None
    current = Path(raw.parts[0])
    for index, part in enumerate(raw.parts[1:], start=1):
        current = current / part
        if index == 1 and current.parent == Path("/") and part in _MACOS_TOP_LEVEL_SYSTEM_ALIASES:
            continue
        try:
            if current.is_symlink():
                return current
        except OSError:
            continue
    return None


def _seatbelt_profile(
    policy: ResolvedSandboxPolicy | SandboxPolicy,
    *,
    daemon_socket_dirs: tuple[Path, ...] | list[Path] | None = None,
    profile: MacosSeatbeltProfile = MacosSeatbeltProfile.PROCESS,
) -> str:
    resolved = _resolved_policy(policy)

    # Reject user-controllable nested symlinks on writable roots only (matching
    # codex-rs/sandboxing/src/seatbelt.rs:422-442). Excluded read_only_subpaths
    # and unreadable_roots emit dual logical + resolved deny rules below
    # (seatbelt.rs:528-557,892-960).
    for root in resolved.writable_roots:
        symlink_component = _seatbelt_nested_symlink_component(root.root)
        if symlink_component is not None:
            raise SandboxUnavailableError(
                f"Cannot enforce macOS Seatbelt sandbox for {root.root} because it crosses nested symlink {symlink_component}"
            )

    def literal(path: Path) -> str:
        return str(path).replace("\\", "\\\\").replace('"', '\\"')

    def filters_for(path: Path, *, directory: bool | None = None) -> str:
        escaped = literal(path)
        if directory is False or (directory is None and path.is_file()):
            return f'(literal "{escaped}")'
        # Seatbelt's `subpath` excludes the directory inode itself. Pair it
        # with `literal` so rename/unlink/replace cannot bypass a directory
        # carveout, matching Codex's macOS profile generation.
        return f'(literal "{escaped}") (subpath "{escaped}")'

    def _path_variants(path: Path) -> tuple[Path, ...]:
        logical = _normalize_top_level_system_alias(path)
        variants: list[Path] = [logical]
        try:
            canon = logical.resolve(strict=False)
            if canon != logical:
                variants.append(canon)
        except OSError:
            pass
        return tuple(variants)

    def _collect_protected_ancestors(root_path: Path, protected_path: Path, out: set[Path]) -> None:
        root_variants = _path_variants(root_path)
        for candidate in _path_variants(protected_path):
            for ancestor in candidate.parents:
                if any(ancestor == rv or ancestor.is_relative_to(rv) for rv in root_variants):
                    out.add(ancestor)
                else:
                    break

    def _is_strict_ancestor(parent: Path, child: Path) -> bool:
        return any(
            cv != pv and cv.is_relative_to(pv)
            for pv in _path_variants(parent)
            for cv in _path_variants(child)
        )

    def _has_nested_reopen() -> bool:
        for denied in resolved.unreadable_roots:
            if any(
                _is_strict_ancestor(denied, candidate)
                for candidate in (
                    *resolved.readable_roots,
                    *(root.root for root in resolved.writable_roots),
                )
            ):
                return True
        for writable in resolved.writable_roots:
            if any(
                _is_strict_ancestor(readonly, other.root)
                for readonly in writable.read_only_subpaths
                for other in resolved.writable_roots
            ):
                return True
        return False

    def _build_access_policy(
        action: str,
        access_roots: list[tuple[Path, tuple[Path, ...], tuple[str, ...]]],
    ) -> list[str]:
        """Build upstream-style ``(allow <action> (require-all ... (require-not ...)))`` rules.

        Mirrors ``codex-rs/sandboxing/src/seatbelt.rs:475-577`` so an excluded
        ancestor never overrides a narrower child ``READ``/``WRITE`` grant.
        """
        components: list[str] = []
        for root_path, excluded_paths, metadata_names in access_roots:
            root_filters = (
                ['(subpath "/")']
                if root_path == Path("/")
                else (
                    [f'(literal "{literal(root_path)}")']
                    if root_path.is_file()
                    else [
                        f'(literal "{literal(root_path)}")',
                        f'(subpath "{literal(root_path)}")',
                    ]
                )
            )
            require_not: list[str] = []
            seen_excluded: set[Path] = set()
            for excluded in excluded_paths:
                for variant in _path_variants(excluded):
                    if variant in seen_excluded:
                        continue
                    seen_excluded.add(variant)
                    escaped_excl = literal(variant)
                    require_not.append(f'(require-not (literal "{escaped_excl}"))')
                    require_not.append(f'(require-not (subpath "{escaped_excl}"))')
            root_str = str(root_path).rstrip("/") or "/"
            escaped_root_re = re.escape(root_str).replace('"', '\\"')
            for name in metadata_names:
                escaped_name_re = re.escape(name).replace('"', '\\"')
                if root_str == "/":
                    require_not.append(
                        f'(require-not (regex #"^/{escaped_name_re}(/.*)?$"))'
                    )
                else:
                    require_not.append(
                        f'(require-not (regex #"^{escaped_root_re}/{escaped_name_re}(/.*)?$"))'
                    )
            if not require_not:
                components.extend(root_filters)
            else:
                suffix = " ".join(require_not)
                for rf in root_filters:
                    components.append(f"(require-all {rf} {suffix})")
        if not components:
            return []
        return [f"(allow {action}\n{' '.join(components)}\n)"]

    has_nested_reopen = _has_nested_reopen()

    include_process_defaults = (
        resolved.include_platform_defaults
        and profile in {
            MacosSeatbeltProfile.PROCESS,
            MacosSeatbeltProfile.PROCESS_WITH_INHERITED_TERMINAL,
        }
    )

    rules = ["(version 1)", "(deny default)"]
    rules.append("(allow process-exec)")
    rules.append("(allow process-fork)")
    rules.append("(allow signal (target same-sandbox))")
    rules.append("(allow process-info* (target same-sandbox))")
    rules.append("(allow ipc-posix-sem)")
    rules.append(MACOS_SEATBELT_LIBOMP_SHM_POLICY)
    rules.append(MACOS_SEATBELT_PTY_POLICY)
    rules.append('(allow file-write-data (require-all (path "/dev/null") (vnode-type CHARACTER-DEVICE)))')
    rules.append(MACOS_SEATBELT_SYSCTL_READ_ALLOWLIST)
    rules.append(MACOS_SEATBELT_SYSCTL_WRITE_ALLOWLIST)
    rules.append(MACOS_SEATBELT_IOKIT_ROOT_DOMAIN_POLICY)
    rules.append(MACOS_MACH_LOOKUP_DEFAULTS)
    if resolved.root_read_baseline and not has_nested_reopen:
        rules.append("(allow file-read*)")
    if resolved.full_disk_read:
        # codex-rs/sandboxing/src/seatbelt.rs:1011-1013 gates cfprefsd and
        # user-preference-read behind full-disk read access because
        # preferences IPC can expose data outside restricted read roots.
        rules.append(MACOS_SEATBELT_PREFERENCES_POLICY)
    elif not resolved.root_read_baseline and resolved.include_platform_defaults:
        rules.append(MACOS_READ_ONLY_PLATFORM_DEFAULTS)
    if include_process_defaults:
        # codex-rs/sandboxing/src/seatbelt.rs:841-845,1014-1016: grant
        # /Applications only to process profiles, never to FileSystemHelper.
        rules.append('(allow file-read* (subpath "/Applications"))')
    if resolved.root_write_baseline and not has_nested_reopen:
        # codex-rs/sandboxing/src/seatbelt.rs:895-898
        rules.append(r'(allow file-write* (regex #"^/"))')

    # Phase 1: Emit ALL allow rules BEFORE any deny rules so overlapping writable
    # roots can never override prior carveouts under Seatbelt's last-match-wins semantics.
    if has_nested_reopen:
        read_access_roots: list[tuple[Path, tuple[Path, ...], tuple[str, ...]]] = []
        if resolved.root_read_baseline:
            read_access_roots.append((Path("/"), resolved.unreadable_roots, ()))
        for r_root in (*resolved.readable_roots, *(wr.root for wr in resolved.writable_roots)):
            excluded = tuple(
                unreadable
                for unreadable in resolved.unreadable_roots
                if _is_strict_ancestor(r_root, unreadable)
            )
            read_access_roots.append((r_root, excluded, ()))
        rules.extend(_build_access_policy("file-read*", read_access_roots))

        write_access_roots: list[tuple[Path, tuple[Path, ...], tuple[str, ...]]] = []
        if resolved.root_write_baseline:
            root_excluded: list[Path] = []
            root_metadata_names: list[str] = []
            for wr in resolved.writable_roots:
                root_excluded.extend(wr.read_only_subpaths)
                for name in wr.protected_metadata_names:
                    if wr.root == Path("/"):
                        root_metadata_names.append(name)
                    else:
                        root_excluded.append(wr.root / name)
            root_excluded.extend(resolved.unreadable_roots)
            write_access_roots.append(
                (
                    Path("/"),
                    tuple(dict.fromkeys(root_excluded)),
                    tuple(dict.fromkeys(root_metadata_names)),
                )
            )
        for wr in resolved.writable_roots:
            if resolved.root_write_baseline and wr.root == Path("/"):
                continue
            excluded = tuple(
                cand
                for cand in (*wr.read_only_subpaths, *resolved.unreadable_roots)
                if _is_strict_ancestor(wr.root, cand)
            )
            write_access_roots.append((wr.root, excluded, wr.protected_metadata_names))
        rules.extend(_build_access_policy("file-write*", write_access_roots))
    else:
        for root in resolved.readable_roots:
            rules.append(f"(allow file-read* {filters_for(root)})")
        for root in resolved.writable_roots:
            rules.append(f"(allow file-read* file-write* {filters_for(root.root)})")

    protected_ancestors: set[Path] = set()
    if include_process_defaults:
        # codex-rs/sandboxing/src/seatbelt_scratch.rs:15-80 & seatbelt.rs:841-858:
        # lower implicit process scratch access (/private/tmp, /private/var/tmp)
        # for Process / ProcessWithInheritedTerminal only (omitted for
        # FileSystemHelper), constraining writes with explicit read-only /
        # unreadable paths, project metadata, and protected metadata names.
        def _overlaps_root(candidate: Path, root_path: Path) -> bool:
            return (
                candidate == root_path
                or candidate.is_relative_to(root_path)
                or root_path.is_relative_to(candidate)
            )

        scratch_read_only: list[Path] = [
            path
            for path in resolved.readable_roots
            if resolved.resolve_access(path) is not FileSystemAccessMode.WRITE
        ]
        scratch_read_only.extend(resolved.unreadable_roots)
        for root in resolved.writable_roots:
            scratch_read_only.extend(root.read_only_subpaths)
            for name in root.protected_metadata_names:
                scratch_read_only.append(root.root / name)

        for scratch_root in _MACOS_SEATBELT_SCRATCH_PATHS:
            scratch_escaped = literal(scratch_root)
            if not resolved.root_read_baseline:
                read_parts = [f'(subpath "{scratch_escaped}")']
                seen_read_excluded: set[Path] = set()
                for unreadable in resolved.unreadable_roots:
                    for variant in _path_variants(unreadable):
                        if variant in seen_read_excluded or not _overlaps_root(variant, scratch_root):
                            continue
                        seen_read_excluded.add(variant)
                        escaped_excl = literal(variant)
                        read_parts.append(f'(require-not (literal "{escaped_excl}"))')
                        read_parts.append(f'(require-not (subpath "{escaped_excl}"))')
                if len(read_parts) == 1:
                    rules.append(f"(allow file-read* {read_parts[0]})")
                else:
                    rules.append(f"(allow file-read* (require-all {' '.join(read_parts)}))")

            if not resolved.root_write_baseline:
                protected_ancestors.add(scratch_root)
                write_parts = [f'(subpath "{scratch_escaped}")']
                seen_write_excluded: set[Path] = set()
                for excluded in scratch_read_only:
                    for variant in _path_variants(excluded):
                        if variant in seen_write_excluded or not _overlaps_root(variant, scratch_root):
                            continue
                        seen_write_excluded.add(variant)
                        escaped_excl = literal(variant)
                        write_parts.append(f'(require-not (literal "{escaped_excl}"))')
                        write_parts.append(f'(require-not (subpath "{escaped_excl}"))')
                        _collect_protected_ancestors(scratch_root, variant, protected_ancestors)
                for name in DEFAULT_PROTECTED_METADATA_NAMES:
                    if resolved.resolve_access(scratch_root / name) is FileSystemAccessMode.WRITE:
                        continue
                    escaped_root_re = re.escape(str(scratch_root)).replace('"', '\\"')
                    escaped_name_re = re.escape(name).replace('"', '\\"')
                    write_parts.append(
                        f'(require-not (regex #"^{escaped_root_re}/{escaped_name_re}(/.*)?$"))'
                    )
                if len(write_parts) == 1:
                    rules.append(f"(allow file-write* {write_parts[0]})")
                else:
                    rules.append(f"(allow file-write* (require-all {' '.join(write_parts)}))")

    # Phase 2: Emit ALL read-only carveouts, protected metadata denies, and unreadable roots.
    for root in resolved.writable_roots:
        for rv in _path_variants(root.root):
            protected_ancestors.add(rv)
        for readonly in root.read_only_subpaths:
            # codex-rs/sandboxing/src/seatbelt.rs:536-557 emits literal+subpath
            # exclusions for both the logical path and its resolved target.
            if not has_nested_reopen:
                for variant in _path_variants(readonly):
                    rules.append(f"(deny file-write* {filters_for(variant, directory=True)})")
            _collect_protected_ancestors(root.root, readonly, protected_ancestors)
        for name in root.protected_metadata_names:
            protected = root.root / name
            if not has_nested_reopen and protected not in root.read_only_subpaths:
                rules.append(
                    f"(deny file-write* {filters_for(protected, directory=_protected_metadata_target_is_directory(name))})"
                )
            _collect_protected_ancestors(root.root, protected, protected_ancestors)
    if has_nested_reopen:
        # Emit depth-ordered metadata (and platform-default-safe read) denies for
        # unreadable roots, reopening strictly nested READ/WRITE children via
        # require-all/require-not so narrower grants survive while parent metadata
        # and deeper unreadable grandchildren remain denied.
        nested_events: list[tuple[int, int, str, Path]] = []
        for unreadable in resolved.unreadable_roots:
            for variant in _path_variants(unreadable):
                nested_events.append((len(variant.parts), 2, "deny", variant))
            for root in resolved.writable_roots:
                _collect_protected_ancestors(root.root, unreadable, protected_ancestors)
            if resolved.root_write_baseline and not resolved.writable_roots:
                _collect_protected_ancestors(Path("/"), unreadable, protected_ancestors)
        for grant_root in (
            *resolved.readable_roots,
            *(wr.root for wr in resolved.writable_roots),
        ):
            if any(_is_strict_ancestor(unreadable, grant_root) for unreadable in resolved.unreadable_roots):
                norm_grant = _normalize_top_level_system_alias(grant_root)
                nested_events.append((len(norm_grant.parts), 0, "allow", norm_grant))
        seen_nested: set[tuple[str, Path]] = set()
        for _depth, _prio, kind, event_path in sorted(nested_events, key=lambda item: (item[0], item[1], str(item[3]))):
            if (kind, event_path) in seen_nested:
                continue
            seen_nested.add((kind, event_path))
            if kind == "deny":
                rules.append(
                    f"(deny file-read* file-read-metadata {filters_for(event_path, directory=True)})"
                )
            else:
                excluded = tuple(
                    unreadable
                    for unreadable in resolved.unreadable_roots
                    if _is_strict_ancestor(event_path, _normalize_top_level_system_alias(unreadable))
                )
                rules.extend(
                    _build_access_policy(
                        "file-read* file-read-metadata",
                        [(event_path, excluded, ())],
                    )
                )
    else:
        for unreadable in resolved.unreadable_roots:
            # codex-rs/sandboxing/src/seatbelt.rs:528-557,892-960: emit dual
            # logical + resolved literal/subpath denies and protect ancestors.
            for variant in _path_variants(unreadable):
                rules.append(
                    f"(deny file-read* file-read-metadata file-write* {filters_for(variant, directory=True)})"
                )
            for root in resolved.writable_roots:
                _collect_protected_ancestors(root.root, unreadable, protected_ancestors)
            if resolved.root_write_baseline and not resolved.writable_roots:
                _collect_protected_ancestors(Path("/"), unreadable, protected_ancestors)

    glob_ancestor_deny_rules: list[str] = []
    for pattern in resolved.unreadable_globs:
        patterns = {pattern}
        canonical = _canonicalized_glob_static_prefix(pattern)
        if canonical:
            patterns.add(canonical)
        for candidate in sorted(patterns):
            global_literal_basename = (
                candidate.startswith("/**/")
                and candidate[4:] not in {"", ".", ".."}
                and not any(ch in candidate[4:] for ch in "/*?[]{}\\")
            )
            regex = _seatbelt_regex_for_unreadable_glob(candidate)
            if global_literal_basename and regex.endswith("$"):
                regex = regex[:-1] + "(/.*)?$"
            escaped_regex = regex.replace('"', '\\"')
            rules.append(f'(deny file-read* file-read-metadata file-write* (regex #"{escaped_regex}"))')
            if global_literal_basename:
                continue
            for ancestor in Path(candidate).parents:
                ancestor_str = str(ancestor)
                if not ancestor_str or ancestor_str == ".":
                    continue
                ancestor_regex = _seatbelt_regex_for_unreadable_glob(ancestor_str, exact=True).replace('"', '\\"')
                glob_ancestor_deny_rules.append(
                    f'(deny file-write-unlink (require-all (vnode-type DIRECTORY) (regex #"{ancestor_regex}")))'
                )

    def _parse_bool_flag(network_cfg: Mapping[str, Any], *keys: str) -> bool:
        """Fail closed (`False`) when conflicting aliases disagree."""
        bool_values = [
            network_cfg[k]
            for k in keys
            if k in network_cfg and isinstance(network_cfg[k], bool)
        ]
        if bool_values:
            return all(bool_values)
        return any(bool(network_cfg.get(k)) for k in keys)

    def _has_proxy_config(network_cfg: Mapping[str, Any]) -> bool:
        """Detect explicit proxy configuration (codex-rs/sandboxing/src/seatbelt.rs:195-210)."""
        return any(
            key in network_cfg and network_cfg[key] is not None
            for key in (
                "loopbackPorts",
                "loopback_ports",
                "proxy_url",
                "proxyUrl",
                "socks_url",
                "socksUrl",
                "httpProxyPort",
                "http_proxy_port",
                "socksProxyPort",
                "socks_proxy_port",
            )
        )

    def _extract_loopback_ports(network_cfg: Mapping[str, Any]) -> list[int]:
        """Extract valid loopback proxy ports (codex-rs/sandboxing/src/seatbelt.rs:60-110)."""
        from urllib.parse import urlsplit

        default_ports = {
            "https": 443,
            "socks5": 1080,
            "socks5h": 1080,
            "socks4": 1080,
            "socks4a": 1080,
        }
        ports: list[int] = []
        seen: set[int] = set()

        def _add_port(raw_port: Any) -> None:
            if isinstance(raw_port, bool) or raw_port is None:
                return
            try:
                port = int(raw_port)
            except (TypeError, ValueError):
                return
            if 1 <= port <= 65535 and port not in seen:
                seen.add(port)
                ports.append(port)

        for raw_port in (
            network_cfg.get("loopbackPorts")
            or network_cfg.get("loopback_ports")
            or ()
        ):
            _add_port(raw_port)
        for port_key in ("httpProxyPort", "http_proxy_port", "socksProxyPort", "socks_proxy_port"):
            if port_key in network_cfg:
                _add_port(network_cfg[port_key])
        for url_key in ("proxy_url", "proxyUrl", "socks_url", "socksUrl"):
            raw_url = str(network_cfg.get(url_key) or "").strip()
            if not raw_url:
                continue
            candidate = raw_url if "://" in raw_url else f"http://{raw_url}"
            try:
                parsed = urlsplit(candidate)
                host = (parsed.hostname or "").lower()
                port = parsed.port
            except ValueError:
                continue
            if host not in {"localhost", "127.0.0.1", "::1"}:
                continue
            if port is None:
                port = default_ports.get(parsed.scheme.lower(), 80)
            _add_port(port)
        return ports

    def _append_unix_socket_policy(network_cfg: Mapping[str, Any]) -> bool:
        """Emit upstream-aligned AF_UNIX rules (codex-rs/sandboxing/src/seatbelt.rs:265-302).

        Upstream Codex (`codex-rs/network-proxy/src/config.rs:113-116,302-316`,
        `runtime.rs:1022-1028`, `seatbelt.rs:172-186,280-289`) does NOT emit
        per-path denies under `UnixDomainSocketPolicy::AllowAll` (only daemon
        socket dirs via `seatbelt_daemon.rs:7-24`). When MiniCode's
        `unix_sockets` map carries explicit `deny` paths alongside
        `dangerouslyAllowAllUnixSockets=True`, emit explicit per-path
        `(deny network-bind ...)` / `(deny network-outbound ...)` after
        allow-all so Seatbelt's last-match-wins semantics enforce them.
        When no explicit `deny` entries exist, output matches upstream
        `seatbelt.rs:280-289` verbatim.
        """
        denied_sockets: set[str] = set()
        denied_literal_paths: list[Path] = []
        denied_variant_groups: list[tuple[Path, ...]] = []
        seen_denied_literals: set[str] = set()
        raw_allowed: list[Any] = list(
            network_cfg.get("allowUnixSockets")
            or network_cfg.get("allow_unix_sockets")
            or ()
        )
        for map_key in ("unix_sockets", "unixSockets"):
            socket_map = network_cfg.get(map_key)
            if isinstance(socket_map, Mapping):
                for sock_path, perm in socket_map.items():
                    perm_norm = str(perm or "").strip().lower()
                    if perm_norm == "deny":
                        raw_str = str(sock_path or "").strip()
                        if not raw_str:
                            continue
                        denied_sockets.add(raw_str)
                        if "\x00" in raw_str or not Path(raw_str).is_absolute():
                            logger.warning(
                                "ignoring unix_sockets deny entry in Seatbelt because it is not a NUL-free absolute path: %s",
                                raw_str,
                            )
                            continue
                        raw_path = Path(raw_str)
                        variants: list[Path] = [raw_path]
                        try:
                            resolved_path = raw_path.resolve(strict=False)
                        except OSError:
                            resolved_path = raw_path
                        if str(resolved_path) != str(raw_path):
                            denied_sockets.add(str(resolved_path))
                            variants.append(resolved_path)
                        denied_variant_groups.append(tuple(variants))
                        for variant in variants:
                            variant_key = str(variant)
                            if variant_key not in seen_denied_literals:
                                seen_denied_literals.add(variant_key)
                                denied_literal_paths.append(variant)
                    elif perm_norm == "allow":
                        raw_allowed.append(sock_path)
        if _parse_bool_flag(
            network_cfg,
            "dangerouslyAllowAllUnixSockets",
            "dangerously_allow_all_unix_sockets",
            "allowAllUnixSockets",
            "allow_all_unix_sockets",
        ):
            rules.append("(allow system-socket (socket-domain AF_UNIX))")
            rules.append("(allow network-bind (local unix-socket))")
            rules.append("(allow network-outbound (remote unix-socket))")
            for denied_path in denied_literal_paths:
                escaped_denied = literal(denied_path)
                rules.append(f'(deny network-bind (local unix-socket (literal "{escaped_denied}")))')
                rules.append(f'(deny network-outbound (remote unix-socket (literal "{escaped_denied}")))')
            return True
        normalized_sockets: list[Path] = []
        seen_sockets: set[str] = set()
        for raw_socket in raw_allowed:
            socket_str = str(raw_socket or "").strip()
            if not socket_str or "\x00" in socket_str or socket_str in denied_sockets:
                continue
            socket_path = Path(socket_str)
            # codex-rs/sandboxing/src/seatbelt.rs:212-224 ignores relative
            # entries and canonicalizes symlinks for Seatbelt matching.
            if not socket_path.is_absolute():
                logger.warning("ignoring allowUnixSockets entry because it is not absolute: %s", socket_str)
                continue
            try:
                socket_path = socket_path.resolve(strict=False)
            except OSError:
                pass
            socket_key = str(socket_path)
            if socket_key in denied_sockets or socket_key in seen_sockets:
                continue
            seen_sockets.add(socket_key)
            normalized_sockets.append(socket_path)
        if not normalized_sockets:
            return False
        # codex-rs/sandboxing/src/seatbelt.rs:283-302 grants AF_UNIX
        # system-socket and uses subpath so sockets inside approved
        # directories work (without network-inbound on unix sockets).
        rules.append("(allow system-socket (socket-domain AF_UNIX))")
        for socket_path in normalized_sockets:
            escaped_socket = literal(socket_path)
            rules.append(f'(allow network-bind (local unix-socket (subpath "{escaped_socket}")))')
            rules.append(f'(allow network-outbound (remote unix-socket (subpath "{escaped_socket}")))')
        # In Seatbelt last-match-wins semantics, emit explicit per-path denies
        # for any denied child socket contained inside an allowed parent subpath.
        emitted_restricted_denies: set[str] = set()
        for variants in denied_variant_groups:
            if not any(
                variant.is_relative_to(allowed)
                for variant in variants
                for allowed in normalized_sockets
            ):
                continue
            for variant in variants:
                variant_key = str(variant)
                if variant_key in emitted_restricted_denies:
                    continue
                emitted_restricted_denies.add(variant_key)
                escaped_denied = literal(variant)
                rules.append(f'(deny network-bind (local unix-socket (literal "{escaped_denied}")))')
                rules.append(f'(deny network-outbound (remote unix-socket (literal "{escaped_denied}")))')
        return True

    from collections.abc import Mapping

    managed_network_cfg = (
        resolved.managed_network if isinstance(resolved.managed_network, Mapping) else {}
    )
    if resolved.enforce_managed_network or (
        resolved.allow_network and _has_proxy_config(managed_network_cfg)
    ):
        seen_ports = _extract_loopback_ports(managed_network_cfg)
        for port in seen_ports:
            rules.append(f'(allow network-outbound (remote ip "localhost:{port}"))')
        allow_local_binding = _parse_bool_flag(
            managed_network_cfg, "allowLocalBinding", "allow_local_binding"
        )
        if allow_local_binding:
            # codex-rs/sandboxing/src/seatbelt.rs:314-319 allows local binding
            # on any interface while keeping inbound/outbound IP on localhost.
            rules.append('(allow network-bind (local ip "*:*"))')
            rules.append('(allow network-inbound (local ip "localhost:*"))')
            rules.append('(allow network-outbound (remote ip "localhost:*"))')
        if allow_local_binding or seen_ports:
            # codex-rs/sandboxing/src/seatbelt.rs:321-323 keeps
            # TrustEvaluationAgent out of Unix-socket-only profiles.
            rules.append(MACOS_SEATBELT_TLS_TRUST_POLICY)
        has_unix_sockets = _append_unix_socket_policy(managed_network_cfg)
        if seen_ports or allow_local_binding or has_unix_sockets:
            # Fail closed when managed network is active with no usable ports,
            # local binding, or Unix-socket grants (seatbelt.rs:338-342 intent).
            rules.append(MACOS_SEATBELT_NETWORK_POLICY)
    elif resolved.allow_network:
        # codex-rs/sandboxing/src/seatbelt.rs:354-362: full network emits
        # outbound/inbound + optional unix-socket rules instead of network*.
        rules.append("(allow network-outbound)")
        rules.append("(allow network-inbound)")
        _append_unix_socket_policy(managed_network_cfg)
        rules.append(MACOS_SEATBELT_NETWORK_POLICY)
        rules.append(MACOS_SEATBELT_TLS_TRUST_POLICY)
    else:
        # codex-rs/sandboxing/src/seatbelt.rs:310-340: offline mode with
        # explicit unix-socket access enters the restricted network branch
        # (scoped AF_UNIX + network helper policy, no IP or TLS trust policy).
        has_unix_sockets = _append_unix_socket_policy(managed_network_cfg)
        if has_unix_sockets:
            rules.append(MACOS_SEATBELT_NETWORK_POLICY)

    # Phase 3 (LAST): Keep daemon socket denies (higher priority than global
    # unix-socket allowlists), ancestor directory file-write-unlink denies, and
    # destructive fcntl denies at the very end so no broader allowance can reopen them.
    if not resolved.full_disk_write:
        from backend.sandbox.daemon_mounts import (
            seatbelt_daemon_protection_policy,
            shared_daemon_socket_directories,
        )

        protected_daemon_dirs = (
            tuple(daemon_socket_dirs)
            if daemon_socket_dirs is not None
            else shared_daemon_socket_directories()
        )
        for daemon_dir in protected_daemon_dirs:
            rules.append(seatbelt_daemon_protection_policy(daemon_dir))
    # codex-rs/sandboxing/src/seatbelt.rs:1020 explicitly denies XPC service lookups.
    rules.append('(deny mach-lookup (xpc-service-name-prefix ""))')
    for ancestor in sorted(protected_ancestors, key=str):
        escaped_ancestor = literal(ancestor)
        rules.append(
            f'(deny file-write-unlink (require-all (vnode-type DIRECTORY) (literal "{escaped_ancestor}")))'
        )
    rules.extend(dict.fromkeys(glob_ancestor_deny_rules))
    if not resolved.full_disk_write:
        # F_MAKECOMPRESSED = 80, F_TRANSFEREXTENTS = 110 (codex seatbelt.rs:1027-1029)
        rules.append("(deny system-fcntl (fcntl-command 80 110))")
    # Deny injecting input into the shell that resumes after this child. Keep the deny last.
    # (codex-rs/sandboxing/src/seatbelt.rs:1032-1037)
    if profile == MacosSeatbeltProfile.PROCESS_WITH_INHERITED_TERMINAL:
        rules.append(f"(deny file-ioctl (ioctl-command {_macos_tiocsti_ioctl_command()}))")
    return "\n".join(rules)


def _canonicalized_glob_static_prefix(pattern: str) -> str | None:
    wildcard_at = min(
        (pattern.find(token) for token in ("*", "?", "[", "]", "{", "\\") if token in pattern),
        default=-1,
    )
    if wildcard_at < 0:
        resolved_literal = str(Path(pattern).resolve(strict=False))
        return resolved_literal if resolved_literal != pattern else None
    static_prefix = pattern[:wildcard_at]
    prefix_end = len(static_prefix) - 1 if static_prefix.endswith("/") else static_prefix.rfind("/")
    if prefix_end <= 0:
        return None
    root = Path(pattern[:prefix_end]).resolve(strict=False)
    normalized = f"{root}{pattern[prefix_end:]}"
    return normalized if normalized != pattern else None


def _seatbelt_regex_for_unreadable_glob(pattern: str, *, exact: bool = False) -> str:
    regex = "^"
    saw_glob = False
    alternate_depth = 0
    index = 0
    while index < len(pattern):
        char = pattern[index]
        if char == "*":
            saw_glob = True
            if index + 1 < len(pattern) and pattern[index + 1] == "*":
                index += 2
                if index < len(pattern) and pattern[index] == "/":
                    regex += "(.*/)?"
                    index += 1
                else:
                    regex += ".*"
                continue
            regex += "[^/]*"
        elif char == "?":
            saw_glob = True
            regex += "[^/]"
        elif char == "\\":
            if index + 1 < len(pattern):
                index += 1
                regex += re.escape(pattern[index])
            else:
                regex += r"\\"
        elif char == "{":
            saw_glob = True
            alternate_depth += 1
            regex += "("
        elif char == "}" and alternate_depth > 0:
            alternate_depth -= 1
            regex += ")"
        elif char == "," and alternate_depth > 0:
            regex += "|"
        elif char == "[":
            saw_glob = True
            class_end = pattern.find("]", index + 1)
            if class_end < 0:
                regex += r"\["
            else:
                class_content = pattern[index + 1 : class_end]
                regex += "["
                if class_content.startswith("!"):
                    regex += "^"
                    class_content = class_content[1:]
                elif class_content.startswith("^"):
                    regex += r"\^"
                    class_content = class_content[1:]
                regex += class_content.replace("\\", r"\\") + "]"
                index = class_end
        elif char == "]":
            saw_glob = True
            regex += r"\]"
        else:
            regex += re.escape(char)
        index += 1
    if alternate_depth > 0:
        regex += ")" * alternate_depth
    if not exact and not saw_glob:
        regex += "(/.*)?"
    return regex + "$"


def _resolved_policy(
    policy: ResolvedSandboxPolicy | SandboxPolicy,
) -> ResolvedSandboxPolicy:
    return policy if isinstance(policy, ResolvedSandboxPolicy) else policy.resolve()


def _resolved_path_events(
    resolved: ResolvedSandboxPolicy,
) -> list[tuple[Path, FileSystemAccessMode]]:
    """Layer concrete paths from broad to narrow using Codex precedence."""

    priority = {
        FileSystemAccessMode.READ: 0,
        FileSystemAccessMode.WRITE: 1,
        FileSystemAccessMode.DENY: 2,
    }
    events: dict[str, tuple[Path, FileSystemAccessMode]] = {}

    def add(path: Path, access: FileSystemAccessMode) -> None:
        candidate = path.expanduser().absolute()
        key = os.path.normcase(str(candidate))
        previous = events.get(key)
        if previous is None or priority[access] > priority[previous[1]]:
            events[key] = (candidate, access)

    for path in resolved.readable_roots:
        add(path, FileSystemAccessMode.READ)
    for writable in resolved.writable_roots:
        add(writable.root, FileSystemAccessMode.WRITE)
        for path in writable.read_only_subpaths:
            add(path, FileSystemAccessMode.READ)
        for name in writable.protected_metadata_names:
            add(writable.root / name, FileSystemAccessMode.READ)
    for path in resolved.unreadable_roots:
        add(path, FileSystemAccessMode.DENY)
    # Expansion describes existing matches only. It is not a runtime glob
    # guard: mount/ACL backends reject these policies in preflight instead of
    # claiming that this snapshot covers later-created or renamed files.
    for pattern in resolved.unreadable_globs:
        for path in _expand_unreadable_glob(pattern, resolved.glob_scan_max_depth):
            add(path, FileSystemAccessMode.DENY)
    return sorted(
        events.values(),
        key=lambda item: (len(item[0].parts), priority[item[1]], os.path.normcase(str(item[0]))),
    )


def _effective_mount_event_path(
    path: Path,
    access: FileSystemAccessMode,
) -> Path:
    candidate = path.expanduser().absolute()
    if access is FileSystemAccessMode.WRITE or candidate.exists():
        return candidate
    return _first_missing_component(candidate) or candidate


def _mount_event_path(
    path: Path,
    access: FileSystemAccessMode,
    overrides: dict[str, Path] | None,
) -> Path:
    candidate = path.expanduser().absolute()
    if overrides:
        override = overrides.get(os.path.normcase(str(candidate)))
        if override is not None:
            return override
    return _effective_mount_event_path(candidate, access)


def _policy_path_is_writable(
    resolved: ResolvedSandboxPolicy,
    path: Path,
) -> bool:
    return resolved.resolve_access(path) is FileSystemAccessMode.WRITE


def _low_integrity_unavailable_reason(resolved: ResolvedSandboxPolicy) -> str:
    """Why the Windows low-integrity backend cannot represent this policy."""
    reason = (
        "same-user low-integrity tokens cannot isolate workspaces: "
        "a command can write to another Low-labelled workspace"
    )
    if not resolved.allow_network:
        reason += "; proxy environment variables cannot enforce network isolation against direct sockets"
    return reason


def _has_filesystem_root_write(resolved: ResolvedSandboxPolicy) -> bool:
    return resolved.root_write_baseline or any(
        writable.root == Path(writable.root.anchor or os.sep)
        for writable in resolved.writable_roots
    )


def _protected_paths_fully_isolated(resolved: ResolvedSandboxPolicy) -> bool:
    for writable in resolved.writable_roots:
        for readonly in writable.read_only_subpaths:
            if readonly.parent == writable.root and readonly.name in writable.protected_metadata_names:
                continue
            if resolved.resolve_access(readonly) is FileSystemAccessMode.WRITE:
                return False
    return True


def _protected_metadata_target_is_directory(name: str) -> bool:
    return name.casefold() in {".git", ".minicode", ".codex", ".agents", ".aws"}


def _sandbox_policy_preflight_error(resolved: ResolvedSandboxPolicy) -> str:
    if resolved.unreadable_globs:
        return (
            "This sandbox backend cannot enforce deny-read globs for files created "
            "or renamed after startup. Use concrete denied paths, or a backend "
            "with runtime pathname matching; no command was started."
        )
    try:
        events = _resolved_path_events(resolved)
    except SandboxUnavailableError as exc:
        return str(exc)
    for path, access in events:
        if access is FileSystemAccessMode.WRITE:
            continue
        writable_symlink = _first_writable_symlink_component(path, resolved)
        if writable_symlink is not None:
            return (
                f"Cannot enforce sandbox protection for {path} because it crosses "
                f"writable symlink {writable_symlink}"
            )
    return ""


def _first_writable_symlink_component(
    path: Path,
    resolved: ResolvedSandboxPolicy,
) -> Path | None:
    candidate = path.expanduser().absolute()
    current = Path(candidate.anchor or os.sep)
    try:
        relative_parts = candidate.relative_to(current).parts
    except ValueError:
        relative_parts = candidate.parts
        current = Path()
    for part in relative_parts:
        current = current / part
        try:
            is_symlink = current.is_symlink()
        except OSError:
            break
        if is_symlink and any(
            current.is_relative_to(writable.root)
            and not any(
                current.is_relative_to(readonly)
                for readonly in writable.read_only_subpaths
            )
            for writable in resolved.writable_roots
        ):
            return current
        if not current.exists() and not is_symlink:
            break
    return None


def _expand_unreadable_glob(pattern: str, max_depth: int | None) -> tuple[Path, ...]:
    if max_depth == 0:
        return ()
    search_root, relative_pattern = _split_unreadable_glob(pattern)
    if not search_root.exists():
        return ()
    if not search_root.is_dir():
        raise SandboxUnavailableError(
            f"Deny-read glob search root is not a directory: {search_root}"
        )

    # rg --files omits symlink entries. Policy expansion must retain the
    # matching lexical alias and its target, independently of installed CLIs.
    # The canonical walker also preserves component globs and depth limits
    # without following directory links into unrelated trees.
    raw_matches = _walk_unreadable_glob(search_root, relative_pattern, max_depth)

    matches: list[Path] = []
    seen: set[str] = set()
    for match in raw_matches:
        candidates = [match]
        if match.is_symlink():
            try:
                candidates.append(match.resolve(strict=True))
            except OSError as exc:
                raise SandboxUnavailableError(
                    f"Failed to resolve deny-read symlink match {match}: {exc}"
                ) from exc
        for candidate in candidates:
            key = os.path.normcase(str(candidate))
            if key in seen:
                continue
            seen.add(key)
            matches.append(candidate)
            if len(matches) > 8192:
                raise SandboxUnavailableError(
                    f"Deny-read glob matched more than 8192 paths: {pattern}"
                )
    return tuple(matches)


def _split_unreadable_glob(pattern: str) -> tuple[Path, str]:
    absolute_pattern = str(Path(pattern).expanduser().absolute())
    wildcard_at = min(
        (absolute_pattern.find(token) for token in ("*", "?", "[", "]") if token in absolute_pattern),
        default=-1,
    )
    if wildcard_at < 0:
        raise SandboxUnavailableError(f"Deny-read glob has no wildcard: {pattern}")
    static_prefix = absolute_pattern[:wildcard_at]
    separator = max(static_prefix.rfind("/"), static_prefix.rfind("\\"))
    if separator < 0:
        raise SandboxUnavailableError(
            f"Deny-read glob has no bounded search root: {pattern}"
        )
    search_root_raw = static_prefix[:separator] or Path(absolute_pattern).anchor or os.sep
    search_root = Path(search_root_raw).absolute()
    if search_root == Path(search_root.anchor or os.sep):
        raise SandboxUnavailableError(
            f"Root-level deny-read glob is too broad to enforce safely: {pattern}"
        )
    relative_pattern = absolute_pattern[separator + 1 :].replace("\\", "/")
    if not relative_pattern:
        raise SandboxUnavailableError(f"Deny-read glob is empty below {search_root}")
    return search_root, relative_pattern


def _walk_unreadable_glob(
    search_root: Path,
    pattern: str,
    max_depth: int | None,
) -> list[Path]:
    matches: list[Path] = []

    def walk(directory: Path, depth: int) -> None:
        try:
            entries = list(os.scandir(directory))
        except OSError as exc:
            raise SandboxUnavailableError(
                f"Failed to scan deny-read glob directory {directory}: {exc}"
            ) from exc
        for entry in entries:
            path = Path(entry.path)
            try:
                is_symlink = entry.is_symlink()
                is_file = entry.is_file(follow_symlinks=False)
                is_directory = entry.is_dir(follow_symlinks=False)
            except OSError as exc:
                raise SandboxUnavailableError(
                    f"Failed to inspect deny-read glob entry {path}: {exc}"
                ) from exc
            relative = path.relative_to(search_root)
            if (is_file or is_symlink) and _component_glob_match(
                pattern.split("/"),
                list(relative.parts),
            ):
                matches.append(path.absolute())
                if len(matches) > 8192:
                    raise SandboxUnavailableError(
                        f"Deny-read glob matched more than 8192 paths below {search_root}"
                    )
            if is_directory and (max_depth is None or depth < max_depth):
                walk(path, depth + 1)

    walk(search_root, 1)
    return matches


def _component_glob_match(pattern: list[str], path: list[str]) -> bool:
    if not pattern:
        return not path
    head = pattern[0]
    if head == "**":
        return _component_glob_match(pattern[1:], path) or bool(
            path and _component_glob_match(pattern, path[1:])
        )
    return bool(
        path
        and fnmatchcase(path[0], head)
        and _component_glob_match(pattern[1:], path[1:])
    )


def _first_missing_component(path: Path) -> Path | None:
    candidate = path.expanduser().absolute()
    missing: Path | None = None
    for part in (candidate, *candidate.parents):
        if part.exists():
            break
        missing = part
    return missing


def _append_bwrap_mount_target_dir_args(
    args: list[str],
    mount_target: Path,
    anchor: Path,
) -> None:
    """Recreate missing mount target parents under a masked ancestor.

    codex bwrap.rs append_mount_target_parent_dir_args: after a denied root is
    frozen with a 000-perms tmpfs, each intermediate directory between the
    masking anchor and the writable descendant is recreated with ``--dir`` so
    the subsequent ``--bind`` has a namespace target to land on.
    """
    mount_target_dir = mount_target if mount_target.is_dir() else mount_target.parent
    intermediate: list[Path] = []
    for part in (mount_target_dir, *mount_target_dir.parents):
        if part == anchor:
            break
        intermediate.append(part)
    for part in reversed(intermediate):
        args.extend(("--dir", str(part)))


def _deepest_masking_anchor(candidate: Path, denied_roots: list[Path] | None) -> Path | None:
    masking_anchor = None
    for denied in denied_roots or ():
        if denied != candidate and candidate.is_relative_to(denied):
            if masking_anchor is None or denied.is_relative_to(masking_anchor):
                masking_anchor = denied
    return masking_anchor


def _append_bwrap_path_event(
    args: list[str],
    path: Path,
    access: FileSystemAccessMode,
    *,
    denied_roots: list[Path] | None = None,
    resolved: ResolvedSandboxPolicy | None = None,
) -> None:
    candidate = path.expanduser().absolute()
    if access is FileSystemAccessMode.WRITE:
        if candidate.exists():
            masking_anchor = _deepest_masking_anchor(candidate, denied_roots)
            if masking_anchor is not None:
                _append_bwrap_mount_target_dir_args(args, candidate, masking_anchor)
            args.extend(("--bind", str(candidate), str(candidate)))
        return
    if access is FileSystemAccessMode.READ:
        if candidate.exists():
            masking_anchor = _deepest_masking_anchor(candidate, denied_roots)
            if masking_anchor is not None:
                _append_bwrap_mount_target_dir_args(args, candidate, masking_anchor)
            args.extend(("--ro-bind", str(candidate), str(candidate)))
            return
        missing = _first_missing_component(candidate)
        if missing is not None and (resolved is None or _policy_path_is_writable(resolved, missing.parent)):
            args.extend(("--perms", "555", "--tmpfs", str(missing), "--remount-ro", str(missing)))
        return

    if _deepest_masking_anchor(candidate, denied_roots) is not None:
        return
    if not candidate.exists():
        missing = _first_missing_component(candidate)
        if missing is None or (resolved is not None and not _policy_path_is_writable(resolved, missing.parent)):
            return
        candidate = missing
    if candidate.is_file():
        args.extend(("--ro-bind", "/dev/null", str(candidate)))
    else:
        args.extend(("--perms", "000", "--tmpfs", str(candidate), "--remount-ro", str(candidate)))


def _nested_symlink_component(path: Path) -> Path | None:
    """Return any user-controlled symlink ancestor, keeping macOS top-level aliases (/tmp, /var, /etc) compatible."""
    current = path.expanduser().absolute()
    while True:
        try:
            if current.is_symlink() and current.parent != Path("/"):
                return current
        except OSError:
            pass
        if current == current.parent:
            break
        current = current.parent
    return None


def _seatbelt_policy_supported(resolved: ResolvedSandboxPolicy) -> bool:
    """Seatbelt rejects nested symlink writable roots."""

    for writable in resolved.writable_roots:
        if _nested_symlink_component(writable.root) is not None:
            return False
    return True
