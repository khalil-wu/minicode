"""Source implicit Skill invocation recognition before admitted execution."""
from __future__ import annotations

from dataclasses import dataclass
import ntpath
from pathlib import Path
import re
import shlex

from backend.agent.command_actions import parse_command_actions
from backend.agent.guardian.skills import verified_skill_path
from backend.workspace.executor_paths import ExecutorPath

_SCRIPT_RUNNERS = frozenset({"python", "python3", "bash", "zsh", "sh", "node", "deno", "ruby", "perl", "pwsh"})
_POSIX_SHELL_RUNNERS = frozenset({"bash", "sh", "zsh", "dash", "ksh"})
_POWERSHELL_RUNNERS = frozenset({"pwsh", "powershell"})
_SCRIPT_EXTENSIONS = (".py", ".sh", ".js", ".ts", ".rb", ".pl", ".ps1")
_READ_COMMANDS = frozenset({"cat", "head", "tail", "less", "more", "sed", "awk", "bat", "nl", "get-content", "gc", "type"})
_ENV_ASSIGNMENT_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*=.*$")
_PYTHON_VERSION_RE = re.compile(r"^python3(?:\.\d+)?$")
_COMPOUND_SEPARATORS = frozenset({"&&", "||", ";", "|", "&"})
_SUDO_VALUE_FLAGS = frozenset({"-u", "-g", "-C", "-D", "-h", "-p", "-r", "-t", "-T", "-U"})
_ENV_VALUE_FLAGS = frozenset({"-u", "--unset", "-C", "--chdir"})
_PYTHON_VALUE_FLAGS = frozenset({"-W", "-X", "--check-hash-based-pycs"})
_TIMEOUT_VALUE_FLAGS = frozenset({"-k", "--kill-after", "-s", "--signal"})
_MAX_UNWRAP_DEPTH = 8


@dataclass(frozen=True)
class ImplicitSkillInvocation:
    name: str
    resource: str
    environment_id: str
    source_kind: str
    scope: str | None = None


def _normalized_command_name(token: str) -> str:
    return ntpath.basename(token.replace("\\", "/")).casefold().removesuffix(".exe")


def _is_script_runner(runner: str) -> bool:
    return runner in _SCRIPT_RUNNERS or bool(_PYTHON_VERSION_RE.fullmatch(runner))


def _strip_env_tokens(args: list[str]) -> list[str]:
    index = 0
    while index < len(args):
        arg = args[index]
        if arg == "--":
            index += 1
            break
        if arg in {"-i", "--ignore-environment", "-0", "--null", "-v", "--debug"}:
            index += 1
            continue
        if arg in _ENV_VALUE_FLAGS:
            index += 2
            continue
        if arg.startswith(("--unset=", "--chdir=")):
            index += 1
            continue
        if arg in {"-S", "--split-string"} or arg.startswith("--split-string=") or (arg.startswith("-S") and len(arg) > 2):
            if arg in {"-S", "--split-string"}:
                if index + 1 >= len(args):
                    return []
                raw_split, tail = args[index + 1], args[index + 2:]
            else:
                raw_split = arg.split("=", 1)[1] if arg.startswith("--split-string=") else arg[2:]
                tail = args[index + 1:]
            try:
                args = shlex.split(raw_split) + tail
            except ValueError:
                args = raw_split.split() + tail
            index = 0
            continue
        if arg.startswith("-"):
            index += 1
            continue
        if _ENV_ASSIGNMENT_RE.match(arg):
            index += 1
            continue
        break
    return args[index:]


def _strip_sudo_tokens(args: list[str]) -> list[str]:
    index = 0
    while index < len(args):
        arg = args[index]
        if arg == "--":
            index += 1
            break
        if arg in _SUDO_VALUE_FLAGS:
            index += 2
            continue
        if arg.startswith("-"):
            index += 1
            continue
        if _ENV_ASSIGNMENT_RE.match(arg):
            index += 1
            continue
        break
    return args[index:]


