"""Actual local executor services under MiniCode's existing OS sandbox owner."""
from __future__ import annotations

import asyncio
from collections import OrderedDict, deque
from collections.abc import Mapping
from copy import deepcopy
from dataclasses import dataclass, field, replace
import json
import logging
import os
from pathlib import Path
import shlex
import signal as os_signal
import secrets
import subprocess
import sys
import tempfile
import time
from typing import Any
from uuid import uuid4

from backend.async_cleanup import to_thread_cancel_safe
from backend.environments.errors import ExecutorClosed, ExecutorProtocolError
from backend.environments.events import ProcessEventLog
from backend.environments.process import ProcessOutputChunk, ProcessRead
from backend.network.credential_broker import (
    PROXY_ACTIVE_ENV_KEY,
    PROXY_ENV_KEYS,
    is_managed_proxy_env_var,
    strip_managed_proxy_env,
)
from backend.network.policy import NetworkExecutionPolicy
from backend.sandbox import SandboxRunner
from backend.sandbox.runner import SandboxUnavailableError
from backend.subprocesses import signal_process_group
from backend.runtime_env import default_user_shell
from backend.terminal.pty_process import spawn_pty
from backend.workspace.executor_local_fs import LocalExecutorFileSystem
from backend.workspace.executor_local_policy import local_path, local_sandbox_policy
from backend.workspace.executor_paths import ExecutorPath

logger = logging.getLogger(__name__)

_SOURCE_DENIAL_TEXT = ("operation not permitted", "permission denied", "read-only file system",
    "seccomp", "sandbox", "landlock", "failed to write file")

# ShellSnapshotV2 limits and constants (1:1 with `codex-rs/exec-server/src/shell_snapshot.rs`).
MAX_CACHED_SNAPSHOTS = 16
MAX_SNAPSHOT_BYTES = 512 * 1024
MAX_FILE_SNAPSHOT_BYTES = 4 * 1024 * 1024
MAX_SNAPSHOT_CAPTURE_BYTES = 8 * MAX_SNAPSHOT_BYTES
MAX_FILE_SNAPSHOT_CAPTURE_BYTES = 8 * 1024 * 1024
MAX_SNAPSHOT_ENV_VALUE_BYTES = 60 * 1024
MAX_SNAPSHOT_SCOPE_BYTES = 256
SNAPSHOT_TIMEOUT_SECONDS = 10.0
SNAPSHOT_RETRY_BACKOFF_SECONDS = 1.0
MAX_SNAPSHOT_ATTEMPTS = 3

SNAPSHOT_SOURCE_MARKER = "CODEX_SNAPSHOT_SOURCE"
SNAPSHOT_ENV_SECTION_MARKER = "__CODEX_SNAPSHOT_ENV_START__"
SNAPSHOT_STATE_SECTION_MARKER = "__CODEX_SNAPSHOT_STATE_START__"
SNAPSHOT_STATE_ENV_PREFIX = "__CODEX_SHELL_SNAPSHOT_STATE_"
SNAPSHOT_BROKERED_VALUE_ENV_PREFIX = "__CODEX_SHELL_SNAPSHOT_BROKERED_"
SNAPSHOT_BROKERED_UNSET_ENV_PREFIX = "__CODEX_SHELL_SNAPSHOT_UNSET_"
SNAPSHOT_CONFIGURED_VALUE_PREFIX = "__CODEX_SHELL_SNAPSHOT_CONFIGURED_"
CREDENTIAL_MASKING_FALLBACK_WARNING = (
    "Credential masking is unavailable for this shell snapshot; running with unmasked credentials."
)
_SUPPORTED_SNAPSHOT_SHELLS = frozenset({"bash", "zsh", "sh"})
_LEGACY_PROXY_ACTIVE_ENV_KEYS = frozenset({
    "CODEX_PROXY_ACTIVE",
    "MINICODE_PROXY_ACTIVE",
})
_NON_INHERITABLE_SNAPSHOT_ENV = frozenset({
    "PWD",
    "OLDPWD",
    "SHLVL",
    "_",
    "CODEX_THREAD_ID",
    "CODEX_TOOL_CALL_ID",
    *_LEGACY_PROXY_ACTIVE_ENV_KEYS,
})
_MANAGED_PROXY_ENV_KEYS = frozenset({
    *PROXY_ENV_KEYS,
    *_LEGACY_PROXY_ACTIVE_ENV_KEYS,
})


@dataclass(frozen=True)
class _NormalizedSnapshotRequest:
    scope_id: str
    shell_name: str
    shell_path: str
    credential_failure_mode: str = "warn"


@dataclass
class _ShellSnapshot:
    prewarmed: bool
    state: str
    file_source: bool
    environment: dict[str, str]


@dataclass
class _PreparedSnapshotReplay:
    argv: list[str]
    env_updates: dict[str, str]
    replace_env: bool = False
    pass_fds: tuple[int, ...] = ()
    owned_files: list[Any] = field(default_factory=list)
    cleanup_paths: list[Path] = field(default_factory=list)
    used_cache: bool = False
    prewarmed: bool = False


@dataclass
class _CachedSnapshotEntry:
    cache_key: tuple[str, ...]
    attempts: int = 1
    retry_at: float | None = None
    snapshot: _ShellSnapshot | None = None
    failed: bool = False
    inflight: asyncio.Task[_ShellSnapshot | None] | None = None
    last_error: str | None = None


def _normalize_shell_snapshot_request(raw: Any) -> _NormalizedSnapshotRequest:
    if not isinstance(raw, Mapping):
        raise ExecutorProtocolError("shell_snapshot must be an object")
    scope_id = str(raw.get("scopeId") or raw.get("scope_id") or "").strip()
    if not scope_id or len(scope_id.encode("utf-8")) > MAX_SNAPSHOT_SCOPE_BYTES:
        raise ExecutorProtocolError(
            f"shell snapshot scope must be non-empty and at most {MAX_SNAPSHOT_SCOPE_BYTES} bytes"
        )
    shell_obj = raw.get("shell")
    if not isinstance(shell_obj, Mapping):
        raise ExecutorProtocolError("shell snapshot requires a shell object with name and path")
    shell_name = str(shell_obj.get("name") or "").strip().lower()
    shell_path = str(shell_obj.get("path") or "").strip()
    if shell_name not in _SUPPORTED_SNAPSHOT_SHELLS:
        raise ExecutorProtocolError(f"shell snapshots are unsupported for shell `{shell_name}`")
    if not shell_path:
        raise ExecutorProtocolError("shell snapshot shell path must be non-empty")
    failure_mode = str(
        raw.get("credentialMaskingFailureMode")
        or raw.get("credential_masking_failure_mode")
        or "warn"
    ).strip().lower()
    if failure_mode not in {"warn", "fail"}:
        failure_mode = "warn"
    return _NormalizedSnapshotRequest(
        scope_id=scope_id,
        shell_name=shell_name,
        shell_path=shell_path,
        credential_failure_mode=failure_mode,
    )


