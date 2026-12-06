"""Conversation-scoped memory of write targets the user declined.

When the user rejects a write_file, edit_file, notebook_edit, apply_patch or
shell write, the target paths are recorded on the live PermissionContext. A
later shell command that the execution policy would run without asking, but
that writes one of those paths, is asked again: the refusal applies to the
file, not to the tool that happened to ask first. An explicit approval of a
write to the same path lifts the refusal.
"""
from __future__ import annotations

import os
import posixpath
import re
import shlex
from pathlib import Path
from typing import Any

_WRITE_PATH_ARGUMENTS: dict[str, tuple[str, ...]] = {
    "write_file": ("file_path",),
    "edit_file": ("file_path",),
    "notebook_edit": ("notebook_path",),
}
_NON_FILE_TARGETS = frozenset({"/dev/null", "/dev/stdout", "/dev/stderr", "nul", "NUL"})
_QUOTED_REDIRECT_RE = re.compile(
    r"(?<![0-9A-Za-z_])(?:\d*)>>?\s*(?!&)(?:'([^']+)'|\"([^\"]+)\"|([^\s;&|<>]+))"
)
_QUOTED_DD_OF_RE = re.compile(
    r"\bof\s*=\s*(?:'([^']+)'|\"([^\"]+)\"|([^\s;&|<>]+))",
    re.IGNORECASE,
)
_WINDOWS_DRIVE_RE = re.compile(r"^[A-Za-z]:[\\/]")
_ENV_ASSIGN_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*=.*$")


def _is_absolute_for_convention(raw: str, convention: str) -> bool:
    if convention == "windows":
        return bool(_WINDOWS_DRIVE_RE.match(raw)) or raw.startswith(("\\\\", "//"))
    return raw.startswith("/")


def _normalize_remote_path(raw: str, base: Any) -> str:
    from backend.workspace.executor_paths import ExecutorPath

    convention = str(getattr(base, "convention", "") or "").strip().lower()
    platform_os = getattr(base, "platform_os", None)
    cwd_uri = getattr(base, "uri", None)
    if cwd_uri:
        try:
            resolved = ExecutorPath.resolve(raw, cwd_uri=cwd_uri, platform_os=platform_os)
            return resolved.native.lower() if resolved.convention == "windows" else resolved.native
        except Exception:
            pass
    native_base = str(getattr(base, "native", "") or "")
    if convention == "windows" or _WINDOWS_DRIVE_RE.match(native_base) or _WINDOWS_DRIVE_RE.match(raw):
        if _WINDOWS_DRIVE_RE.match(raw) or raw.startswith(("\\\\", "//")):
            return raw.replace("/", "\\").lower()
        if native_base:
            joined = native_base.rstrip("/\\") + "\\" + raw.lstrip("/\\").replace("/", "\\")
            return joined.lower()
        return raw.replace("/", "\\").lower()
    if raw.startswith("/"):
        return posixpath.normpath(raw)
    if native_base:
        return posixpath.normpath(native_base.rstrip("/") + "/" + raw.lstrip("/"))
    return ""


def normalized_denied_path(raw: Any, base: Any) -> str:
    """Absolute, convention-normalized form used as the memory key; empty when unresolvable."""
    text = str(raw or "").strip().strip("'\"")
    if not text:
        return ""
    if text.startswith("file:"):
        try:
            from backend.workspace.executor_paths import ExecutorPath

            parsed = ExecutorPath.parse(text)
            if parsed.convention == ("windows" if os.name == "nt" else "posix"):
                try:
                    return os.path.normcase(str(Path(parsed.native).resolve(strict=False)))
                except OSError:
                    return os.path.normcase(parsed.native)
            return parsed.native.lower() if parsed.convention == "windows" else parsed.native
        except Exception:
            return ""
    # Support remote ExecutorPath / URI-backed cwds without touching the local host FS.
    if base is not None and not isinstance(base, (Path, str)) and hasattr(base, "native"):
        return _normalize_remote_path(text, base)
    if isinstance(base, str) and base.startswith("file:"):
        try:
            from backend.workspace.executor_paths import ExecutorPath

            return _normalize_remote_path(text, ExecutorPath.parse(base))
        except Exception:
            pass
    if os.name != "nt" and _WINDOWS_DRIVE_RE.match(text):
        return text.replace("/", "\\").lower()
    path = Path(text).expanduser()
    if not path.is_absolute():
        if base is None:
            return ""
        path = Path(base) / path
    try:
        resolved = path.resolve(strict=False)
    except OSError:
        resolved = path
    return os.path.normcase(str(resolved))