def _strip_generic_wrapper(name: str, args: list[str]) -> list[str]:
    index = 0
    if name == "nice":
        while index < len(args):
            arg = args[index]
            if arg == "--":
                index += 1
                break
            if arg in {"-n", "--adjustment"}:
                index += 2
                continue
            if arg.startswith("-"):
                index += 1
                continue
            break
        return args[index:]
    if name == "timeout":
        while index < len(args):
            arg = args[index]
            if arg == "--":
                index += 1
                break
            if arg in _TIMEOUT_VALUE_FLAGS:
                index += 2
                continue
            if arg.startswith("-"):
                index += 1
                continue
            # Skip duration positional argument.
            index += 1
            break
        return args[index:]
    while index < len(args):
        arg = args[index]
        if arg == "--":
            index += 1
            break
        if arg.startswith("-"):
            index += 1
            continue
        break
    return args[index:]


def _tokenize_fallback_segments(command: str, *, powershell: bool) -> list[list[str]]:
    if not command or not command.strip():
        return []
    tokens: list[str]
    try:
        lexer = shlex.shlex(command, posix=not powershell, punctuation_chars=";&|")
        lexer.whitespace_split = True
        tokens = list(lexer)
    except ValueError:
        try:
            tokens = shlex.split(command, posix=not powershell)
        except ValueError:
            tokens = [part for chunk in command.split() for part in re.split(r"(&&|\|\||[;|&])", chunk) if part]
    segments: list[list[str]] = []
    current: list[str] = []
    for raw in tokens:
        token = raw.strip()
        if not token:
            continue
        if token in _COMPOUND_SEPARATORS:
            if current:
                segments.append(current)
                current = []
            continue
        # Handle fallback tokens where punctuation remained attached (e.g. unclosed quotes).
        stripped = token.rstrip(";")
        if stripped:
            current.append(stripped)
        if token.endswith(";"):
            if current:
                segments.append(current)
                current = []
    if current:
        segments.append(current)
    return segments


def _extract_script_candidate(tokens: list[str]) -> str | None:
    if not tokens:
        return None
    first = tokens[0]
    runner = _normalized_command_name(first)
    if not _is_script_runner(runner):
        # Direct script invocation (e.g. ./skills/foo/scripts/run.sh or /abs/.../run.py).
        if ("/" in first or "\\" in first) and first.casefold().endswith(_SCRIPT_EXTENSIONS):
            return first
        return None

    is_python = runner in {"python", "python3"} or bool(_PYTHON_VERSION_RE.fullmatch(runner))
    is_posix_shell = runner in _POSIX_SHELL_RUNNERS
    index = 1
    while index < len(tokens):
        token = tokens[index]
        if token == "--":
            index += 1
            break
        if is_python and token in {"-c", "-m"}:
            return None
        if is_python and token in _PYTHON_VALUE_FLAGS:
            index += 2
            continue
        if is_posix_shell and token.startswith("-") and not token.startswith("--") and "c" in token[1:]:
            return None
        if is_posix_shell and token in {"-o", "+o", "-O", "+O", "--rcfile", "--init-file"}:
            index += 2
            continue
        if runner in {"node", "deno", "ruby", "perl"} and token in {"-e", "--eval", "-p", "--print", "-c"}:
            return None
        if runner in _POWERSHELL_RUNNERS and token.casefold() in {"-c", "-command", "-encodedcommand", "-enc"}:
            return None
        if token.startswith("-"):
            index += 1
            continue
        break
    if index >= len(tokens):
        return None
    candidate = tokens[index]
    if candidate.casefold().endswith(_SCRIPT_EXTENSIONS):
        return candidate
    return None