def _snapshot_capture_script(shell_name: str, *, probe_fd: int | None = None) -> str:
    if probe_fd is not None:
        probe_line = (
            f"if case '' in '') ;; esac 2>/dev/null </dev/fd/{probe_fd}; then "
            f"printf '\\000%s\\000%s\\000' '{SNAPSHOT_SOURCE_MARKER}' '1'; "
            f"else printf '\\000%s\\000%s\\000' '{SNAPSHOT_SOURCE_MARKER}' '0'; fi\n"
        )
    else:
        probe_line = f"printf '\\000%s\\000%s\\000' '{SNAPSHOT_SOURCE_MARKER}' '0'\n"
    if shell_name == "zsh":
        state_cmd = "builtin alias -L 2>/dev/null; builtin functions 2>/dev/null"
    elif shell_name == "bash":
        state_cmd = "builtin alias -p 2>/dev/null; builtin declare -f 2>/dev/null"
    else:
        state_cmd = "alias 2>/dev/null || true"
    env_cmd = (
        "env -0 2>/dev/null || "
        "awk 'BEGIN{for(k in ENVIRON) printf \"%s=%s%c\", k, ENVIRON[k], 0}' 2>/dev/null || true"
    )
    return (
        f"{probe_line}"
        f"printf '\\000%s\\000' '{SNAPSHOT_ENV_SECTION_MARKER}'\n"
        f"{env_cmd}\n"
        f"printf '\\000%s\\000' '{SNAPSHOT_STATE_SECTION_MARKER}'\n"
        f"{state_cmd}\n"
    )


def _parse_captured_snapshot_bytes(
    raw: bytes,
    *,
    env_policy: Mapping[str, Any] | None = None,
) -> tuple[bool, dict[str, str], str]:
    marker = f"\0{SNAPSHOT_SOURCE_MARKER}\0".encode("ascii")
    pos = raw.find(marker)
    if pos < 0:
        raise RuntimeError("missing snapshot source probe")
    after_probe = raw[pos + len(marker) :]
    if len(after_probe) < 2 or after_probe[1:2] != b"\0":
        raise RuntimeError("incomplete snapshot source probe")
    file_source = after_probe[0:1] == b"1"
    body = after_probe[2:]
    env_marker = f"\0{SNAPSHOT_ENV_SECTION_MARKER}\0".encode("ascii")
    state_marker = f"\0{SNAPSHOT_STATE_SECTION_MARKER}\0".encode("ascii")
    env_pos = body.find(env_marker)
    state_pos = body.find(state_marker)
    if env_pos < 0 or state_pos < 0 or state_pos < env_pos:
        raise RuntimeError("invalid shell snapshot capture sections")
    raw_env_bytes = body[env_pos + len(env_marker) : state_pos]
    raw_state_bytes = body[state_pos + len(state_marker) :]
    if len(raw_env_bytes) > MAX_SNAPSHOT_BYTES:
        raise RuntimeError(f"shell snapshot environment exceeds {MAX_SNAPSHOT_BYTES} bytes")
    state_limit = MAX_FILE_SNAPSHOT_BYTES if file_source else max(0, MAX_SNAPSHOT_BYTES - len(raw_env_bytes))
    if len(raw_state_bytes) > state_limit:
        raise RuntimeError(f"shell snapshot state exceeds {state_limit} bytes")
    environment: dict[str, str] = {}
    for chunk in raw_env_bytes.split(b"\0"):
        if not chunk:
            continue
        try:
            decoded = chunk.decode("utf-8")
        except UnicodeDecodeError:
            continue
        if "=" not in decoded:
            continue
        key, val = decoded.split("=", 1)
        if not key:
            continue
        if key.startswith((
            SNAPSHOT_STATE_ENV_PREFIX,
            SNAPSHOT_BROKERED_VALUE_ENV_PREFIX,
            SNAPSHOT_BROKERED_UNSET_ENV_PREFIX,
            SNAPSHOT_CONFIGURED_VALUE_PREFIX,
        )):
            continue
        environment[key] = val
    if PROXY_ACTIVE_ENV_KEY in environment or any(
        legacy_key in environment for legacy_key in _LEGACY_PROXY_ACTIVE_ENV_KEYS
    ):
        strip_managed_proxy_env(environment)
        for legacy_key in _LEGACY_PROXY_ACTIVE_ENV_KEYS:
            environment.pop(legacy_key, None)
    for blocked in _NON_INHERITABLE_SNAPSHOT_ENV:
        environment.pop(blocked, None)
    if isinstance(env_policy, Mapping):
        from backend.runtime_env import ShellEnvironmentPolicy
        from backend.tools.shell_snapshot import _apply_policy_to_mapping

        merged_policy = dict(env_policy)
        merged_policy["inherit"] = "all"
        environment = _apply_policy_to_mapping(
            environment,
            ShellEnvironmentPolicy.from_mapping(merged_policy),
            include_set_values=False,
        )
    state_text = raw_state_bytes.decode("utf-8", errors="replace")
    return file_source, environment, state_text


def _is_valid_posix_env_name(name: str) -> bool:
    if not name:
        return False
    first = name[0]
    if not (first == "_" or (first.isascii() and first.isalpha())):
        return False
    return all(ch == "_" or (ch.isascii() and ch.isalnum()) for ch in name[1:])


def _apply_credential_masking_to_snapshot(
    snapshot: _ShellSnapshot,
    *,
    credential_broker: Any,
    configured_env: Mapping[str, str],
) -> _ShellSnapshot:
    """Bind & mask brokered credentials inside a protected capture (`shell_snapshot_credentials.rs`)."""
    env = dict(snapshot.environment)
    restore_text = getattr(credential_broker, "restore_brokered_text", None)
    if callable(restore_text):
        env = {k: str(restore_text(v)) for k, v in env.items()}
    env.update({
        k: v
        for k, v in configured_env.items()
        if k not in _NON_INHERITABLE_SNAPSHOT_ENV
        and not k.startswith((
            SNAPSHOT_BROKERED_VALUE_ENV_PREFIX,
            SNAPSHOT_BROKERED_UNSET_ENV_PREFIX,
            SNAPSHOT_CONFIGURED_VALUE_PREFIX,
        ))
    })
    apply_to_env = getattr(credential_broker, "apply_to_env", None)
    if callable(apply_to_env):
        apply_to_env(env)
    handle_unmasked = getattr(credential_broker, "handle_unmasked_credentials", None)
    if callable(handle_unmasked):
        handle_unmasked(env, mode="warn")
    virtualize_text = getattr(credential_broker, "virtualize_brokered_text", None)
    state_text = snapshot.state
    if callable(virtualize_text):
        state_text = str(virtualize_text(state_text, env))
    brokered_keys_fn = getattr(credential_broker, "brokered_env_keys", None)
    brokered_keys = sorted(set(brokered_keys_fn(env) if callable(brokered_keys_fn) else ()))
    export_lines: list[str] = []
    for key in brokered_keys:
        if key in _MANAGED_PROXY_ENV_KEYS or is_managed_proxy_env_var(key, env.get(key, "")):
            continue
        if not _is_valid_posix_env_name(key):
            raise RuntimeError(f"shell snapshot cannot safely replay credential key `{key}`")
        if key in env:
            copy_key = f"{SNAPSHOT_BROKERED_VALUE_ENV_PREFIX}{key}"
            env[copy_key] = env[key]
            export_lines.append(f'\\builtin export {key}="${{{copy_key}}}" || exit 1\n')
        else:
            env[f"{SNAPSHOT_BROKERED_UNSET_ENV_PREFIX}{key}"] = "1"
            export_lines.append(f"\\builtin unset {key} || exit 1\n")
    combined_state = state_text
    if export_lines:
        combined_state = f"{state_text}\n{''.join(export_lines)}" if state_text else "".join(export_lines)
    return _ShellSnapshot(
        prewarmed=snapshot.prewarmed,
        state=combined_state,
        file_source=snapshot.file_source,
        environment=env,
    )