def _tokenize_shell_segment(segment: str) -> list[str]:
    try:
        return shlex.split(segment, posix=True)
    except ValueError:
        # Unclosed quote fallback: strip surrounding quotes on whitespace tokens.
        return [tok.strip("'\"") for tok in segment.split() if tok.strip("'\"")]


def _join_relative_subdir(current_dir: str, target: str) -> str:
    if not current_dir or not target:
        return target
    if target.startswith(("/", "~", "file:")) or _WINDOWS_DRIVE_RE.match(target):
        return target
    joined = posixpath.normpath(posixpath.join(current_dir, target))
    return joined


def _strip_command_wrappers(tokens: list[str]) -> list[str]:
    idx = 0
    while idx < len(tokens):
        tok = tokens[idx]
        if _ENV_ASSIGN_RE.match(tok):
            idx += 1
            continue
        if tok in {"env", "sudo", "command", "nohup", "time"}:
            idx += 1
            while idx < len(tokens) and (tokens[idx].startswith("-") or _ENV_ASSIGN_RE.match(tokens[idx])):
                idx += 1
            continue
        break
    return tokens[idx:]


def _extract_command_write_targets(tokens: list[str]) -> list[str]:
    if not tokens:
        return []
    cmd = os.path.basename(tokens[0]).lower()
    args: list[str] = []
    for tok in tokens[1:]:
        if tok in {"|", "||", "&&", ";"} or tok.startswith(("<", ">", "|")) or (
            ">" in tok and not tok.startswith("-")
        ):
            break
        args.append(tok)
    if not args:
        return []

    if cmd == "tee":
        return [a for a in args if a != "-" and not a.startswith("-")]

    if cmd in {"cp", "mv", "install", "ln"}:
        target_dir: str | None = None
        operands: list[str] = []
        value_flags = {"-S", "--suffix", "-m", "--mode", "-o", "--owner", "-g", "--group"}
        i = 0
        double_dash = False
        while i < len(args):
            tok = args[i]
            if not double_dash and tok == "--":
                double_dash = True
                i += 1
                continue
            if not double_dash and tok in {"-t", "--target-directory"}:
                if i + 1 < len(args):
                    target_dir = args[i + 1]
                    i += 2
                    continue
            if not double_dash and tok.startswith("--target-directory="):
                target_dir = tok.split("=", 1)[1]
                i += 1
                continue
            if not double_dash and tok.startswith("-t") and len(tok) > 2:
                target_dir = tok[2:]
                i += 1
                continue
            if not double_dash and tok in value_flags:
                i += 2
                continue
            if not double_dash and tok.startswith("-"):
                i += 1
                continue
            operands.append(tok)
            i += 1
        if target_dir:
            found = [target_dir]
            for src in operands:
                leaf = os.path.basename(src.rstrip("/\\"))
                if leaf:
                    found.append(posixpath.join(target_dir.rstrip("/\\"), leaf))
            return found
        return operands[-1:] if operands else []

    if cmd == "sed":
        in_place = False
        has_script_flag = False
        operands = []
        i = 0
        double_dash = False
        while i < len(args):
            tok = args[i]
            if not double_dash and tok == "--":
                double_dash = True
                i += 1
                continue
            if not double_dash and (tok == "-i" or tok.startswith("-i") or tok == "--in-place" or tok.startswith("--in-place=")):
                in_place = True
                # BSD sed `-i ''` or `-i .bak` consumes the next argument if separate and looks like backup suffix.
                if tok == "-i" and i + 1 < len(args) and (args[i + 1] == "" or args[i + 1].startswith(".")):
                    i += 2
                    continue
                i += 1
                continue
            if not double_dash and tok in {"-e", "-f", "--expression", "--file"}:
                has_script_flag = True
                i += 2
                continue
            if not double_dash and tok.startswith("-"):
                i += 1
                continue
            operands.append(tok)
            i += 1
        if not in_place:
            return []
        return operands if has_script_flag else operands[1:]

    if cmd in {"rm", "unlink"}:
        operands = []
        double_dash = False
        for tok in args:
            if not double_dash and tok == "--":
                double_dash = True
                continue
            if not double_dash and tok.startswith("-"):
                continue
            operands.append(tok)
        return operands

    if cmd in {"truncate", "touch"}:
        value_flags = {"-s", "--size", "-r", "--reference", "-t", "-d", "--date"}
        operands = []
        i = 0
        double_dash = False
        while i < len(args):
            tok = args[i]
            if not double_dash and tok == "--":
                double_dash = True
                i += 1
                continue
            if not double_dash and tok in value_flags:
                i += 2
                continue
            if not double_dash and tok.startswith("-"):
                i += 1
                continue
            operands.append(tok)
            i += 1
        return operands

    if cmd in {"chmod", "chown"}:
        operands = []
        double_dash = False
        for tok in args:
            if not double_dash and tok == "--":
                double_dash = True
                continue
            if not double_dash and tok.startswith("-"):
                continue
            operands.append(tok)
        return operands[1:] if len(operands) > 1 else []

    return []


