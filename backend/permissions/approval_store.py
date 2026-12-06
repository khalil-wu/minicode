"""Codex-aligned session-scoped ApprovalStore and command/file cache keys.

Mirrors `codex-rs/core/src/tools/sandboxing.rs:41-118`,
`codex-rs/core/src/tools/approvals.rs:169-172,282-320,846-863`, and
`codex-rs/core/src/command_canonicalization.rs:14-38`.
"""
from __future__ import annotations

from collections import OrderedDict
from collections.abc import Iterable, Mapping, Sequence
import hashlib
import json
import os
from pathlib import Path
import re
import shlex
from typing import Any

_CANONICAL_BASH_SCRIPT_PREFIX = "__codex_shell_script__"
_CANONICAL_POWERSHELL_SCRIPT_PREFIX = "__codex_powershell_script__"

_POSIX_SHELL_NAMES = frozenset({"sh", "bash", "zsh", "dash", "ksh"})
_POSIX_SHELL_CMD_FLAGS = frozenset({"-c", "-lc", "-cl"})
_POWERSHELL_NAMES = frozenset({"pwsh", "pwsh.exe", "powershell", "powershell.exe"})
_SHELL_METACHAR_RE = re.compile(r"[|&;<>()$`\\\n\r*?\[\]{}~=]")


def _base_exe_name(token: str) -> str:
    return Path(token.replace("\\", "/")).name.lower()


def _parse_plain_shell_command(script: str) -> tuple[str, ...] | None:
    text = str(script or "").strip()
    if not text or _SHELL_METACHAR_RE.search(text):
        return None
    try:
        tokens = shlex.split(text, posix=True)
    except ValueError:
        return None
    if not tokens:
        return None
    # Reject shell assignments like FOO=bar cmd or shell builtins with side effects
    if "=" in tokens[0]:
        return None
    return tuple(tokens)


def canonicalize_command_for_approval(command: Sequence[str] | str) -> tuple[str, ...]:
    """Canonicalize command argv for approval-cache matching (1:1 Codex)."""
    if isinstance(command, str):
        argv = ["sh", "-c", command]
    else:
        argv = [str(part) for part in command]
    if not argv:
        return ()

    exe = _base_exe_name(argv[0])
    if exe in _POSIX_SHELL_NAMES and len(argv) >= 3 and argv[1] in _POSIX_SHELL_CMD_FLAGS:
        script = argv[2]
        plain = _parse_plain_shell_command(script)
        if plain is not None and len(argv) == 3:
            return plain
        return (_CANONICAL_BASH_SCRIPT_PREFIX, argv[1], script)

    if exe in _POWERSHELL_NAMES:
        for idx in range(1, len(argv) - 1):
            if argv[idx].lower() in {"-command", "-c"}:
                return (_CANONICAL_POWERSHELL_SCRIPT_PREFIX, argv[idx + 1])

    return tuple(argv)


def _canonical_json(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), default=str)


def build_command_approval_key(
    *,
    environment_id: str | None,
    executable: str,
    command: Sequence[str] | str,
    cwd: str,
    tty: bool,
    sandbox_permissions: str,
    additional_permissions: Any = None,
    policy_fingerprint: str = "",
) -> str:
    """Build the 8-tuple Codex command approval cache key."""
    canonical_cmd = canonicalize_command_for_approval(command)
    raw_exe = str(executable or "").strip()
    if canonical_cmd:
        head = canonical_cmd[0]
        if head in {_CANONICAL_BASH_SCRIPT_PREFIX, _CANONICAL_POWERSHELL_SCRIPT_PREFIX}:
            if not raw_exe or _base_exe_name(raw_exe) in (_POSIX_SHELL_NAMES | _POWERSHELL_NAMES):
                resolved_exe = head
            else:
                resolved_exe = raw_exe
        elif not raw_exe or _base_exe_name(raw_exe) in (_POSIX_SHELL_NAMES | _POWERSHELL_NAMES):
            # Shell wrapper was stripped to a direct command (e.g. `bash -lc "pytest -q"` -> `("pytest", "-q")`).
            # Normalize executable to the canonical command head so cross-shell invocations share cache entries.
            resolved_exe = head
        else:
            resolved_exe = raw_exe
    else:
        resolved_exe = raw_exe
    payload = {
        "kind": "exec_command",
        "environment_id": str(environment_id or "local"),
        "executable": resolved_exe,
        "command": list(canonical_cmd),
        "cwd": os.path.normcase(os.path.abspath(str(cwd))) if cwd else "",
        "tty": bool(tty),
        "sandbox_permissions": str(sandbox_permissions or "use_default").strip().lower(),
        "additional_permissions": additional_permissions,
        "policy_fingerprint": str(policy_fingerprint or ""),
    }
    return "cmd:" + hashlib.sha256(_canonical_json(payload).encode("utf-8")).hexdigest()