def _restore_credential_fallback(
    argv: list[str],
    env: dict[str, str],
    credential_broker: Any,
) -> tuple[list[str], dict[str, str]]:
    """Restore unmasked credentials and prepend stderr warning in `Warn` failure mode."""
    updated_env = dict(env)
    restore_text = getattr(credential_broker, "restore_brokered_text", None)
    if callable(restore_text):
        updated_env = {k: str(restore_text(v)) for k, v in updated_env.items()}
    restore_and_disable = getattr(credential_broker, "restore_and_disable_brokered_credentials", None)
    if callable(restore_and_disable):
        restore_and_disable(updated_env)
    logger.warning("%s", CREDENTIAL_MASKING_FALLBACK_WARNING)
    updated_argv = list(argv)
    if updated_argv:
        updated_argv[-1] = (
            f"\\builtin printf '%s\\n' '{CREDENTIAL_MASKING_FALLBACK_WARNING}' >&2\n"
            f"{updated_argv[-1]}"
        )
    return updated_argv, updated_env


def _materialize_unnamed_snapshot_file(state: str) -> Any:
    """Create an unlinked readable fd for `/dev/fd/<fd>` replay on POSIX."""
    tmp = tempfile.TemporaryFile(mode="w+b", prefix="minicode-shell-snapshot-")
    try:
        tmp.write(state.encode("utf-8"))
        tmp.flush()
        tmp.seek(0)
        os.set_inheritable(tmp.fileno(), True)
        return tmp
    except BaseException:
        tmp.close()
        raise