def _iter_unwrapped_commands(
    tokens: list[str],
    *,
    powershell: bool,
    depth: int = 0,
):
    from backend.permissions.shell_ast import posix_shell_payload_index

    if not tokens or depth > _MAX_UNWRAP_DEPTH:
        return
    current = list(tokens)
    while current and _ENV_ASSIGNMENT_RE.match(current[0]):
        current = current[1:]
    if not current:
        return
    if powershell and current[0] in {"&", "."}:
        current = current[1:]
        if not current:
            return

    yield current
    runner = _normalized_command_name(current[0])

    if runner == "env":
        inner = _strip_env_tokens(current[1:])
        yield from _iter_unwrapped_commands(inner, powershell=powershell, depth=depth + 1)
        return
    if runner == "sudo":
        inner = _strip_sudo_tokens(current[1:])
        yield from _iter_unwrapped_commands(inner, powershell=powershell, depth=depth + 1)
        return
    if runner in {"command", "nohup", "time", "exec", "nice", "timeout", "setsid"}:
        inner = _strip_generic_wrapper(runner, current[1:])
        yield from _iter_unwrapped_commands(inner, powershell=powershell, depth=depth + 1)
        return
    if runner in _POSIX_SHELL_RUNNERS:
        payload_idx = posix_shell_payload_index(current)
        if payload_idx is not None and payload_idx < len(current):
            payload = current[payload_idx]
            if payload and not payload.startswith("\x00"):
                for nested_segment in _tokenize_fallback_segments(payload, powershell=False):
                    yield from _iter_unwrapped_commands(nested_segment, powershell=False, depth=depth + 1)
        return
    if runner in _POWERSHELL_RUNNERS:
        for idx in range(1, len(current) - 1):
            if current[idx].casefold() in {"-c", "-command"}:
                payload = current[idx + 1]
                if payload and not payload.startswith("\x00"):
                    for nested_segment in _tokenize_fallback_segments(payload, powershell=True):
                        yield from _iter_unwrapped_commands(nested_segment, powershell=True, depth=depth + 1)
                break


def _safe_join(cwd: ExecutorPath, raw_path: str) -> ExecutorPath | None:
    cleaned = raw_path.strip().strip("\"'")
    if not cleaned or cleaned.startswith("\x00"):
        return None
    try:
        return cwd.joinpath(cleaned)
    except Exception:
        return None


def _accesses(command, cwd: ExecutorPath, *, powershell: bool):
    from backend.permissions.powershell_ast import parse_literal_commands as parse_powershell
    from backend.permissions.shell_ast import parse_literal_commands as parse_shell

    seen: set[tuple[str, str]] = set()

    def _emit(kind: str, raw_path: str):
        joined = _safe_join(cwd, raw_path)
        if joined is None:
            return None
        key = (kind, joined.uri)
        if key in seen:
            return None
        seen.add(key)
        return kind, joined

    parsed = (parse_powershell if powershell else parse_shell)(command)
    command_vectors: list[list[str]]
    used_fallback = False
    if parsed is not None and parsed.commands:
        # Traverse ALL parsed commands (shell_ast collects commands in reverse DFS order
        # and appends unwrapped wrapper payloads after outer wrappers).
        command_vectors = list(parsed.commands)
    else:
        used_fallback = True
        command_vectors = _tokenize_fallback_segments(command, powershell=powershell)

    for raw_tokens in command_vectors:
        for tokens in _iter_unwrapped_commands(raw_tokens, powershell=powershell):
            script = _extract_script_candidate(tokens)
            if script is not None:
                emitted = _emit("script", script)
                if emitted is not None:
                    yield emitted
            if used_fallback and tokens and _normalized_command_name(tokens[0]) in _READ_COMMANDS:
                for arg in tokens[1:]:
                    if arg == "--" or arg.startswith("-"):
                        continue
                    emitted = _emit("document", arg)
                    if emitted is not None:
                        yield emitted

    for action in parse_command_actions(command, cwd.native, powershell=powershell):
        if action["type"] == "read":
            emitted = _emit("document", action["path"])
            if emitted is not None:
                yield emitted


