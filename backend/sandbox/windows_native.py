"""MiniCode elevated Windows sandbox adapter.

The native helper owns the dedicated sandbox accounts, ACL setup, Job Object,
Windows Firewall rules, and persistent WFP filters. MiniCode owns only the
translation from its canonical permission profile to helper argv and the
private desktop handle that must remain alive for the child process.
"""
from __future__ import annotations

import base64
import hashlib
import ctypes
from ctypes import wintypes
from contextlib import ExitStack
from dataclasses import dataclass, replace
import json
import os
from pathlib import Path, PureWindowsPath
import secrets
import subprocess
import sys
import tempfile
from typing import Any, Iterable, Mapping

from backend.config import DATA_ROOT, PROJECT_ROOT, STATE_ROOT
from backend.runtime_env import sanitized_subprocess_env
from backend.sandbox.policy import (
    FileSystemAccessMode,
    FileSystemPath,
    FileSystemSpecialPath,
    ResolvedSandboxPolicy,
    SandboxEnforcement,
    WritableRoot,
    _dedupe_resolved_entries,
    _trusted_temp_directory_candidates,
)


_RUNNER_ENV = "MINICODE_WINDOWS_SANDBOX_EXECUTABLE"
_HOME_ENV = "MINICODE_WINDOWS_SANDBOX_HOME"
_APP_RESOURCES_ENV = "MINICODE_APP_RESOURCES_DIR"
POLICY_SCOPE_ENV = "MINICODE_WINDOWS_SANDBOX_POLICY_SCOPE"
LAUNCH_PAYLOAD_ENV_ARG = "--launch-payload-env"
LAUNCH_ENV_PREFIX = "CODEX_SANDBOX_LAUNCH_"
LAUNCH_ENV_COUNT = "CODEX_SANDBOX_LAUNCH_COUNT"
LAUNCH_ENV_BYTES = "CODEX_SANDBOX_LAUNCH_BYTES"
LAUNCH_ENV_CHUNK_BYTES = 16 * 1024
LAUNCH_ENV_MAX_BYTES = 16 * 1024 * 1024
LAUNCH_ENV_MAX_CHUNKS = LAUNCH_ENV_MAX_BYTES // (LAUNCH_ENV_CHUNK_BYTES - 3) + 1
LAUNCH_ENV_UTF16_THRESHOLD = 24_000
# Aligned with codex-rs/network-proxy/src/proxy.rs:640-680 (PROXY_ENV_KEYS)
# plus Windows sandbox proxy-port markers. Compared case-insensitively via `.upper()`.
_OFFLINE_SCRUB_ENV_KEYS = frozenset({
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "WS_PROXY",
    "WSS_PROXY",
    "FTP_PROXY",
    "YARN_HTTP_PROXY",
    "YARN_HTTPS_PROXY",
    "YARN_NO_PROXY",
    "NPM_CONFIG_HTTP_PROXY",
    "NPM_CONFIG_HTTPS_PROXY",
    "NPM_CONFIG_PROXY",
    "NPM_CONFIG_NOPROXY",
    "BUNDLE_HTTP_PROXY",
    "BUNDLE_HTTPS_PROXY",
    "BUNDLE_NO_PROXY",
    "PIP_PROXY",
    "DOCKER_HTTP_PROXY",
    "DOCKER_HTTPS_PROXY",
    "CODEX_NETWORK_PROXY_ACTIVE",
    "CODEX_NETWORK_ALLOW_LOCAL_BINDING",
    "ELECTRON_GET_USE_PROXY",
    "NODE_USE_ENV_PROXY",
    "CODEX_WINDOWS_SANDBOX_PROXY_PORTS",
    "MINICODE_WINDOWS_SANDBOX_PROXY_PORTS",
})
_PRIVATE_DESKTOP_PREFIX = "MiniCodeSandboxDesktop-"
_RUNTIME_VERSION = "minicode-windows-sandbox 0.158.0-alpha.2.1 owner-v3"
_DESKTOP_ALL_ACCESS = 0x000F01FF
_DESKTOP_PARTICIPANT_ACCESS = _DESKTOP_ALL_ACCESS & ~(
    0x00040000 | 0x00080000 | 0x00010000
)


@dataclass(frozen=True, slots=True)
class WindowsNativeRuntime:
    executable: Path
    home: Path
    offline_username: str
    online_username: str
    owner_id: str
    user_sid: str
    group: str


@dataclass(frozen=True)
class LocalNetworkPrerequisite:
    runtime: WindowsNativeRuntime
    settings: dict[str, Any]

    def status(self) -> dict[str, Any]:
        payload = {"required": True, "settings": self.settings,
            "sandbox_home": str(self.runtime.home), "sandbox_executable": str(self.runtime.executable)}
        try:
            result = subprocess.run([str(self.runtime.executable), "sandbox", "network-ready", "--codex-home",
                str(self.runtime.home), "--settings-json", _json(self.settings)], capture_output=True,
                creationflags=subprocess.CREATE_NO_WINDOW, timeout=10, check=True)
        except subprocess.CalledProcessError as error:
            return {**payload, "ready": False, "reason": error.stderr.decode("utf-8", errors="replace").strip()}
        ready = json.loads(result.stdout)["ready"]
        return {**payload, "ready": ready, "reason": "" if ready else
            "Windows managed proxy settings are not initialized; use the explicit MiniCode sandbox setup action."}


def capture_local_network_prerequisite(lease) -> LocalNetworkPrerequisite:
    runtime, reason = discover_runtime()
    if runtime is None:
        raise RuntimeError(reason)
    prerequisite = LocalNetworkPrerequisite(runtime, dict(lease.provisioning_settings))
    lease.runtime.local_prerequisite = prerequisite
    return prerequisite