def normalize_approval_file_path(path: str | Path, *, workspace_root: str | Path | None = None) -> str:
    raw = str(path or "").strip()
    if not raw:
        return ""
    candidate = Path(raw).expanduser()
    if not candidate.is_absolute() and workspace_root is not None and str(workspace_root).strip():
        candidate = Path(workspace_root).expanduser() / candidate
    return os.path.normcase(os.path.abspath(os.fspath(candidate)))


def build_file_approval_keys(
    paths: Iterable[str | Path],
    *,
    environment_id: str | None,
    workspace_root: str | Path | None = None,
) -> tuple[str, ...]:
    """Build per-file approval keys `(environment_id, normalized_path)` for subset matching."""
    env_token = str(environment_id or "local")
    keys: list[str] = []
    seen: set[str] = set()
    for raw_path in paths:
        norm = normalize_approval_file_path(raw_path, workspace_root=workspace_root)
        if not norm:
            continue
        key = "file:" + hashlib.sha256(
            _canonical_json({"environment_id": env_token, "path": norm}).encode("utf-8")
        ).hexdigest()
        if key not in seen:
            seen.add(key)
            keys.append(key)
    return tuple(keys)


def extract_file_change_target_paths(
    tool_name: str,
    args: Mapping[str, Any] | None = None,
    *,
    diff: Mapping[str, Any] | None = None,
) -> tuple[str, ...]:
    """Extract all target file paths touched by a file-change tool call or diff payload."""
    paths: list[str] = []
    args_map = args if isinstance(args, Mapping) else {}
    diff_map = diff if isinstance(diff, Mapping) else {}

    if tool_name == "apply_patch" or isinstance(args_map.get("patch"), str):
        raw_patch = args_map.get("patch")
        if isinstance(raw_patch, str) and raw_patch.strip():
            try:
                from backend.tools.apply_patch_parser import patch_target_paths

                paths.extend(str(p) for p in patch_target_paths(raw_patch) if str(p).strip())
            except Exception:
                pass

    for key in ("file_path", "path"):
        val = args_map.get(key)
        if isinstance(val, str) and val.strip():
            paths.append(val.strip())

    if isinstance(diff_map.get("files"), (list, tuple)):
        for entry in diff_map["files"]:
            if isinstance(entry, str) and entry.strip():
                paths.append(entry.strip())
            elif isinstance(entry, Mapping):
                for key in ("path", "file_path", "new_path", "old_path"):
                    val = entry.get(key)
                    if isinstance(val, str) and val.strip():
                        paths.append(val.strip())
                        break
    for key in ("path", "file_path", "new_path"):
        val = diff_map.get(key)
        if isinstance(val, str) and val.strip():
            paths.append(val.strip())
    if isinstance(diff_map.get("patch"), str) and diff_map["patch"].strip():
        try:
            from backend.tools.apply_patch_parser import patch_target_paths

            paths.extend(str(p) for p in patch_target_paths(diff_map["patch"]) if str(p).strip())
        except Exception:
            pass

    return tuple(dict.fromkeys(paths))


class ApprovalStore:
    """Thread/session-scoped approval cache shared by Core, App-Server, and WS.

    Implements Codex's exact all-keys subset invariant:
    - `is_approved(keys)` returns True only when `keys` is non-empty AND every key is cached.
    - `approve_for_session(keys)` stores each key individually so future subsets match.
    """

    def __init__(self, *, max_entries: int = 512) -> None:
        self._max_entries = max(16, int(max_entries))
        self._entries: OrderedDict[str, str] = OrderedDict()

    def is_approved(self, keys: Sequence[str]) -> bool:
        if not keys:
            return False
        for key in keys:
            if self._entries.get(key) != "approved_for_session":
                return False
        for key in keys:
            self._entries.move_to_end(key)
        return True

    def approve_for_session(self, keys: Sequence[str]) -> None:
        for key in keys:
            if not key:
                continue
            self._entries[key] = "approved_for_session"
            self._entries.move_to_end(key)
        while len(self._entries) > self._max_entries:
            self._entries.popitem(last=False)

    def clear(self) -> None:
        self._entries.clear()

    def __len__(self) -> int:
        return len(self._entries)