def _materialize_temp_snapshot_path(state: str) -> Path:
    """Create a mode-0600 temp file for non-TTY >512KiB snapshot replay."""
    fd, raw_path = tempfile.mkstemp(prefix="minicode-shell-snapshot-", suffix=".sh")
    try:
        os.chmod(raw_path, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(state)
    except BaseException:
        try:
            os.unlink(raw_path)
        except OSError:
            pass
        raise
    return Path(raw_path)


class ShellSnapshotCache:
    """In-memory 16-slot LRU ShellSnapshotV2 cache with non-blocking prewarm & retry backoff."""

    def __init__(
        self,
        *,
        max_entries: int = MAX_CACHED_SNAPSHOTS,
        max_attempts: int = MAX_SNAPSHOT_ATTEMPTS,
        retry_backoff_seconds: float = SNAPSHOT_RETRY_BACKOFF_SECONDS,
        capture_timeout_seconds: float = SNAPSHOT_TIMEOUT_SECONDS,
    ) -> None:
        self.max_entries = max(1, int(max_entries))
        self.max_attempts = max(1, int(max_attempts))
        self.retry_backoff_seconds = max(0.0, float(retry_backoff_seconds))
        self.capture_timeout_seconds = max(0.1, float(capture_timeout_seconds))
        self._entries: OrderedDict[tuple[str, ...], _CachedSnapshotEntry] = OrderedDict()
        self._lock = asyncio.Lock()
        self._prewarm_tasks: set[asyncio.Task[Any]] = set()

    @staticmethod
    def _make_cache_key(
        req: _NormalizedSnapshotRequest,
        cwd: str,
        env_policy: Mapping[str, Any] | None,
        sandbox: Mapping[str, Any] | None,
    ) -> tuple[str, ...]:
        return (
            req.scope_id,
            req.shell_name,
            req.shell_path,
            str(cwd),
            json.dumps(env_policy, sort_keys=True, ensure_ascii=True) if env_policy is not None else "",
            json.dumps(sandbox, sort_keys=True, ensure_ascii=True) if sandbox is not None else "",
        )

    def cached_count(self) -> int:
        return len(self._entries)

    async def _run_capture(
        self,
        req: _NormalizedSnapshotRequest,
        *,
        cwd: str,
        env: Mapping[str, str] | None,
        env_policy: Mapping[str, Any] | None,
        sandbox: Mapping[str, Any] | None,
        prewarmed: bool,
        credential_broker: Any = None,
    ) -> _ShellSnapshot:
        native_cwd = local_path(cwd)
        policy = local_sandbox_policy(
            dict(sandbox) if isinstance(sandbox, Mapping) else None,
            env=dict(env) if isinstance(env, Mapping) else None,
            env_policy=dict(env_policy) if isinstance(env_policy, Mapping) else None,
        )
        runner = SandboxRunner(policy)
        probe_file = None
        if os.name != "nt" and req.shell_name != "sh":
            try:
                probe_file = _materialize_unnamed_snapshot_file("")
            except OSError:
                probe_file = None
        capture_limit = MAX_FILE_SNAPSHOT_CAPTURE_BYTES if probe_file is not None else MAX_SNAPSHOT_CAPTURE_BYTES
        script = _snapshot_capture_script(
            req.shell_name,
            probe_fd=probe_file.fileno() if probe_file is not None else None,
        )
        capture_argv = [req.shell_path, "-lc", script]
        try:
            proc = await runner.spawn_interactive(
                capture_argv,
                cwd=native_cwd,
                stdin=asyncio.subprocess.DEVNULL,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.DEVNULL,
            )
            try:
                async with asyncio.timeout(self.capture_timeout_seconds):
                    chunks: list[bytes] = []
                    total = 0
                    while True:
                        block = await proc.stdout.read(64 * 1024)
                        if not block:
                            break
                        total += len(block)
                        if total > capture_limit:
                            raise RuntimeError(f"shell snapshot capture exceeds {capture_limit} bytes")
                        chunks.append(block)
                    code = await proc.wait()
            except BaseException:
                with_kill = getattr(proc, "kill", None)
                if callable(with_kill) and proc.returncode is None:
                    try:
                        with_kill()
                    except OSError:
                        pass
                try:
                    await proc.wait()
                except BaseException:
                    pass
                raise
            if code != 0:
                raise RuntimeError(f"shell snapshot capture exited with code {code}")
            file_source, captured_env, state_text = _parse_captured_snapshot_bytes(
                b"".join(chunks),
                env_policy=env_policy,
            )
            snapshot = _ShellSnapshot(
                prewarmed=prewarmed,
                state=state_text,
                file_source=file_source,
                environment=captured_env,
            )
            if credential_broker is not None:
                snapshot = _apply_credential_masking_to_snapshot(
                    snapshot,
                    credential_broker=credential_broker,
                    configured_env=dict(env or {}),
                )
            return snapshot
        finally:
            if probe_file is not None:
                try:
                    probe_file.close()
                except OSError:
                    pass
            try:
                await runner.cleanup()
            except Exception:
                pass

    def prewarm(
        self,
        shell_snapshot: Mapping[str, Any],
        *,
        cwd: str,
        sandbox: Mapping[str, Any] | None = None,
        env: Mapping[str, str] | None = None,
        env_policy: Mapping[str, Any] | None = None,
    ) -> asyncio.Task[_ShellSnapshot | None]:
        """Start non-blocking background snapshot prewarm with up to 3 backoff retries."""
        req = _normalize_shell_snapshot_request(shell_snapshot)
        cache_key = self._make_cache_key(req, cwd, env_policy, sandbox)

        async def _worker() -> _ShellSnapshot | None:
            for attempt in range(1, self.max_attempts + 1):
                try:
                    snapshot = await self._run_capture(
                        req,
                        cwd=cwd,
                        env=env,
                        env_policy=env_policy,
                        sandbox=sandbox,
                        prewarmed=True,
                    )
                    async with self._lock:
                        entry = self._entries.get(cache_key)
                        if entry is None:
                            entry = _CachedSnapshotEntry(cache_key=cache_key)
                            self._entries[cache_key] = entry
                        entry.snapshot = snapshot
                        entry.failed = False
                        entry.retry_at = None
                        entry.last_error = None
                        self._entries.move_to_end(cache_key)
                        while len(self._entries) > self.max_entries:
                            self._entries.popitem(last=False)
                    return snapshot
                except asyncio.CancelledError:
                    raise
                except Exception as exc:
                    logger.debug(
                        "Shell snapshot prewarm attempt %d/%d failed for scope %s: %s",
                        attempt,
                        self.max_attempts,
                        req.scope_id,
                        exc,
                    )
                    if attempt < self.max_attempts:
                        await asyncio.sleep(self.retry_backoff_seconds)
            return None

        task = asyncio.create_task(_worker(), name=f"shell-snapshot-prewarm:{req.scope_id}")
        self._prewarm_tasks.add(task)
        task.add_done_callback(self._prewarm_tasks.discard)
        return task

    async def prepare(
        self,
        argv: list[str],
        cwd: str,
        *,
        shell_snapshot: Mapping[str, Any] | None,
        sandbox: Mapping[str, Any] | None,
        env: Mapping[str, str] | None,
        env_policy: Mapping[str, Any] | None,
        tty: bool = False,
        credential_broker: Any = None,
    ) -> _PreparedSnapshotReplay | None:
        if shell_snapshot is None:
            return None
        req = _normalize_shell_snapshot_request(shell_snapshot)
        if len(argv) < 3 or argv[0] != req.shell_path or argv[1] != "-lc":
            return None

        protected = credential_broker is not None
        used_cache = False
        snapshot: _ShellSnapshot | None = None

        if protected:
            try:
                snapshot = await self._run_capture(
                    req,
                    cwd=cwd,
                    env=env,
                    env_policy=env_policy,
                    sandbox=sandbox,
                    prewarmed=False,
                    credential_broker=credential_broker,
                )
            except Exception as exc:
                if req.credential_failure_mode == "fail":
                    raise ExecutorProtocolError(
                        f"failed to prepare protected shell snapshot: {exc}"
                    ) from exc
                fallback_argv, fallback_env = _restore_credential_fallback(
                    argv,
                    dict(env or {}),
                    credential_broker,
                )
                return _PreparedSnapshotReplay(
                    argv=fallback_argv,
                    env_updates=fallback_env,
                    replace_env=False,
                )
        else:
            cache_key = self._make_cache_key(req, cwd, env_policy, sandbox)
            inflight_task: asyncio.Task[_ShellSnapshot | None] | None = None
            async with self._lock:
                entry = self._entries.get(cache_key)
                if entry is not None:
                    self._entries.move_to_end(cache_key)
                    if entry.snapshot is not None:
                        snapshot = entry.snapshot
                        used_cache = True
                    elif entry.inflight is not None and not entry.inflight.done():
                        inflight_task = entry.inflight
                    elif (
                        entry.failed
                        and entry.attempts < self.max_attempts
                        and entry.retry_at is not None
                        and time.monotonic() >= entry.retry_at
                    ):
                        entry.attempts += 1
                        entry.failed = False
                        entry.retry_at = None
                        inflight_task = self._start_entry_capture(
                            entry,
                            req,
                            cwd=cwd,
                            env=env,
                            env_policy=env_policy,
                            sandbox=sandbox,
                        )
                    elif entry.failed:
                        return None
                else:
                    entry = _CachedSnapshotEntry(cache_key=cache_key, attempts=1)
                    self._entries[cache_key] = entry
                    while len(self._entries) > self.max_entries:
                        self._entries.popitem(last=False)
                    inflight_task = self._start_entry_capture(
                        entry,
                        req,
                        cwd=cwd,
                        env=env,
                        env_policy=env_policy,
                        sandbox=sandbox,
                    )
            if snapshot is None and inflight_task is not None:
                snapshot = await asyncio.shield(inflight_task)

        if snapshot is None:
            return None

        return self._build_replay(
            argv,
            req=req,
            snapshot=snapshot,
            request_env=dict(env or {}),
            tty=tty,
            protected=protected,
            used_cache=used_cache,
        )

    def _start_entry_capture(
        self,
        entry: _CachedSnapshotEntry,
        req: _NormalizedSnapshotRequest,
        *,
        cwd: str,
        env: Mapping[str, str] | None,
        env_policy: Mapping[str, Any] | None,
        sandbox: Mapping[str, Any] | None,
    ) -> asyncio.Task[_ShellSnapshot | None]:
        async def _capture() -> _ShellSnapshot | None:
            try:
                captured = await self._run_capture(
                    req,
                    cwd=cwd,
                    env=env,
                    env_policy=env_policy,
                    sandbox=sandbox,
                    prewarmed=False,
                )
                entry.snapshot = captured
                entry.failed = False
                entry.retry_at = None
                entry.last_error = None
                return captured
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                entry.failed = True
                entry.last_error = str(exc)
                entry.retry_at = time.monotonic() + self.retry_backoff_seconds
                logger.warning("Failed to capture local shell snapshot (%s): %s", req.scope_id, exc)
                return None

        task = asyncio.create_task(_capture(), name=f"shell-snapshot-capture:{req.scope_id}")
        entry.inflight = task
        return task

    def _build_replay(
        self,
        argv: list[str],
        *,
        req: _NormalizedSnapshotRequest,
        snapshot: _ShellSnapshot,
        request_env: dict[str, str],
        tty: bool,
        protected: bool,
        used_cache: bool,
    ) -> _PreparedSnapshotReplay:
        env_updates = dict(snapshot.environment)
        if not protected:
            env_updates.update(request_env)
        for blocked in _NON_INHERITABLE_SNAPSHOT_ENV:
            env_updates.pop(blocked, None)

        owned_files: list[Any] = []
        pass_fds: tuple[int, ...] = ()
        cleanup_paths: list[Path] = []
        state_bytes = snapshot.state.encode("utf-8")
        use_file_replay = (
            os.name != "nt"
            and req.shell_name != "sh"
            and (snapshot.file_source or len(state_bytes) > MAX_SNAPSHOT_BYTES)
        )
        if use_file_replay and tty:
            reader = _materialize_unnamed_snapshot_file(snapshot.state)
            owned_files.append(reader)
            pass_fds = (reader.fileno(),)
            restore_cmd = f". /dev/fd/{reader.fileno()}"
        elif use_file_replay:
            temp_path = _materialize_temp_snapshot_path(snapshot.state)
            cleanup_paths.append(temp_path)
            quoted = shlex.quote(str(temp_path))
            restore_cmd = f". {quoted}; rm -f {quoted}"
        else:
            state_vars: list[str] = []
            remaining = snapshot.state
            while remaining:
                encoded = remaining.encode("utf-8")
                if len(encoded) <= MAX_SNAPSHOT_ENV_VALUE_BYTES:
                    chunk = remaining
                    remaining = ""
                else:
                    cut = encoded[:MAX_SNAPSHOT_ENV_VALUE_BYTES].decode("utf-8", errors="ignore")
                    if not cut:
                        cut = remaining[0]
                    chunk = cut
                    remaining = remaining[len(cut) :]
                var_name = f"{SNAPSHOT_STATE_ENV_PREFIX}{len(state_vars)}"
                env_updates[var_name] = chunk
                state_vars.append(var_name)
            if state_vars:
                if protected:
                    expansion = "".join(f"${{{name}:?missing shell snapshot chunk}}" for name in state_vars)
                else:
                    expansion = "".join(f"${{{name}}}" for name in state_vars)
                restore_cmd = f'eval "unset {" ".join(state_vars)}\n{expansion}"'
            else:
                restore_cmd = ":"

        if req.shell_name == "bash":
            shell_flag, startup_prefix = "-pc", "set +o privileged\n"
        elif req.shell_name == "zsh":
            shell_flag, startup_prefix = "-fc", "setopt RCS\n"
        else:
            shell_flag, startup_prefix = "-c", ""

        new_argv = list(argv)
        new_argv[1] = shell_flag
        if protected:
            new_argv[2] = (
                f"{startup_prefix}if ! {restore_cmd} >/dev/null 2>&1; then "
                f"printf 'failed to restore shell snapshot\\n' >&2; exit 1; fi\n{argv[2]}"
            )
        else:
            new_argv[2] = (
                f"{startup_prefix}if ! {restore_cmd} >/dev/null; then "
                f"printf 'failed to restore shell snapshot\\n' >&2; fi\n{argv[2]}"
            )
        return _PreparedSnapshotReplay(
            argv=new_argv,
            env_updates=env_updates,
            replace_env=protected,
            pass_fds=pass_fds,
            owned_files=owned_files,
            cleanup_paths=cleanup_paths,
            used_cache=used_cache,
            prewarmed=snapshot.prewarmed,
        )

    async def aclose(self) -> None:
        tasks = list(self._prewarm_tasks)
        for entry in self._entries.values():
            if entry.inflight is not None and not entry.inflight.done():
                tasks.append(entry.inflight)
        for task in tasks:
            task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        self._prewarm_tasks.clear()
        self._entries.clear()


def _native_uri(path: str | Path) -> str:
    return ExecutorPath.from_native(str(path), convention="windows" if os.name == "nt" else "posix").uri


def _source_sandbox_type(backend: str) -> str | None:
    return {"full-access": "none", "external-sandbox": "none", "seatbelt": "macosSeatbelt",
        "bubblewrap": "linuxSeccomp", "linux-managed-proxy": "linuxSeccomp", "windows-restricted-token": "windowsRestrictedToken",
        "windows-elevated-wfp": "windowsRestrictedToken"}.get(backend)


class LocalExecutorProcess:
    def __init__(self, owner, process_id: str, sandbox: dict | None, runner: SandboxRunner,
            *, tty: bool, pipe_stdin: bool):
        self.owner = owner
        self.process_id = process_id
        self.sandbox = deepcopy(sandbox)
        self.runner = runner
        self.tty, self.pipe_stdin = tty, pipe_stdin
        self.process = None
        self.start_task: asyncio.Task | None = None
        self.watch_task: asyncio.Task | None = None
        self.retention_task: asyncio.Task | None = None
        self.close_task: asyncio.Task | None = None
        self.events = ProcessEventLog()
        self.default_receiver = None
        self.output = deque()
        self.retained_bytes = 0
        self.next_seq = 1
        self.exited = self.closed = self.accepted = self.released = False
        self.exit_code: int | None = None
        self.failure: Exception | None = None
        self.sandbox_denied = False
        self.sandbox_type: str | None = None
        self.sandbox_backend = ""
        self.network_lease = None
        self.network_audit: list[dict] = []
        self.group_owner = None
        self._snapshot_pass_fds: tuple[int, ...] = ()
        self._snapshot_owned_files: list[Any] = []
        self._snapshot_cleanup_paths: list[Path] = []
        self.changed = asyncio.Event()
        self.exit_observed = asyncio.Event()
        self.write_lock = asyncio.Lock()
        self.write_ids = set()
        self.write_order = deque()

    def _publish(self, method: str, **payload) -> None:
        seq = self.next_seq
        self.next_seq += 1
        event = {"method": method, "processId": self.process_id, "seq": seq, **payload}
        if method == "process/output":
            chunk = ProcessOutputChunk(seq, payload["stream"], payload["chunk"])
            self.output.append(chunk)
            self.retained_bytes += len(chunk.chunk)
            while self.retained_bytes > 1024 * 1024 or len(self.output) > 50_000:
                self.retained_bytes -= len(self.output.popleft().chunk)
        self.events.publish(event)
        self.changed.set()

    async def _pump(self, stream, name: str) -> None:
        while chunk := await stream.read(64 * 1024):
            self._publish("process/output", stream=name, chunk=chunk)

    async def _watch(self) -> None:
        streams = [(self.process.stdout, "pty" if self.tty else "stdout")]
        if self.process.stderr is not None:
            streams.append((self.process.stderr, "stderr"))
        pumps = [asyncio.create_task(self._pump(stream, name), name=f"local-process-{name}-{self.process_id}")
            for stream, name in streams]
        exit_waiter = asyncio.create_task(self.exit_observed.wait(), name=f"local-process-exit-{self.process_id}")
        try:
            pending = {*pumps, exit_waiter}
            while exit_waiter in pending:
                done, pending = await asyncio.wait(pending, return_when=asyncio.FIRST_COMPLETED)
                for task in done:
                    task.result()
            code = self.process.returncode
            # codex-utils-pty::exit_code_from_status exposes Unix signals as
            # 128 + signal, rather than Python's negative return code.
            self.exit_code = 128 - code if os.name != "nt" and code < 0 else code
            self.exited = True
            if self.sandbox_type != "none":
                await asyncio.wait(pumps, timeout=0.02)
            if self.sandbox_type != "none" and self.exit_code != 0:
                text = b"".join(chunk.chunk for chunk in self.output).decode("utf-8", errors="replace").lower()
                self.sandbox_denied = any(word in text for word in _SOURCE_DENIAL_TEXT) or (
                    self.sandbox_type == "linuxSeccomp" and self.exit_code == 128 + getattr(os_signal, "SIGSYS", -1000))
            self._publish("process/exited", exitCode=self.exit_code, sandboxDenied=self.sandbox_denied)
            await asyncio.gather(*pumps)
            await self.process.wait()
        except Exception as error:
            self.failure = error
            self.events.publish({"method": "process/failed", "error": str(error)})
            self.changed.set()
            await self._terminate_owned_tree()
            await asyncio.gather(*pumps, return_exceptions=True)
            await self.process.wait()
            raise
        finally:
            exit_waiter.cancel()
            await asyncio.gather(exit_waiter, return_exceptions=True)
            if self.process.stdin is not None:
                self.process.stdin.close()
                try:
                    await self.process.stdin.wait_closed()
                except (BrokenPipeError, ConnectionResetError):
                    pass  # The exited child has already closed its pipe.
            if self.process.returncode is not None and all(task.done() for task in pumps):
                self.closed = True
                self._publish("process/closed")
                self.retention_task = asyncio.create_task(self._expire(), name=f"local-process-retention-{self.process_id}")

    async def _expire(self) -> None:
        await asyncio.sleep(30)
        if self.owner.processes.get(self.process_id) is self:
            task = asyncio.create_task(self.aclose(), name=f"expired-local-process-{self.process_id}")
            self.owner.cleanup_tasks.add(task)

    def _record_sandbox_capability(self, capability) -> None:
        self.sandbox_backend = capability.backend
        self.sandbox_type = _source_sandbox_type(capability.backend)

    async def _start(self, argv: list[str], cwd: str, arg0: str | None) -> None:
        native_cwd = local_path(cwd)
        executable = list(argv)
        if arg0 is not None and os.name != "nt":
            executable = [sys.executable, "-I", "-S", str(Path(__file__).with_name("executor_process_shim.py")),
                json.dumps(argv, ensure_ascii=True), arg0]
        flags, created = None, None
        if os.name == "nt":
            import win32process
            from backend.workspace.executor_process_owner import WindowsProcessJob

            self.group_owner = WindowsProcessJob()
            flags = win32process.CREATE_SUSPENDED | subprocess.CREATE_NEW_PROCESS_GROUP | subprocess.CREATE_NO_WINDOW
            created = self.group_owner.attach_suspended
        if self.tty:
            command = subprocess.list2cmdline(executable) if os.name == "nt" else shlex.join(executable)
            wrapped, _capability = self.runner.prepare_command(command, cwd=native_cwd,
                host_command=command, argv=executable, tty=True,
                on_capability=self._record_sandbox_capability)
            pass_fds = (
                tuple(self.runner._bubblewrap_mount_targets.preserved_fds)
                if self.runner._bubblewrap_mount_targets is not None
                else ()
            )
            if self._snapshot_pass_fds:
                pass_fds = (*pass_fds, *self._snapshot_pass_fds)
            try:
                self.process = await spawn_pty(wrapped, cwd=native_cwd, env=self.runner._build_env(), pass_fds=pass_fds,
                    on_exit=self.exit_observed.set, creationflags=flags, on_created=created)
                self.runner.process = self.process
                await self.runner._await_sandbox_ready(self.process, capture_startup_output=True)
            except BaseException:
                await self.runner.cleanup()
                raise
            finally:
                self._release_snapshot_fds()
        else:
            try:
                self.process = await self.runner.spawn_interactive(executable, cwd=native_cwd,
                    stdin=asyncio.subprocess.PIPE if self.pipe_stdin else asyncio.subprocess.DEVNULL,
                    creationflags=flags, on_created=created, on_exit=self.exit_observed.set,
                    on_capability=self._record_sandbox_capability)
            finally:
                self._release_snapshot_fds()
        self.accepted = True
        self.watch_task = asyncio.create_task(self._watch(), name=f"local-process-watch-{self.process_id}")

    def _release_snapshot_fds(self) -> None:
        files = list(self._snapshot_owned_files)
        self._snapshot_owned_files.clear()
        self._snapshot_pass_fds = ()
        for handle in files:
            try:
                handle.close()
            except OSError:
                pass

    def _cleanup_snapshot_paths(self) -> None:
        paths = list(self._snapshot_cleanup_paths)
        self._snapshot_cleanup_paths.clear()
        for path in paths:
            try:
                path.unlink(missing_ok=True)
            except OSError:
                pass

    async def read(self, *, after_seq: int | None = None, max_bytes: int | None = None,
            wait_ms: int | None = None) -> ProcessRead:
        after = after_seq if after_seq is not None else 0
        deadline = time.monotonic() + (wait_ms or 0) / 1000
        while True:
            if self.owner.processes.get(self.process_id) is not self:
                raise ExecutorProtocolError(f"unknown process id {self.process_id}")
            chunks, size, next_seq = [], 0, self.next_seq
            for chunk in self.output:
                if chunk.seq <= after:
                    continue
                if chunks and max_bytes is not None and size + len(chunk.chunk) > max_bytes:
                    break
                chunks.append(chunk)
                size += len(chunk.chunk)
                next_seq = chunk.seq + 1
                if max_bytes is not None and size >= max_bytes:
                    break
            if max_bytes is None:
                next_seq = self.next_seq
            if chunks or self.closed or self.failure is not None or self.exited and after < next_seq - 1 or time.monotonic() >= deadline:
                return ProcessRead(tuple(chunks), next_seq, self.exited, self.exit_code, self.closed,
                    str(self.failure) if self.failure is not None else None, self.sandbox_denied)
            self.changed.clear()
            try:
                async with asyncio.timeout(max(0, deadline - time.monotonic())):
                    await self.changed.wait()
            except TimeoutError:
                continue

    def subscribe_events(self):
        return self.events.subscribe()

    async def next_event(self) -> dict:
        if self.default_receiver is None:
            self.default_receiver = self.subscribe_events()
        return await self.default_receiver.recv()

    async def write(self, chunk: bytes, *, write_id: str | None = None) -> str:
        identity = write_id if write_id is not None else uuid4().hex
        if not identity:
            raise ValueError("writeId must not be empty")
        if self.owner.processes.get(self.process_id) is not self:
            return "unknownProcess"
        if not self.accepted:
            return "starting"
        if not (self.tty or self.pipe_stdin):
            return "stdinClosed"
        async with self.write_lock:
            if identity in self.write_ids:
                return "accepted"
            if self.process.stdin is None or self.process.stdin.is_closing():
                return "stdinClosed"
            self.process.stdin.write(chunk)
            self.write_ids.add(identity)
            self.write_order.append(identity)
            while len(self.write_order) > 4096:
                self.write_ids.remove(self.write_order.popleft())
            await self.process.stdin.drain()
        return "accepted"

    async def signal(self, signal: str = "interrupt") -> None:
        if signal != "interrupt":
            raise ValueError(f"Unknown process signal: {signal}")
        if not self.accepted or self.exited:
            return
        if self.tty:
            await self.write(b"\x03")
        elif os.name == "nt":
            self.process.send_signal(os_signal.CTRL_BREAK_EVENT)
        else:
            os.killpg(self.process.pid, os_signal.SIGINT)

    async def _terminate_owned_tree(self) -> None:
        if self.group_owner is not None:
            await self.group_owner.terminate()
        elif self.process is not None and os.name != "nt":
            signal_process_group(self.process.pid, os_signal.SIGKILL)
        elif self.process is not None and not await self.runner.terminate(self.process):
            raise RuntimeError(f"local process tree {self.process_id} did not exit")

    async def terminate(self) -> bool:
        if not self.accepted or self.exited:
            return False
        running = True
        await self._terminate_owned_tree()
        return running

    async def _close(self) -> dict:
        errors = []
        try:
            if self.start_task is not None:
                results = await asyncio.gather(asyncio.shield(self.start_task), return_exceptions=True)
                for result in results:
                    if isinstance(result, Exception):
                        self.failure = result
            try:
                # Even a closed parent can have descendants with redirected
                # stdio. Release the original tree, not a fresh PID lookup.
                await self._terminate_owned_tree()
            except Exception as error:
                errors.append(error)
            if self.watch_task is not None:
                await asyncio.gather(asyncio.shield(self.watch_task), return_exceptions=True)
            if self.group_owner is not None:
                try:
                    await self.group_owner.aclose()
                except Exception as error:
                    errors.append(error)
            if self.retention_task is not None:
                self.retention_task.cancel()
                await asyncio.gather(self.retention_task, return_exceptions=True)
            try:
                if not await self.runner.cleanup():
                    raise RuntimeError(f"local process sandbox {self.process_id} did not close")
            except Exception as error:
                errors.append(error)
            self._release_snapshot_fds()
            self._cleanup_snapshot_paths()
            if self.network_lease is not None:
                try:
                    await self.network_lease.flush_audit()
                    await self.network_lease.aclose()
                except Exception as error:
                    errors.append(error)
            if errors:
                raise ExceptionGroup(f"local process {self.process_id} did not close", errors)
            # A rejected start never creates the watcher that normally emits
            # closed. Its original job/runner/network owners have now all
            # acknowledged cleanup, even if readiness failed after spawning.
            if self.watch_task is None:
                self.closed = True
                self._publish("process/closed")
            return {"process_id": self.process_id, "closed": self.closed, "exit_code": self.exit_code,
                "failure": str(self.failure) if self.failure is not None else None}
        finally:
            self.released = True
            if self.owner.processes.get(self.process_id) is self:
                self.owner.processes.pop(self.process_id)

    async def aclose(self) -> dict:
        if self.close_task is None:
            self.close_task = asyncio.create_task(self._close(), name=f"local-process-close-{self.process_id}")
        return await asyncio.shield(self.close_task)

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_args):
        await self.aclose()