def _candidate_executables() -> Iterable[Path]:
    configured = str(os.environ.get(_RUNNER_ENV) or "").strip()
    if configured:
        yield Path(configured).expanduser()
        return
    resources_dir = str(os.environ.get(_APP_RESOURCES_ENV) or "").strip()
    resources_root = Path(resources_dir) if resources_dir else PROJECT_ROOT
    yield resources_root / "windows-sandbox" / "codex.exe"
    if resources_root.resolve() == PROJECT_ROOT.resolve():
        yield PROJECT_ROOT / "desktop" / "windows-sandbox-runtime" / "codex.exe"


def pty_command(argv: list[str], *, cwd: str | Path | None, control_handles: tuple[int, int] | None = None) -> list[str]:
    executable = next((candidate.resolve() for candidate in _candidate_executables() if candidate.is_file()), None)
    if executable is None:
        from backend.sandbox.runner import SandboxUnavailableError

        raise SandboxUnavailableError("Windows PTY runtime is unavailable; build the bundled native runtime.")
    control = ["--control-handles", *(str(handle) for handle in control_handles)] if control_handles is not None else []
    return [str(executable), "--run-as-pty", *control, "--command-cwd", str(Path(cwd or Path.cwd()).resolve()), "--", *argv]


def discover_runtime() -> tuple[WindowsNativeRuntime | None, str]:
    if sys.platform != "win32":
        return None, "the native Windows sandbox is Windows-only"
    home = _runtime_home()
    secret_file = home / ".sandbox-secrets" / "sandbox_users.json"
    try:
        secrets_payload = json.loads(secret_file.read_text(encoding="utf-8"))
        offline = secrets_payload["offline"]["username"]
        online = secrets_payload["online"]["username"]
        saved_owner = secrets_payload.get("owner_id")
    except (OSError, KeyError, TypeError, ValueError, json.JSONDecodeError) as exc:
        return None, f"native sandbox account state is unavailable: {exc}"
    if not saved_owner:
        return None, "legacy native sandbox home requires its original runtime; automatic migration is not supported"
    marker_file = home / ".sandbox" / "setup_marker.json"
    if marker_file.exists():
        try:
            marker = json.loads(marker_file.read_text(encoding="utf-8"))
        except (OSError, ValueError, json.JSONDecodeError):
            # Setup writes this marker atomically after repairing ACL/WFP state.
            # A truncated marker is precisely the interrupted-repair state the
            # helper is designed to recover from; the DPAPI secrets remain the
            # account identity authority.
            return None, f"native sandbox setup at {home} is interrupted; run the setup helper"
        if not isinstance(marker, dict):
            return None, f"native sandbox setup at {home} is interrupted; run the setup helper"
        accounts = (marker.get("offline_username"), marker.get("online_username"))
        if accounts != (offline, online):
            return None, "native sandbox setup marker belongs to different accounts"
    else:
        return None, f"native sandbox setup marker is missing at {home}; run the setup helper"
    executable = next(
        (candidate.resolve() for candidate in _candidate_executables() if candidate.is_file()),
        None,
    )
    if executable is None:
        return None, f"set {_RUNNER_ENV} to a compatible Codex Windows sandbox runtime"
    runtime, reason = _inspect_current_runtime(executable, home)
    if runtime is None:
        return None, reason
    if (
        saved_owner != runtime.owner_id or marker.get("owner_id") != runtime.owner_id
        or secrets_payload.get("version") != 6 or marker.get("version") != 6
        or (offline, online) != (runtime.offline_username, runtime.online_username)
    ):
        return None, "native sandbox credential/marker receipt belongs to a different owner or version"
    return runtime, ""


def discover_restricted_runtime() -> tuple[WindowsNativeRuntime | None, str]:
    """Current-token commands need helper/home identity, not elevated accounts."""
    if sys.platform != "win32":
        return None, "the native Windows sandbox is Windows-only"
    executable = next((candidate.resolve() for candidate in _candidate_executables() if candidate.is_file()), None)
    if executable is None:
        return None, f"set {_RUNNER_ENV} to a compatible Codex Windows sandbox runtime"
    home = _runtime_home()
    # The existing native owner ABI canonicalizes an existing application home.
    # Source creates capability state at launch; this does not create setup receipts.
    home.mkdir(parents=True, exist_ok=True)
    return _inspect_current_runtime(executable, home)


def _runtime_home() -> Path:
    configured_home = str(os.environ.get(_HOME_ENV) or "").strip()
    return (Path(configured_home).expanduser() if configured_home else DATA_ROOT / "windows-sandbox").resolve()


def _inspect_current_runtime(executable: Path, home: Path) -> tuple[WindowsNativeRuntime | None, str]:
    try:
        identity = inspect_runtime_owner(executable, home)
    except (OSError, ValueError, KeyError, TypeError, subprocess.CalledProcessError, subprocess.TimeoutExpired) as exc:
        return None, f"native sandbox owner inspection failed: {exc}"
    sid = _current_user_sid()
    digest = hashlib.sha256(
        b"minicode.windows-sandbox.owner.v3\0" + sid.encode("ascii") + b"\0"
        + str(home).replace("\\", "/").encode("utf-8").lower()
    ).digest()
    owner_id = digest.hex()
    label = base64.b32encode(digest[:10]).decode("ascii").lower()
    expected_accounts = (f"MC{label}O", f"MC{label}N")
    group = f"MiniCodeSandboxUsers-{owner_id}"
    if (
        identity["schema"] != 3 or identity["owner_id"] != owner_id
        or identity["user_sid"] != sid
        or os.path.normcase(str(Path(identity["home"]).resolve())) != os.path.normcase(str(home))
        or (identity["offline_username"], identity["online_username"]) != expected_accounts
        or identity["group"] != group
    ):
        return None, "native sandbox runtime owner does not match the current Windows SID and canonical home"
    return WindowsNativeRuntime(executable, home, *expected_accounts, owner_id, sid, group), ""