def _detect_from_accesses(
    skill_manager,
    accesses: tuple[tuple[str, ExecutorPath], ...],
    *,
    environment_id: str,
    platform_os: str | None,
) -> ImplicitSkillInvocation | None:
    if environment_id == "local":
        metas = skill_manager.list_metas()
        for kind, access in accesses:
            candidate = Path(access.native).resolve()
            for meta in metas:
                main = meta.source_path.resolve()
                matches = candidate == main if kind == "document" else candidate.is_relative_to((main.parent / "scripts").resolve())
                if matches:
                    scope = {"workspace": "repo", "builtin": "system", "managed": "admin"}.get(meta.source_level, "user")
                    return ImplicitSkillInvocation(meta.name, str(main), environment_id, "host", scope)
    catalog = skill_manager.executor_catalog
    if catalog is not None:
        for kind, access in accesses:
            for entry in catalog.entries:
                if not entry.enabled or entry.environment_id != environment_id:
                    continue
                main = ExecutorPath.parse(entry.main_path, platform_os=platform_os)
                if access == main if kind == "document" else access.is_relative_to(main.parent.joinpath("scripts")):
                    return ImplicitSkillInvocation(entry.name, entry.main_resource, environment_id, "executor")
    return None


def detect_implicit_skill_invocation(skill_manager, command: str, cwd_uri: str, *, environment_id: str,
    platform_os: str | None) -> ImplicitSkillInvocation | None:
    cwd = ExecutorPath.parse(cwd_uri, platform_os=platform_os)
    accesses = tuple(_accesses(command, cwd, powershell=platform_os == "windows"))
    return _detect_from_accesses(
        skill_manager,
        accesses,
        environment_id=environment_id,
        platform_os=platform_os,
    )


def admit_implicit_skill_invocation(*, tool_name: str, args: dict, tool_context, context_builder) -> ImplicitSkillInvocation | None:
    if tool_name not in {"run_command", "read_file"} or tool_context.run_context is None or tool_context.run_context.skill_manager is None:
        return None
    environment = tool_context.turn_environment
    if environment is not None:
        environment_id = environment.selection.environment_id
        platform_os = environment.peer_info.get("platformOs")
        cwd_raw = args.get("cwd") if tool_name == "run_command" and args.get("cwd") else environment.selection.cwd
        cwd = ExecutorPath.resolve(cwd_raw, cwd_uri=environment.selection.cwd, platform_os=platform_os)
    else:
        import os

        environment_id = tool_context.environment_id
        if environment_id != "local":
            return None
        platform_os = "windows" if os.name == "nt" else "linux"
        root = tool_context.workspace_root or Path.cwd()
        cwd_raw = args.get("cwd") if tool_name == "run_command" else None
        cwd = ExecutorPath.resolve(cwd_raw or str(root), cwd_uri=Path(root).resolve().as_uri(), platform_os=platform_os)
    manager = tool_context.run_context.skill_manager
    if tool_name == "run_command":
        invocation = detect_implicit_skill_invocation(manager, args["command"], cwd.uri,
            environment_id=environment_id, platform_os=platform_os)
    else:
        raw_path = args.get("file_path") or args.get("path")
        if not isinstance(raw_path, str) or not raw_path.strip():
            return None
        access = ExecutorPath.resolve(raw_path.strip(), cwd_uri=cwd.uri, platform_os=platform_os)
        invocation = _detect_from_accesses(
            manager,
            (("document", access),),
            environment_id=environment_id,
            platform_os=platform_os,
        )
    if invocation is None or not tool_context.turn_id:
        return invocation
    if manager.record_implicit_invocation(tool_context.turn_id, invocation):
        if invocation.source_kind == "host":
            verified = verified_skill_path(invocation.resource)
            if verified is not None:
                context_builder.guardian_evidence.record_trusted_skill(tool_context.turn_id, verified)
    return invocation