class LocalProcessBackend:
    def __init__(self):
        self.processes: dict[str, LocalExecutorProcess] = {}
        self.cleanup_tasks: set[asyncio.Task] = set()
        self.snapshot_cache = ShellSnapshotCache()
        self.closed = False

    def prewarm_shell_snapshot(
        self,
        shell_snapshot: Mapping[str, Any],
        *,
        cwd: str,
        sandbox: Mapping[str, Any] | None = None,
        env: Mapping[str, str] | None = None,
        env_policy: Mapping[str, Any] | None = None,
    ) -> asyncio.Task[Any]:
        if self.closed:
            raise ExecutorClosed("local execution environment is closed")
        return self.snapshot_cache.prewarm(
            shell_snapshot,
            cwd=cwd,
            sandbox=sandbox,
            env=env,
            env_policy=env_policy,
        )

    async def start(self, argv: list[str], cwd: str, *, sandbox: dict | None,
            env: dict[str, str] | None = None, tty: bool = False, pipe_stdin: bool = False,
            arg0: str | None = None, process_id: str | None = None, env_policy: dict | None = None,
            metadata: dict | None = None, shell_snapshot: dict | None = None,
            enforce_managed_network: bool = False, managed_network: dict | None = None,
            network_proxy: dict | None = None, process_observer=None,
            managed_network_policy: NetworkExecutionPolicy | None = None, network_decider=None,
            network_observer=None, credential_broker: Any = None) -> LocalExecutorProcess:
        if self.closed:
            raise ExecutorClosed("local execution environment is closed")
        if not argv:
            raise ValueError("process argv must not be empty")
        if managed_network is not None or network_proxy is not None or enforce_managed_network:
            raise ExecutorProtocolError("local managed network launch requires its captured native execution policy")
        launch_argv = list(argv)
        launch_env = dict(env) if isinstance(env, Mapping) else None
        prepared_snapshot: _PreparedSnapshotReplay | None = None
        if shell_snapshot is not None:
            prepared_snapshot = await self.snapshot_cache.prepare(
                launch_argv,
                cwd,
                shell_snapshot=shell_snapshot,
                sandbox=sandbox,
                env=launch_env,
                env_policy=env_policy,
                tty=tty,
                credential_broker=credential_broker,
            )
            if prepared_snapshot is not None:
                launch_argv = prepared_snapshot.argv
                if prepared_snapshot.replace_env:
                    launch_env = dict(prepared_snapshot.env_updates)
                else:
                    merged_env = dict(launch_env or {})
                    merged_env.update(prepared_snapshot.env_updates)
                    launch_env = merged_env
        policy = local_sandbox_policy(sandbox, env=launch_env, env_policy=env_policy)
        if managed_network_policy is not None:
            policy = replace(policy, enforce_managed_network=True)
            if sys.platform == "linux":
                policy = replace(policy, linux_sandbox_executable=managed_network_policy.runtime.binary)
        runner = SandboxRunner(policy)
        identity = process_id or uuid4().hex
        if identity in self.processes:
            raise ExecutorProtocolError("process handle is already registered in this executor session")
        process = LocalExecutorProcess(self, identity, sandbox, runner, tty=tty, pipe_stdin=pipe_stdin)
        if prepared_snapshot is not None:
            process._snapshot_pass_fds = prepared_snapshot.pass_fds
            process._snapshot_owned_files = list(prepared_snapshot.owned_files)
            process._snapshot_cleanup_paths = list(prepared_snapshot.cleanup_paths)
        self.processes[identity] = process
        try:
            if managed_network_policy is not None:
                capability = runner.capability(cwd=local_path(cwd))
                if not capability.available:
                    raise SandboxUnavailableError(capability.reason)
                process.network_lease = await managed_network_policy.prepare_local(dict(policy.captured_env),
                    environment_id=managed_network_policy.environment_id, execution_id=identity,
                    attribution_token=secrets.token_hex(32), decider=network_decider, observer=network_observer)
                process.network_audit = process.network_lease.network_audit
                if sys.platform == "win32":
                    from backend.sandbox.windows_native import capture_local_network_prerequisite

                    prerequisite = await asyncio.to_thread(capture_local_network_prerequisite, process.network_lease)
                    status = await asyncio.to_thread(prerequisite.status)
                    if not status["ready"]:
                        raise SandboxUnavailableError(status["reason"])
                runner._policy = replace(policy, captured_env=process.network_lease.env,
                    managed_network=process.network_lease.sandbox_context,
                    network_proxy_restricting_sid=process.network_lease.restricting_sid)
            if process_observer is not None:
                process_observer(process)
        except BaseException:
            await process.aclose()
            raise
        process.start_task = asyncio.create_task(process._start(launch_argv, cwd, arg0), name=f"local-process-start-{identity}")
        try:
            await asyncio.shield(process.start_task)
            return process
        except asyncio.CancelledError:
            task = asyncio.create_task(process.aclose(), name=f"cancelled-local-process-start-{identity}")
            self.cleanup_tasks.add(task)
            raise
        except Exception as error:
            try:
                await process.aclose()
            except Exception as close_error:
                raise ExceptionGroup("local process startup and cleanup failed", [error, close_error]) from error
            raise

    async def close(self) -> None:
        self.closed = True
        await self.snapshot_cache.aclose()
        results = await asyncio.gather(*(process.aclose() for process in tuple(self.processes.values())),
            *tuple(self.cleanup_tasks), return_exceptions=True)
        errors = [result for result in results if isinstance(result, Exception)]
        if errors:
            raise ExceptionGroup("local process resources did not close", errors)