def inspect_runtime_owner(executable: Path, home: Path) -> dict[str, Any]:
    """Read-only ABI; neither command provisions accounts nor decrypts credentials."""
    version = subprocess.run(
        [str(executable), "--version"], check=True, capture_output=True,
        text=True, encoding="utf-8", timeout=5,
    ).stdout.strip()
    if version != _RUNTIME_VERSION:
        raise ValueError(f"incompatible Windows sandbox runtime version: {version}")
    result = subprocess.run(
        [str(executable), "sandbox", "identity", "--codex-home", str(home)],
        check=True, capture_output=True, text=True, encoding="utf-8", timeout=5,
    )
    identity = json.loads(result.stdout)
    for key in ("schema", "owner_id", "user_sid", "home", "offline_username", "online_username", "group"):
        identity[key]
    Path(identity["home"])
    return identity


def _account_sid(account: str) -> str:
    import win32security

    sid, _domain, _kind = win32security.LookupAccountName(None, account)
    return win32security.ConvertSidToStringSid(sid)


def _current_user_sid() -> str:
    import win32api
    import win32con
    import win32security

    token = win32security.OpenProcessToken(win32api.GetCurrentProcess(), win32con.TOKEN_QUERY)
    sid = win32security.GetTokenInformation(token, win32security.TokenUser)[0]
    return win32security.ConvertSidToStringSid(sid)


@dataclass(slots=True)
class PrivateDesktop:
    name: str
    handle: int
    account: str

    @classmethod
    def create(cls, account: str) -> "PrivateDesktop":
        advapi = ctypes.WinDLL("advapi32", use_last_error=True)
        user32 = ctypes.WinDLL("user32", use_last_error=True)
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        convert = advapi.ConvertStringSecurityDescriptorToSecurityDescriptorW
        convert.argtypes = [
            wintypes.LPCWSTR, wintypes.DWORD, ctypes.POINTER(ctypes.c_void_p),
            ctypes.POINTER(wintypes.DWORD),
        ]
        convert.restype = wintypes.BOOL
        descriptor = ctypes.c_void_p()
        descriptor_size = wintypes.DWORD()
        sddl = (
            f"D:P(A;;0x{_DESKTOP_ALL_ACCESS:x};;;{_current_user_sid()})"
            f"(A;;0x{_DESKTOP_PARTICIPANT_ACCESS:x};;;{_account_sid(account)})"
        )
        if not convert(sddl, 1, ctypes.byref(descriptor), ctypes.byref(descriptor_size)):
            raise ctypes.WinError(ctypes.get_last_error())

        class SecurityAttributes(ctypes.Structure):
            _fields_ = [
                ("nLength", wintypes.DWORD),
                ("lpSecurityDescriptor", ctypes.c_void_p),
                ("bInheritHandle", wintypes.BOOL),
            ]

        attributes = SecurityAttributes(ctypes.sizeof(SecurityAttributes), descriptor, False)
        name = _PRIVATE_DESKTOP_PREFIX + secrets.token_hex(16)
        create = user32.CreateDesktopW
        create.argtypes = [
            wintypes.LPCWSTR, wintypes.LPCWSTR, ctypes.c_void_p, wintypes.DWORD,
            wintypes.DWORD, ctypes.POINTER(SecurityAttributes),
        ]
        create.restype = wintypes.HANDLE
        try:
            handle = create(name, None, None, 0, _DESKTOP_ALL_ACCESS, ctypes.byref(attributes))
            if not handle:
                raise ctypes.WinError(ctypes.get_last_error())
            return cls(name, int(handle), account)
        finally:
            kernel32.LocalFree(descriptor)

    def close(self) -> None:
        if self.handle:
            ctypes.WinDLL("user32", use_last_error=True).CloseDesktop(
                wintypes.HANDLE(self.handle)
            )
            self.handle = 0