def shell_write_targets(command: str) -> list[str]:
    """Paths a shell command writes through redirects, dd, copy/move, or destructive/in-place tools."""
    from backend.permissions.checker import _split_shell_compound

    targets: list[str] = []
    current_dir = ""
    for segment in _split_shell_compound(command):
        seg_targets: list[str] = []
        tokens = _strip_command_wrappers(_tokenize_shell_segment(segment))
        if tokens and tokens[0] == "cd":
            cd_dest = next((t for t in tokens[1:] if not t.startswith("-")), "")
            if cd_dest and cd_dest != "-":
                current_dir = _join_relative_subdir(current_dir, cd_dest)
            continue

        for match in _QUOTED_DD_OF_RE.finditer(segment):
            raw = next((g for g in match.groups() if g is not None), "")
            if raw:
                seg_targets.append(raw)
        for match in _QUOTED_REDIRECT_RE.finditer(segment):
            raw = next((g for g in match.groups() if g is not None), "")
            if raw:
                seg_targets.append(raw)

        # Also inspect each pipe stage inside the compound segment.
        pipe_stages = segment.split("|")
        for stage in pipe_stages:
            stage_tokens = _strip_command_wrappers(_tokenize_shell_segment(stage))
            seg_targets.extend(_extract_command_write_targets(stage_tokens))

        for target in seg_targets:
            cleaned = target.strip("'\"")
            if not cleaned or cleaned in _NON_FILE_TARGETS or cleaned.startswith("&"):
                continue
            targets.append(_join_relative_subdir(current_dir, cleaned))
    return targets


def denied_write_targets(
    tool_name: str,
    args: dict[str, Any],
    *,
    workspace_root: Path | str | None,
    command_cwd: Path | None = None,
) -> list[str]:
    base = Path(command_cwd) if command_cwd is not None else (Path(workspace_root) if workspace_root else None)
    if tool_name in _WRITE_PATH_ARGUMENTS:
        return [
            normalized
            for key in _WRITE_PATH_ARGUMENTS[tool_name]
            if (normalized := normalized_denied_path(args.get(key), base))
        ]
    if tool_name == "apply_patch":
        from backend.tools.apply_patch_parser import patch_target_paths

        try:
            raw_paths = patch_target_paths(str(args.get("patch") or ""))
        except ValueError:
            return []
        return [normalized for item in raw_paths if (normalized := normalized_denied_path(item, base))]
    if tool_name == "run_command":
        return [
            normalized
            for item in shell_write_targets(str(args.get("command") or ""))
            if (normalized := normalized_denied_path(item, base))
        ]
    return []


def record_denied_write_targets(
    permission: Any,
    tool_name: str,
    args: dict[str, Any],
    *,
    workspace_root: Path | str | None,
    command_cwd: Path | None = None,
) -> list[str]:
    targets = denied_write_targets(tool_name, args, workspace_root=workspace_root, command_cwd=command_cwd)
    permission.denied_write_paths.update(targets)
    return targets


def discard_denied_write_targets(
    permission: Any,
    tool_name: str,
    args: dict[str, Any],
    *,
    workspace_root: Path | str | None,
    command_cwd: Path | None = None,
) -> list[str]:
    targets = denied_write_targets(tool_name, args, workspace_root=workspace_root, command_cwd=command_cwd)
    permission.denied_write_paths.difference_update(targets)
    return targets


def denied_shell_write_target(permission: Any, command: str, cwd: Any) -> str:
    """The first shell write target that the user declined earlier, as written in the command."""
    if not permission.denied_write_paths:
        return ""
    scope = getattr(permission, "environment_scope", None)
    for raw in shell_write_targets(command):
        if normalized_denied_path(raw, cwd) in permission.denied_write_paths:
            return raw
        if scope is not None:
            try:
                resolved = scope.resolve_path(raw)
                candidates = (
                    (resolved.native.lower(), resolved.uri.lower())
                    if getattr(resolved, "convention", "") == "windows"
                    else (resolved.native, resolved.uri, os.path.normcase(resolved.native))
                )
                for candidate in candidates:
                    if candidate in permission.denied_write_paths:
                        return raw
            except Exception:
                pass
    return ""