class LocalExecutionEnvironmentBackend:
    def __init__(self):
        self.filesystem = LocalExecutorFileSystem()
        self.process = LocalProcessBackend()
        self.close_task: asyncio.Task | None = None

    async def info(self) -> dict:
        return await to_thread_cancel_safe(self._info)

    def prewarm_shell_snapshot(
        self,
        shell_snapshot: Mapping[str, Any],
        *,
        cwd: str,
        sandbox: Mapping[str, Any] | None = None,
        env: Mapping[str, str] | None = None,
        env_policy: Mapping[str, Any] | None = None,
    ) -> asyncio.Task[Any]:
        return self.process.prewarm_shell_snapshot(
            shell_snapshot,
            cwd=cwd,
            sandbox=sandbox,
            env=env,
            env_policy=env_policy,
        )

    async def discover_capabilities_v2(
        self,
        *,
        cwd: str,
        sandbox: Mapping[str, Any] | None = None,
    ) -> dict[str, Any]:
        """Local implementation of `capabilities/discoverV2` honoring optional sandbox scope."""
        if self.process.closed:
            raise ExecutorClosed("local execution environment is closed")

        def _scan() -> dict[str, Any]:
            from backend.plugins.layout import find_plugin_manifest_path
            from backend.plugins.store import PluginStore

            target_cwd = local_path(cwd)
            plugins: list[dict[str, Any]] = []
            skills: list[dict[str, Any]] = []
            warnings: list[str] = []

            store = PluginStore()
            for record in store.list():
                if not record.active or not record.path.is_dir():
                    continue
                manifest_path = find_plugin_manifest_path(record.path)
                if manifest_path is None:
                    continue
                try:
                    contents = manifest_path.read_text(encoding="utf-8")
                except (OSError, UnicodeDecodeError) as exc:
                    warnings.append(f"failed to read manifest for {record.plugin_id}: {exc}")
                    continue
                plugins.append({
                    "id": record.plugin_id,
                    "root": _native_uri(record.path),
                    "files": {
                        "manifest": {
                            "path": _native_uri(manifest_path),
                            "contents": contents,
                        }
                    },
                })
            for skill_root in (
                target_cwd / ".minicode" / "skills",
                target_cwd / ".codex" / "skills",
                target_cwd / ".agents" / "skills",
            ):
                if not skill_root.is_dir() or skill_root.is_symlink():
                    continue
                for skill_md in sorted(skill_root.rglob("SKILL.md")):
                    if skill_md.is_symlink() or not skill_md.is_file():
                        continue
                    try:
                        text = skill_md.read_text(encoding="utf-8")
                    except (OSError, UnicodeDecodeError):
                        continue
                    skills.append({
                        "path": _native_uri(skill_md),
                        "contents": text,
                    })
            return {
                "plugins": plugins,
                "skills": skills,
                "warnings": warnings,
                "sandboxApplied": sandbox is not None,
            }

        return await to_thread_cancel_safe(_scan)

    async def environment_config_read(
        self,
        *,
        cwd: str,
        config_paths: list[list[str]] | None = None,
        requirements_paths: list[list[str]] | None = None,
    ) -> dict[str, Any]:
        """Local implementation of `environmentConfig/read` exposing local config/requirements layers."""
        if self.process.closed:
            raise ExecutorClosed("local execution environment is closed")

        def _read() -> dict[str, Any]:
            from backend.config import load_config_layer_stack

            target_cwd = local_path(cwd)
            stack = load_config_layer_stack(cwd=target_cwd)
            config_layers: list[dict[str, str]] = []
            for layer in getattr(stack, "layers", ()):
                raw_path = getattr(layer.source, "path", None)
                if raw_path and Path(raw_path).is_file() and str(raw_path).endswith(".toml"):
                    try:
                        toml_text = Path(raw_path).read_text(encoding="utf-8")
                    except (OSError, UnicodeDecodeError):
                        continue
                    config_layers.append({
                        "source": str(getattr(layer.source, "kind", "user")),
                        "toml": toml_text,
                    })
            req_layers: list[dict[str, str]] = []
            requirements = getattr(stack, "requirements", None)
            for layer in getattr(requirements, "layers", ()) if requirements is not None else ():
                raw_path = getattr(getattr(layer, "source", None), "path", None)
                if raw_path and Path(raw_path).is_file() and str(raw_path).endswith(".toml"):
                    try:
                        toml_text = Path(raw_path).read_text(encoding="utf-8")
                    except (OSError, UnicodeDecodeError):
                        continue
                    req_layers.append({
                        "source": str(getattr(getattr(layer, "source", None), "kind", "system")),
                        "toml": toml_text,
                    })
            return {
                "config": {"layers": config_layers},
                "requirements": {"layers": req_layers},
                "configPaths": list(config_paths or ()),
                "requirementsPaths": list(requirements_paths or ()),
            }

        return await to_thread_cancel_safe(_read)

    def _info(self) -> dict:
        if self.process.closed:
            raise ExecutorClosed("local execution environment is closed")
        shell = default_user_shell(native_process=True)
        temporary = []
        for key in (("TEMP", "TMP") if os.name == "nt" else ("TMPDIR",)):
            raw = os.environ.get(key)
            if raw:
                path = Path(raw)
                if not path.is_absolute() and os.name == "nt":
                    continue
                value = _native_uri(path if path.is_absolute() else Path.cwd() / path)
                if value not in temporary:
                    temporary.append(value)
        is_unix = os.name != "nt"
        is_linux = sys.platform == "linux"
        return {"shell": shell, "executorVersion": "0.0.0",
            "cwd": _native_uri(Path.cwd()), "userHomeDir": _native_uri(Path.home()),
            "platformOs": "windows" if os.name == "nt" else "macos" if sys.platform == "darwin" else sys.platform,
            "prependPathDirs": [], "temporaryDirectories": temporary, "tempDir": _native_uri(tempfile.gettempdir()),
            "capabilities": {
                "networkProxyLaunch": False,
                "capabilityDiscoverySandbox": True,
                "capabilityDiscoveryV2": True,
                "environmentConfigRead": True,
                "httpHeaderEnvVars": True,
                "sandboxedFileStreaming": True,
                "fileWriteStreaming": True,
                "shellSnapshotV2": is_unix,
                "windowsMxc": False,
                "linuxRootWritePreservesDevices": is_linux,
                "linuxApprovedRootWritePreservesRestrictions": is_linux,
            }}

    async def _close(self) -> None:
        results = await asyncio.gather(self.process.close(), self.filesystem.close(), return_exceptions=True)
        errors = [result for result in results if isinstance(result, Exception)]
        if errors:
            raise ExceptionGroup("local execution environment did not close", errors)

    async def close(self) -> None:
        if self.close_task is None:
            self.close_task = asyncio.create_task(self._close(), name="local-environment-close")
        await asyncio.shield(self.close_task)

    aclose = close