def _json(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def is_launch_transport_env_key(key: str) -> bool:
    """Whether ``key`` belongs to the Codex Windows sandbox launch transport namespace."""
    return str(key or "").upper().startswith(LAUNCH_ENV_PREFIX)


def needs_launch_environment(payload: str) -> bool:
    """Mirror Codex ``launch_environment::needs_environment`` (>24,000 UTF-16 code units)."""
    return len(payload.encode("utf-16-le")) // 2 > LAUNCH_ENV_UTF16_THRESHOLD


def scrub_launch_transport_env(env: Mapping[str, str]) -> dict[str, str]:
    """Strip launcher-only transport variables so they never leak into the workload env."""
    return {
        key: value
        for key, value in env.items()
        if not is_launch_transport_env_key(key)
    }


def scrub_offline_proxy_env(env: Mapping[str, str]) -> dict[str, str]:
    """Remove host proxy overrides so Codex 127.0.0.1:9 offline blackhole cannot be bypassed."""
    return {
        key: value
        for key, value in env.items()
        if key.upper() not in _OFFLINE_SCRUB_ENV_KEYS
    }


def encode_launch_environment(payload: str) -> dict[str, str]:
    """Split a UTF-8 launch payload into bounded 16 KiB ``CODEX_SANDBOX_LAUNCH_*`` env vars."""
    if "\x00" in payload:
        raise ValueError("sandbox launch payload contains a NUL")
    raw_bytes = payload.encode("utf-8")
    total_bytes = len(raw_bytes)
    if total_bytes == 0 or total_bytes > LAUNCH_ENV_MAX_BYTES:
        raise ValueError(
            f"sandbox launch payload must contain 1..={LAUNCH_ENV_MAX_BYTES} bytes"
        )
    chunks: list[str] = []
    start = 0
    while start < total_bytes:
        end = min(start + LAUNCH_ENV_CHUNK_BYTES, total_bytes)
        while end > start and end < total_bytes and (raw_bytes[end] & 0xC0) == 0x80:
            end -= 1
        if end <= start:
            raise ValueError("sandbox launch payload chunk boundary error")
        chunks.append(raw_bytes[start:end].decode("utf-8"))
        start = end
    if len(chunks) > LAUNCH_ENV_MAX_CHUNKS:
        raise ValueError("sandbox launch payload has too many chunks")
    encoded: dict[str, str] = {
        LAUNCH_ENV_COUNT: str(len(chunks)),
        LAUNCH_ENV_BYTES: str(total_bytes),
    }
    for index, chunk in enumerate(chunks):
        encoded[f"{LAUNCH_ENV_PREFIX}{index}"] = chunk
    return encoded


def decode_launch_environment(env: Mapping[str, str]) -> str:
    """Reconstruct a payload encoded by :func:`encode_launch_environment`."""
    encoded: dict[str, str] = {}
    for key, value in env.items():
        if not is_launch_transport_env_key(key):
            continue
        upper = key.upper()
        if upper == LAUNCH_ENV_COUNT:
            canonical = LAUNCH_ENV_COUNT
        elif upper == LAUNCH_ENV_BYTES:
            canonical = LAUNCH_ENV_BYTES
        else:
            canonical = f"{LAUNCH_ENV_PREFIX}{key[len(LAUNCH_ENV_PREFIX):]}"
        if (
            len(encoded) >= LAUNCH_ENV_MAX_CHUNKS + 2
            or len(canonical) > len(LAUNCH_ENV_PREFIX) + 32
            or len(value.encode("utf-8")) > LAUNCH_ENV_CHUNK_BYTES
        ):
            raise ValueError("oversized sandbox launch environment")
        if canonical in encoded:
            raise ValueError("duplicate sandbox launch environment variables")
        encoded[canonical] = value
    if LAUNCH_ENV_COUNT not in encoded:
        raise ValueError("missing sandbox launch chunk count")
    if LAUNCH_ENV_BYTES not in encoded:
        raise ValueError("missing sandbox launch payload length")
    count = int(encoded[LAUNCH_ENV_COUNT])
    length = int(encoded[LAUNCH_ENV_BYTES])
    if not (1 <= count <= LAUNCH_ENV_MAX_CHUNKS) or length > LAUNCH_ENV_MAX_BYTES:
        raise ValueError("invalid sandbox launch payload size")
    if len(encoded) != count + 2:
        raise ValueError("unexpected sandbox launch environment variables")
    parts: list[str] = []
    seen_bytes = 0
    for index in range(count):
        chunk_key = f"{LAUNCH_ENV_PREFIX}{index}"
        if chunk_key not in encoded:
            raise ValueError("missing sandbox launch chunk")
        chunk = encoded[chunk_key]
        if not chunk:
            raise ValueError("invalid sandbox launch chunk size")
        seen_bytes += len(chunk.encode("utf-8"))
        if seen_bytes > length:
            raise ValueError("sandbox launch payload length mismatch")
        parts.append(chunk)
    if seen_bytes != length:
        raise ValueError("sandbox launch payload length mismatch")
    return "".join(parts)


def pack_wrapper_args_for_launch(args: list[str]) -> tuple[list[str], dict[str, str]]:
    """Transport oversized ``--run-as-windows-sandbox`` argv via ``--launch-payload-env``."""
    if len(args) >= 2 and args[1] == "--run-as-windows-sandbox":
        if len(args) == 3 and args[2] == LAUNCH_PAYLOAD_ENV_ARG:
            return args, {}
        payload = _json(args[2:])
        if needs_launch_environment(payload):
            return [args[0], args[1], LAUNCH_PAYLOAD_ENV_ARG], encode_launch_environment(payload)
    return args, {}


def _permission_profile(resolved: ResolvedSandboxPolicy, cwd: Path) -> dict[str, Any]:
    if resolved.enforcement is SandboxEnforcement.DISABLED:
        return {"type": "disabled"}
    if resolved.enforcement is SandboxEnforcement.EXTERNAL:
        return {
            "type": "external",
            "network": "enabled" if resolved.allow_network else "restricted",
        }
    if (
        resolved.full_disk_read
        and resolved.full_disk_write
        and not resolved.entries
        and not resolved.unreadable_roots
        and not resolved.unreadable_globs
    ):
        file_system: dict[str, Any] = {"type": "unrestricted"}
    else:
        entries: dict[str, dict[str, Any]] = {}
        # More restrictive protection always wins on exact-path conflicts: deny > read > write.
        precedence = {"write": 0, "read": 1, "deny": 2}
        for entry in resolved.entries:
            if entry.path.kind == "special":
                value = {"kind": entry.path.value.value}
                if entry.path.subpath is not None:
                    value["subpath"] = entry.path.subpath
                path = {"type": "special", "value": value}
            elif entry.path.kind == "glob_pattern":
                path = {"type": "glob_pattern", "pattern": str(entry.path.value)}
            else:
                raw = Path(entry.path.value)
                absolute = raw if raw.is_absolute() else cwd / raw
                path = {"type": "path", "path": str(absolute.resolve())}
            key = _json(path)
            if key not in entries or precedence[entry.access.value] > precedence[entries[key]["access"]]:
                entries[key] = {"path": path, "access": entry.access.value}
        file_system = {"type": "restricted", "entries": list(entries.values())}
        if resolved.glob_scan_max_depth:
            file_system["glob_scan_max_depth"] = resolved.glob_scan_max_depth
    return {
        "type": "managed",
        "file_system": file_system,
        "network": "enabled" if resolved.allow_network else "restricted",
    }


def _normalize_windows_path(path: Path) -> Path:
    if sys.platform != "win32" and PureWindowsPath(str(path)).is_absolute() and not path.is_absolute():
        return Path(os.path.normcase(str(path)))
    try:
        resolved = path.resolve(strict=False)
    except OSError:
        resolved = path
    return Path(os.path.normcase(str(resolved)))


def ordered_env_entries(env: Mapping[str, str]) -> list[tuple[str, str]]:
    """Sort and case-insensitively deduplicate Windows environment entries.

    Mirrors ``codex-rs/windows-sandbox-rs/src/process.rs:68-82`` so key
    resolution matches the serialized child environment block instead of
    dict insertion order.
    """
    items = sorted(env.items(), key=lambda pair: (pair[0].upper(), pair[0]))
    deduped: list[tuple[str, str]] = []
    for key, value in items:
        if deduped and deduped[-1][0].upper() == key.upper():
            continue
        deduped.append((key, value))
    return deduped


def _is_absolute_workload_temp_path(value: str) -> bool:
    if not value or "\x00" in value:
        return False
    if sys.platform == "win32":
        return Path(value).is_absolute()
    return Path(value).is_absolute() or PureWindowsPath(value).is_absolute()


def _concrete_workload_temp_path(value: str) -> Path:
    if sys.platform != "win32" and PureWindowsPath(value).is_absolute() and not Path(value).is_absolute():
        return Path(value)
    try:
        return Path(value).resolve(strict=False)
    except OSError:
        return Path(value)


def resolve_workload_temp_paths(
    resolved: ResolvedSandboxPolicy,
    workload_env: Mapping[str, str],
    *,
    cwd: Path | None = None,
) -> ResolvedSandboxPolicy:
    """Replace ``:tmpdir`` with absolute child-env ``TEMP``/``TMP`` and drop ``:slash_tmp``.

    Mirrors ``codex-rs/sandboxing/src/windows.rs:236-242`` and
    ``codex-rs/windows-sandbox-rs/src/resolved_permissions.rs:179-209``.
    Uses :func:`ordered_env_entries` order, never falls back to host
    ``TEMP``/``TMP``, and preserves ``access`` and ``missing_path_behavior``.
    """
    has_tmpdir = False
    has_slash_tmp = False
    for entry in resolved.entries:
        if entry.path.kind == "special":
            if entry.path.value is FileSystemSpecialPath.TMPDIR:
                has_tmpdir = True
            elif entry.path.value is FileSystemSpecialPath.SLASH_TMP:
                has_slash_tmp = True
    if not has_tmpdir and not has_slash_tmp:
        return resolved

    temp_values = [
        value
        for key, value in ordered_env_entries(workload_env)
        if key.upper() in {"TEMP", "TMP"} and _is_absolute_workload_temp_path(value)
    ]

    new_entries: list[Any] = []
    for entry in resolved.entries:
        if entry.path.kind == "special":
            if entry.path.value is FileSystemSpecialPath.TMPDIR:
                for temp_value in temp_values:
                    new_entries.append(
                        replace(entry, path=FileSystemPath.path(temp_value))
                    )
                continue
            if entry.path.value is FileSystemSpecialPath.SLASH_TMP:
                continue
        new_entries.append(entry)

    # Identify host temp paths previously injected by :tmpdir / :slash_tmp and
    # keep any path that is still explicitly covered by a non-special entry.
    stale_temp_keys: set[Path] = set()
    if has_tmpdir:
        for candidate in _trusted_temp_directory_candidates(Path(tempfile.gettempdir())):
            stale_temp_keys.add(_normalize_windows_path(candidate))
    if has_slash_tmp:
        for candidate in _trusted_temp_directory_candidates(Path("/tmp")):
            stale_temp_keys.add(_normalize_windows_path(candidate))

    kept_concrete_access: dict[Path, tuple[Path, FileSystemAccessMode]] = {}
    access_rank = {
        FileSystemAccessMode.WRITE: 0,
        FileSystemAccessMode.READ: 1,
        FileSystemAccessMode.DENY: 2,
    }
    for entry in new_entries:
        if entry.path.kind != "path":
            continue
        if entry.missing_path_behavior == "skip":
            raw_val = str(entry.path.value)
            if not (
                sys.platform != "win32"
                and PureWindowsPath(raw_val).is_absolute()
                and not Path(raw_val).is_absolute()
            ) and not _concrete_workload_temp_path(raw_val).exists():
                continue
        for concrete in _entry_concrete_paths(entry, cwd):
            prev = kept_concrete_access.get(concrete)
            if prev is None or access_rank[entry.access] > access_rank[prev[1]]:
                # Preserve the canonical Path object for this explicit entry.
                raw_path = Path(entry.path.value)
                concrete_path = (
                    raw_path
                    if (
                        sys.platform != "win32"
                        and PureWindowsPath(str(raw_path)).is_absolute()
                        and not raw_path.is_absolute()
                    )
                    else _concrete_workload_temp_path(str(raw_path if raw_path.is_absolute() else (cwd or Path.cwd()) / raw_path))
                )
                kept_concrete_access[concrete] = (concrete_path, entry.access)

    def _keep_stale_free_path(path: Path) -> bool:
        return _normalize_windows_path(path) not in stale_temp_keys

    existing_resolved = [
        (path, access) for path, access in resolved.resolved_entries if _keep_stale_free_path(path)
    ]
    recomputed_stale_pairs = [
        kept_concrete_access[key]
        for key in sorted(stale_temp_keys & set(kept_concrete_access), key=str)
    ]
    new_resolved_pairs: list[tuple[Path, FileSystemAccessMode]] = []
    for entry in resolved.entries:
        if entry.path.kind == "special" and entry.path.value is FileSystemSpecialPath.TMPDIR:
            for temp_value in temp_values:
                temp_path = _concrete_workload_temp_path(temp_value)
                if entry.missing_path_behavior == "skip" and not (
                    sys.platform != "win32" and PureWindowsPath(temp_value).is_absolute() and not Path(temp_value).is_absolute()
                ) and not temp_path.exists():
                    continue
                new_resolved_pairs.append((temp_path, entry.access))

    merged_resolved = _dedupe_resolved_entries(
        [*existing_resolved, *recomputed_stale_pairs, *new_resolved_pairs]
    )

    readable = [path for path in resolved.readable_roots if _keep_stale_free_path(path)]
    unreadable = [path for path in resolved.unreadable_roots if _keep_stale_free_path(path)]
    writable = [root for root in resolved.writable_roots if _keep_stale_free_path(root.root)]
    seen_readable = {_normalize_windows_path(p) for p in readable}
    seen_unreadable = {_normalize_windows_path(p) for p in unreadable}
    seen_writable = {_normalize_windows_path(r.root) for r in writable}

    for path, access in (*recomputed_stale_pairs, *new_resolved_pairs):
        norm = _normalize_windows_path(path)
        if access is FileSystemAccessMode.DENY:
            if norm not in seen_unreadable:
                seen_unreadable.add(norm)
                unreadable.append(path)
        elif access is FileSystemAccessMode.READ:
            if norm not in seen_readable:
                seen_readable.add(norm)
                readable.append(path)
        elif access is FileSystemAccessMode.WRITE:
            if norm not in seen_writable:
                seen_writable.add(norm)
                writable.append(WritableRoot(root=path))

    # Re-sync full_disk_read / full_disk_write flags when deny/read temp rules change.
    has_deny = bool(unreadable) or bool(resolved.unreadable_globs)
    has_read_narrowing = bool(readable) or has_deny
    full_disk_read = resolved.root_read_baseline and not has_deny
    full_disk_write = resolved.root_write_baseline and not has_read_narrowing

    return replace(
        resolved,
        entries=tuple(new_entries),
        resolved_entries=tuple(merged_resolved),
        readable_roots=tuple(readable),
        writable_roots=tuple(writable),
        unreadable_roots=tuple(unreadable),
        full_disk_read=full_disk_read,
        full_disk_write=full_disk_write,
    )


def permission_profile_supports_windows_restricted_token_sandbox(
    resolved: ResolvedSandboxPolicy,
) -> bool:
    """Mirror ``codex-rs/sandboxing/src/windows.rs:66-76``."""
    if resolved.enforcement is not SandboxEnforcement.MANAGED:
        return False
    return not resolved.full_disk_write


def has_reopened_writable_descendant(writable_roots: Iterable[Any]) -> bool:
    """Mirror ``codex-rs/sandboxing/src/windows.rs:389-405``."""
    normalized = [
        (
            _normalize_windows_path(Path(wr.root)),
            tuple(_normalize_windows_path(Path(sub)) for sub in (wr.read_only_subpaths or ())),
        )
        for wr in writable_roots
    ]
    for root_path, read_only_subpaths in normalized:
        for ro_subpath in read_only_subpaths:
            for candidate_path, _ in normalized:
                if candidate_path != root_path and candidate_path.is_relative_to(ro_subpath):
                    return True
    return False


def _entry_concrete_paths(entry: Any, cwd: Path | None) -> set[Path]:
    fs_path = getattr(entry, "path", None)
    if getattr(fs_path, "kind", None) != "path":
        return set()
    raw = Path(fs_path.value).expanduser()
    if not raw.is_absolute():
        raw = (cwd if cwd is not None else Path.cwd()) / raw
    paths = {_normalize_windows_path(raw)}
    try:
        paths.add(_normalize_windows_path(raw.resolve(strict=False)))
    except OSError:
        pass
    return paths


def _skip_missing_only_paths(entries: Iterable[Any], cwd: Path | None) -> set[Path]:
    skip_paths: set[Path] = set()
    kept_paths: set[Path] = set()
    for entry in entries:
        concrete = _entry_concrete_paths(entry, cwd)
        if getattr(entry, "missing_path_behavior", None) == "skip":
            skip_paths.update(concrete)
        else:
            kept_paths.update(concrete)
    return skip_paths - kept_paths


def remove_skip_missing_path_entries(
    resolved: ResolvedSandboxPolicy,
    *,
    cwd: Path | None = None,
) -> ResolvedSandboxPolicy:
    """Remove ``missing_path_behavior="skip"`` entries before Windows ACL projection.

    Mirrors ``codex-rs/sandboxing/src/windows.rs:106,224`` and
    ``codex-rs/protocol/src/permissions.rs:638``.
    """
    if not any(getattr(entry, "missing_path_behavior", None) == "skip" for entry in resolved.entries):
        return resolved
    dropped = _skip_missing_only_paths(resolved.entries, cwd)
    kept_entries = tuple(
        entry for entry in resolved.entries if getattr(entry, "missing_path_behavior", None) != "skip"
    )
    if not dropped:
        return replace(resolved, entries=kept_entries)
    def _is_dropped(path: Path) -> bool:
        return _normalize_windows_path(path) in dropped

    filtered_resolved = tuple(
        (path, access) for path, access in resolved.resolved_entries if not _is_dropped(path)
    )
    filtered_readable = tuple(path for path in resolved.readable_roots if not _is_dropped(path))
    filtered_unreadable = tuple(path for path in resolved.unreadable_roots if not _is_dropped(path))
    filtered_writable = tuple(
        replace(
            writable,
            read_only_subpaths=tuple(
                sub for sub in writable.read_only_subpaths if not _is_dropped(sub)
            ),
        )
        for writable in resolved.writable_roots
    )
    return replace(
        resolved,
        entries=kept_entries,
        resolved_entries=filtered_resolved,
        readable_roots=filtered_readable,
        unreadable_roots=filtered_unreadable,
        writable_roots=filtered_writable,
    )


def windows_policy_has_root_read_access(
    resolved: ResolvedSandboxPolicy,
    cwd: Path,
) -> bool:
    """Mirror ``codex-rs/sandboxing/src/windows.rs:367-375``."""
    anchor = Path(cwd.anchor) if cwd.anchor else (Path(cwd.parts[0]) if cwd.parts else None)
    if anchor is None or not resolved.root_read_baseline:
        return False
    return resolved.resolve_access(anchor).can_read


def resolve_windows_elevated_read_roots(
    resolved: ResolvedSandboxPolicy,
    cwd: Path,
) -> tuple[list[str] | None, bool]:
    """Return ``(read_roots_override, read_roots_include_platform_defaults)``.

    Mirrors ``codex-rs/sandboxing/src/windows.rs:285-296, 344-350``.
    """
    if windows_policy_has_root_read_access(resolved, cwd):
        return None, False
    readable: list[str] = []
    seen: set[str] = set()
    for candidate in (
        *resolved.readable_roots,
        *(root.root for root in resolved.writable_roots),
    ):
        resolved_path = Path(candidate).resolve(strict=False)
        if not resolved.resolve_access(resolved_path).can_read:
            continue
        rendered = str(resolved_path)
        key = os.path.normcase(rendered)
        if key not in seen:
            seen.add(key)
            readable.append(rendered)
    return readable, bool(resolved.include_platform_defaults)


def command_launcher_env(args: list[str], private_temp: Path) -> dict[str, str]:
    """Keep policy-specific capability identities out of the workload environment."""
    private_temp_str = str(private_temp.resolve())
    profile = json.loads(args[args.index("--permission-profile") + 1])
    file_system = profile.get("file_system")
    if isinstance(file_system, dict) and isinstance(file_system.get("entries"), list):
        normalized_entries = []
        for entry in file_system["entries"]:
            path_obj = entry.get("path") if isinstance(entry, dict) else None
            if (
                isinstance(path_obj, dict)
                and path_obj.get("type") == "path"
                and path_obj.get("path") == private_temp_str
            ):
                entry = {**entry, "path": {**path_obj, "path": "<private-temp>"}}
            normalized_entries.append(entry)
        normalized_entries.sort(key=_json)
        file_system["entries"] = normalized_entries
    roots = json.loads(args[args.index("--write-roots-json") + 1])
    scope = {
        "profile": profile,
        "write_roots": sorted("<private-temp>" if root == private_temp_str else root for root in roots),
    }
    for option in ("--deny-read-paths-json", "--deny-write-paths-json"):
        scope[option] = sorted(json.loads(args[args.index(option) + 1])) if option in args else []
    if "--read-roots-json" in args:
        scope["--read-roots-json"] = sorted(json.loads(args[args.index("--read-roots-json") + 1]))
    if "--read-roots-include-platform-defaults" in args:
        scope["--read-roots-include-platform-defaults"] = True
    digest = hashlib.sha256(_json(scope).encode("utf-8")).hexdigest()
    return {POLICY_SCOPE_ENV: digest}


def _powershell_argv(command: str) -> list[str]:
    script = (
        "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); "
        "$OutputEncoding = [System.Text.UTF8Encoding]::new($false); "
        "if ($null -ne $PSStyle) { $PSStyle.OutputRendering = 'PlainText' }; "
        "$ProgressPreference = 'SilentlyContinue'; "
        "$minicodePrivateTemp = $env:TEMP; "
        "try { "
        "$global:LASTEXITCODE = $null; "
        f"{command}\n"
        "$minicodeCommandSucceeded = $?; "
        "$minicodeNativeExit = $global:LASTEXITCODE "
        "} finally { "
        "Get-ChildItem -LiteralPath $minicodePrivateTemp -Force -ErrorAction SilentlyContinue | "
        "Remove-Item -Recurse -Force -ErrorAction SilentlyContinue "
        "}; "
        "if ($null -ne $minicodeNativeExit) { exit $minicodeNativeExit } "
        "elseif ($minicodeCommandSucceeded) { exit 0 } else { exit 1 }"
    )
    # The dedicated account is guaranteed read access to Windows platform
    # files. A user-installed pwsh can live under an arbitrary ACL and fail at
    # CreateProcessAsUserW before policy execution starts.
    executable = str(
        Path(os.environ.get("SYSTEMROOT") or r"C:\Windows")
        / "System32" / "WindowsPowerShell" / "v1.0" / "powershell.exe"
    )
    return [
        executable, "-NoLogo", "-NoProfile", "-NonInteractive",
        "-ExecutionPolicy", "Bypass", "-OutputFormat", "Text",
        "-Command", script,
    ]


def prepare_command(
    command: str,
    *,
    cwd: Path,
    resolved: ResolvedSandboxPolicy,
    env: Mapping[str, str],
    workspace_roots: Iterable[Path],
    deny_read_paths: Iterable[Path],
    deny_write_paths: Iterable[Path],
    argv: list[str] | None = None,
    tty: bool = False,
    runtime: WindowsNativeRuntime | None = None,
) -> tuple[list[str], PrivateDesktop, Path]:
    dropped_skip_paths = _skip_missing_only_paths(resolved.entries, cwd)
    resolved = remove_skip_missing_path_entries(resolved, cwd=cwd)
    if has_reopened_writable_descendant(resolved.writable_roots):
        raise ValueError(
            "windows elevated sandbox cannot reopen writable descendants under read-only carveouts directly; refusing to run unsandboxed"
        )
    if runtime is None:
        runtime, reason = discover_runtime()
        if runtime is None:
            raise RuntimeError(reason)
    account = runtime.online_username if resolved.allow_network and not resolved.enforce_managed_network else runtime.offline_username
    with ExitStack() as preparation:
        desktop = PrivateDesktop.create(account)
        preparation.callback(desktop.close)
        private_temp = STATE_ROOT / "sandbox-native-temp" / secrets.token_hex(12)
        private_temp.mkdir(parents=True)
        preparation.callback(private_temp.rmdir)
        child_env = {
            key: value
            for key, value in scrub_launch_transport_env(env).items()
            if key.upper() not in {POLICY_SCOPE_ENV, "TEMP", "TMP"}
        }
        if not resolved.allow_network and not resolved.enforce_managed_network:
            child_env = scrub_offline_proxy_env(child_env)
        child_env.update({"TEMP": str(private_temp), "TMP": str(private_temp)})
        resolved = resolve_workload_temp_paths(resolved, child_env, cwd=cwd)
        if has_reopened_writable_descendant(resolved.writable_roots):
            raise ValueError(
                "windows elevated sandbox cannot reopen writable descendants under read-only carveouts directly; refusing to run unsandboxed"
            )
        private_temp_resolved = private_temp.resolve()
        host_temp_resolved = Path(tempfile.gettempdir()).resolve()
        write_roots = list(
            dict.fromkeys(
                str(root.root.resolve())
                for root in resolved.writable_roots
                if root.root.resolve() == private_temp_resolved
                or root.root.resolve() != host_temp_resolved
            )
        )
        if str(private_temp_resolved) not in write_roots:
            write_roots.append(str(private_temp_resolved))
        profile = _permission_profile(resolved, cwd)
        read_roots_override, read_roots_include_platform_defaults = (
            resolve_windows_elevated_read_roots(resolved, cwd)
        )
        args = [
            str(runtime.executable), "--run-as-windows-sandbox",
            "--codex-home", str(runtime.home), "--command-cwd", str(cwd),
            "--permission-profile", _json(profile), "--env-json", _json(child_env),
            "--windows-sandbox-level", "elevated",
            "--windows-sandbox-private-desktop-name", desktop.name,
        ]
        if resolved.enforce_managed_network:
            if not resolved.network_proxy_restricting_sid:
                raise ValueError("elevated Windows managed network requires network_proxy_restricting_sid")
            args.extend(("--proxy-enforced", "--require-existing-sandbox", "--network-proxy-restricting-sid", resolved.network_proxy_restricting_sid))
        for root in workspace_roots:
            args.extend(("--workspace-root", str(root.resolve())))
        if read_roots_override is not None:
            if read_roots_include_platform_defaults:
                args.append("--read-roots-include-platform-defaults")
            args.extend(("--read-roots-json", _json(read_roots_override)))
        args.extend(("--write-roots-json", _json(write_roots)))
        deny_read = list(
            dict.fromkeys(
                str(path.resolve())
                for path in deny_read_paths
                if _normalize_windows_path(path) not in dropped_skip_paths
            )
        )
        deny_write = list(
            dict.fromkeys(
                str(path.resolve())
                for path in deny_write_paths
                if _normalize_windows_path(path) not in dropped_skip_paths
            )
        )
        if deny_read:
            args.extend(("--deny-read-paths-json", _json(deny_read)))
        if deny_write:
            args.extend(("--deny-write-paths-json", _json(deny_write)))
        if tty:
            args.append("--tty")
        args.append("--")
        args.extend(argv if argv is not None else _powershell_argv(command))
        preparation.pop_all()
        return args, desktop, private_temp


def cleanup_private_temp(
    private_temp: Path,
    *,
    cwd: Path,
    desktop: PrivateDesktop,
) -> bool:
    """Remove owner-only child files as the same dedicated sandbox account."""
    temp_root = (STATE_ROOT / "sandbox-native-temp").resolve()
    target = private_temp.resolve()
    if not target.is_relative_to(temp_root) or target == temp_root:
        raise ValueError(f"Native sandbox TEMP escaped its owned root: {target}")
    runtime, reason = discover_runtime()
    if runtime is None:
        raise RuntimeError(reason)
    profile = {
        "type": "managed",
        "file_system": {
            "type": "restricted",
            "entries": [
                {
                    "path": {"type": "special", "value": {"kind": "root"}},
                    "access": "read",
                },
                {
                    "path": {"type": "path", "path": str(target)},
                    "access": "write",
                },
            ],
        },
        "network": "enabled" if desktop.account == runtime.online_username else "restricted",
    }
    system_root = Path(os.environ.get("SYSTEMROOT") or r"C:\Windows")
    child_env = {
        "SYSTEMROOT": str(system_root),
        "WINDIR": str(system_root),
        "PATH": str(system_root / "System32"),
        "TEMP": str(target),
        "TMP": str(target),
    }
    command = (
        "Get-ChildItem -LiteralPath '"
        + str(target).replace("'", "''")
        + "' -Force | Remove-Item -Recurse -Force"
    )
    args = [
        str(runtime.executable), "--run-as-windows-sandbox",
        "--codex-home", str(runtime.home), "--command-cwd", str(cwd),
        "--permission-profile", _json(profile), "--env-json", _json(child_env),
        "--windows-sandbox-level", "elevated",
        "--windows-sandbox-private-desktop-name", desktop.name,
        "--preserve-proxy-settings",
        "--workspace-root", str(cwd),
        "--read-roots-include-platform-defaults", "--read-roots-json", "[]",
        "--write-roots-json", _json([str(target)]),
        "--", *_powershell_argv(command),
    ]
    args, transport_env = pack_wrapper_args_for_launch(args)
    cleanup_env = sanitized_subprocess_env()
    cleanup_env.update(transport_env)
    completed = subprocess.run(
        args,
        cwd=cwd,
        env=cleanup_env,
        capture_output=True,
        timeout=30,
    )
    if completed.returncode:
        detail = completed.stderr.decode("utf-8", errors="replace")[:800]
        raise RuntimeError(
            f"native TEMP cleanup helper exited {completed.returncode}: {detail}"
        )
    return True
