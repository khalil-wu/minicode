"""Content-level permission rules for MiniCode tools.

Rules match a tool's content (command text or file path) instead of only its
name. Examples::

    run_command(npm run:*)
    edit_file(src/**)
    read_file(config.toml)
    run_command

The parser and matcher are the only authority for content-rule evaluation.
"""

from __future__ import annotations

import re
import shlex
import sys
from dataclasses import dataclass
from fnmatch import fnmatch
from typing import Any

from backend.permissions.powershell_ast import command_readings
from backend.permissions.patterns import tool_policy_pattern_matches

_LEGACY_TOOL_NAMES = frozenset({"bash", "edit", "read", "write", "shell"})
_PROTOCOL_COMMAND_NAMES = frozenset({"terminal.exec", "terminal_exec"})

# fnmatch patterns for tools whose content is a shell command vs a file path.
_COMMAND_TOOL_GLOBS: tuple[str, ...] = ("run_command", "terminal_*")

# Characters that end one simple command. Redirections and subshell parens are
# included so a deny rule still sees the command on either side of them.
_SUBCOMMAND_SEPARATORS = frozenset({";", "|", "&", "`", "\n", "<", ">", "(", ")"})
# PowerShell is the Windows shell and does not use backslash as an escape, so
# treating `C:\path\&cmd` as an escaped `&` would hide a real separator.
_BACKSLASH_ESCAPES = sys.platform != "win32"
_FILE_TOOL_GLOBS: tuple[str, ...] = (
    "read_file",
    "write_file",
    "edit_file",
    "save_*",
    "apply_patch",
    "notebook_edit",
    "multi_env_copy_file",
    "list_files",
    "glob_files",
    "grep_files",
    "view_image",
)

_RULE_RE = re.compile(r"^([A-Za-z_][\w*?.:%@/\-\[\]!]*)\s*(?:\((.*)\))?$", re.DOTALL)

_UNSAFE_COMMAND_WRAPPERS = frozenset(
    {
        "bash", "sh", "zsh", "dash", "ksh", "fish", "csh", "tcsh",
        "cmd", "cmd.exe", "powershell", "powershell.exe", "pwsh", "pwsh.exe",
        "env", "sudo", "doas", "pkexec", "xargs", "timeout", "nice", "nohup",
        "time", "stdbuf", "setsid", "command", "builtin",
    }
)


@dataclass(frozen=True)
class ContentRule:
    """A parsed ``Tool(content)`` rule.

    ``tool_glob`` is an fnmatch pattern over the canonical tool name.
    ``content`` is ``None`` for a whole-tool rule, otherwise the content
    matcher (a ``prefix:*`` prefix spec for commands, or a glob for paths).
    """

    tool_glob: str
    content: str | None
    raw: str


def _resolve_tool(token: str) -> str:
    clean = token.strip()
    if clean.lower() in _LEGACY_TOOL_NAMES:
        raise ValueError(
            f"Legacy permission tool name {clean!r} is not supported; use the canonical MiniCode tool name."
        )
    if clean.casefold() in _PROTOCOL_COMMAND_NAMES:
        raise ValueError(
            f"Protocol command {clean!r} is not a MiniCode tool; use run_command for command permissions."
        )
    return clean


def parse_content_rule(raw: str) -> ContentRule | None:
    """Parse a ``Tool(content)`` rule string. Returns None if blank/invalid."""
    s = raw.strip()
    if not s or s.startswith("#"):
        return None
    match = _RULE_RE.match(s)
    if not match:
        return None
    tool_token, content = match.group(1), match.group(2)
    tool_glob = _resolve_tool(tool_token)
    if content is None:
        return ContentRule(tool_glob=tool_glob, content=None, raw=raw)
    content = content.strip()
    if content == "":
        return ContentRule(tool_glob=tool_glob, content=None, raw=raw)
    return ContentRule(tool_glob=tool_glob, content=content, raw=raw)


def parse_content_rules(raw_rules: list[str]) -> list[ContentRule]:
    """Parse a list of rule strings, skipping blanks and comments.

    A rule that does not parse is rejected rather than dropped: silently
    discarding it deletes a security rule the user believes is in force — one
    missing parenthesis in a deny rule would re-permit the command it names.
    The dialog-authored path (config.add_permission_content_rule) already
    raises on the same input.
    """
    parsed: list[ContentRule] = []
    for raw in raw_rules:
        text = str(raw or "").strip()
        if not text or text.startswith("#"):
            continue
        rule = parse_content_rule(text)
        if rule is None:
            raise ValueError(f"Invalid permission content rule: {raw!r}")
        parsed.append(rule)
    return parsed


def _is_command_tool(tool_name: str) -> bool:
    return any(fnmatch(tool_name, pattern) for pattern in _COMMAND_TOOL_GLOBS)


def _is_file_tool(tool_name: str) -> bool:
    return any(fnmatch(tool_name, pattern) for pattern in _FILE_TOOL_GLOBS)


def _tool_rule_matches(tool_name: str, pattern: str) -> bool:
    return tool_policy_pattern_matches(tool_name, pattern)


def _extract_contents(tool_name: str, args: dict[str, Any] | None) -> list[str]:
    if not args:
        return []
    if _is_command_tool(tool_name):
        value = str(args.get("command") or args.get("cmd") or "")
        return [value] if value else []
    if _is_file_tool(tool_name):
        if tool_name == "apply_patch":
            patch_text = str(args.get("patch") or "")
            paths: list[str] = []
            if patch_text:
                from backend.tools.apply_patch_parser import patch_target_paths

                try:
                    paths.extend(str(p) for p in patch_target_paths(patch_text) if str(p or "").strip())
                except Exception:
                    pass
            for key in ("file_path", "path"):
                candidate = str(args.get(key) or "").strip()
                if candidate and candidate not in paths:
                    paths.append(candidate)
            return paths
        if tool_name == "multi_env_copy_file":
            paths = []
            for key in ("source_path", "destination_path", "src", "dst", "file_path", "path"):
                candidate = str(args.get(key) or "").strip()
                if candidate and candidate not in paths:
                    paths.append(candidate)
            return paths
        if tool_name == "notebook_edit":
            for key in ("notebook_path", "file_path", "path"):
                candidate = str(args.get(key) or "").strip()
                if candidate:
                    return [candidate]
            return []
        if tool_name == "view_image":
            for key in ("path", "file_path", "image_path"):
                candidate = str(args.get(key) or "").strip()
                if candidate:
                    return [candidate]
            return []
        for key in ("file_path", "path", "directory", "root"):
            candidate = str(args.get(key) or "").strip()
            if candidate:
                return [candidate]
        return []
    return []


def _extract_content(tool_name: str, args: dict[str, Any] | None) -> str:
    values = _extract_contents(tool_name, args)
    return values[0] if values else ""


def command_prefix_uses_unsafe_wrapper(prefix: str) -> bool:
    """Reject wrapper prefixes even when the binary is path-qualified."""
    parts = prefix.strip().split(maxsplit=1)
    if not parts:
        return False
    first = parts[0].strip("'\"")
    binary = re.split(r"[/\\]", first)[-1].lower()
    return binary in _UNSAFE_COMMAND_WRAPPERS


def _content_pattern_matches(
    pattern: str,
    value: str,
    *,
    is_command: bool,
    backslash_escapes: bool | None = None,
) -> bool:
    """Match a content pattern against the extracted value.

    For commands, ``prefix:*`` is the cc prefix syntax (startswith). Everything
    else (commands and paths) uses fnmatch globbing — fnmatch's ``*`` spans path
    separators, which is appropriately permissive for permission rules.
    """
    if not value:
        return False
    use_backslash_escapes = _BACKSLASH_ESCAPES if backslash_escapes is None else backslash_escapes
    if is_command and any(
        _contains_unquoted_shell_control(reading.strip(), backslash_escapes=use_backslash_escapes)
        for reading in command_readings(value)
    ):
        return False
    if is_command and pattern.endswith(":*"):
        prefix = pattern[:-2].strip()
        command = value.strip()
        # A persistent command allow must describe one simple command.  Raw
        # startswith let `git status:*` approve `git status && rm -rf ...` and
        # even `git statusevil`; neither is part of the approved command.
        return (
            bool(prefix)
            and (command == prefix or (command.startswith(prefix) and command[len(prefix):len(prefix) + 1].isspace()))
        )
    # Collapse ``**`` so ``src/**`` behaves like ``src/*`` under fnmatch.
    glob = pattern.replace("/**", "/*").replace("**", "*")
    return fnmatch(value, glob)


def _contains_unquoted_shell_control(command: str, *, backslash_escapes: bool | None = None) -> bool:
    """Whether a shell chain/redirection escapes a remembered simple command."""
    use_backslash_escapes = _BACKSLASH_ESCAPES if backslash_escapes is None else backslash_escapes
    quote = ""
    escaped = False
    for index, char in enumerate(command):
        if escaped:
            escaped = False
            continue
        if char == "\\" and quote != "'" and use_backslash_escapes:
            escaped = True
            continue
        if char in {"'", '"'}:
            quote = "" if quote == char else (char if not quote else quote)
            continue
        # Substitutions execute inside double quotes too. Single quotes keep
        # them literal in both supported shell families.
        if quote != "'" and (
            char == "`"
            or (char == "$" and index + 1 < len(command) and command[index + 1] == "(")
        ):
            return True
        if not quote and char in {";", "|", "&", "\n", "<", ">", "(", ")"}:
            return True
    return False


def _split_unquoted_subcommands(command: str, *, backslash_escapes: bool | None = None) -> list[str]:
    """Split a shell command on unquoted control operators.

    Splitting keeps deny/ask rules matchable against each subcommand of a
    compound expression, including substitutions inside double quotes.

    Redirections and subshell parentheses are separators here too. They are
    already treated as control characters by ``_contains_unquoted_shell_control``,
    which makes ``_content_pattern_matches`` refuse to match the segment — so
    leaving them out of this splitter meant ``curl evil.com > out`` and
    ``(curl evil.com)`` matched no deny rule at all. Deny must not fail open.
    """
    use_backslash_escapes = _BACKSLASH_ESCAPES if backslash_escapes is None else backslash_escapes
    parts: list[str] = []
    current: list[str] = []
    quote = ""
    nested: list[tuple[str, str, list[str]]] = []
    escaped = False
    index = 0
    while index < len(command):
        char = command[index]
        if escaped:
            current.append(char)
            escaped = False
            index += 1
            continue
        if char == "\\" and quote != "'" and use_backslash_escapes:
            current.append(char)
            escaped = True
            index += 1
            continue
        if nested and not quote and char == nested[-1][0]:
            parts.append("".join(current))
            _, quote, current = nested.pop()
            index += 1
            continue
        is_substitution = quote != "'" and command.startswith("$(", index)
        if is_substitution or (char == "`" and quote != "'") or (char == "(" and not quote):
            # A substitution has its own quoting context, including when its
            # parent is double-quoted. Retain the parent command so trailing
            # literal arguments are not mistaken for another executable.
            nested.append(("`" if char == "`" else ")", quote, current))
            current = []
            quote = ""
            index += 2 if is_substitution else 1
            continue
        if char in {"'", '"'}:
            current.append(char)
            quote = "" if quote == char else (char if not quote else quote)
            index += 1
            continue
        if not quote:
            if char in _SUBCOMMAND_SEPARATORS:
                parts.append("".join(current))
                current = []
                if char in {";", "\n"}:
                    index += 1
                    continue
                # Keep |, ||, &&, $( as separators between subcommands; the
                # operators themselves are not part of either side.
                index += 1
                while index < len(command) and command[index] in {"|", "&", " ", "\t"}:
                    index += 1
                continue
        current.append(char)
        index += 1
    parts.append("".join(current))
    return [part.strip() for part in parts if part.strip()]


# Allow-side wrapper stripping MUST NEVER strip `env VAR=val` (or sudo/doas/pkexec),
# because environment injection (LD_PRELOAD, PATH, GIT_EXTERNAL_DIFF, NODE_OPTIONS, ...)
# hijacks otherwise-allowed binaries.
_SAFE_WRAPPER_RE = re.compile(
    r"^(?:timeout\s+\S+|nice\s+\S+|nohup|time|stdbuf\s+\S+|setsid|command|builtin)\s+"
)
_ENV_ASSIGN_RE = re.compile(r"^[A-Za-z_]\w*=\S*\s+")

_DENY_SIMPLE_WRAPPERS = frozenset({"nohup", "time", "setsid", "command", "builtin", "exec", "caffeinate"})
_DENY_WRAPPER_VALUE_FLAGS: dict[str, frozenset[str]] = {
    "timeout": frozenset({"-k", "--kill-after", "-s", "--signal"}),
    "nice": frozenset({"-n", "--adjustment"}),
    "stdbuf": frozenset({"-i", "-o", "-e", "--input", "--output", "--error"}),
    "env": frozenset({"-u", "--unset", "-C", "--chdir", "-S", "--split-string", "--block-signal", "--default-signal", "--ignore-signal"}),
    "sudo": frozenset({"-u", "--user", "-g", "--group", "-C", "--close-from", "-D", "--chdir", "-h", "--host", "-p", "--prompt", "-r", "--role", "-t", "--type", "-T", "--command-timeout", "-U", "--other-user"}),
    "doas": frozenset({"-u", "-C"}),
    "pkexec": frozenset({"--user"}),
}
_WORD_SPAN_RE = re.compile(r"""'[^']*'|"[^"]*"|\S+""")


def _strip_deny_wrapper_once(candidate: str) -> str:
    """Strip one wrapper invocation (including multi-arg flags & env/sudo) for deny/ask matching."""
    matches = list(_WORD_SPAN_RE.finditer(candidate))
    if len(matches) < 2:
        return ""
    first_raw = matches[0].group(0).strip("'\"")
    binary = re.split(r"[/\\]", first_raw)[-1].lower()
    if binary in _DENY_SIMPLE_WRAPPERS:
        idx = 1
        while idx < len(matches) and matches[idx].group(0).startswith("-"):
            tok = matches[idx].group(0)
            idx += 1
            if tok == "--":
                break
        if idx < len(matches):
            return candidate[matches[idx].start() :].strip()
        return ""
    value_flags = _DENY_WRAPPER_VALUE_FLAGS.get(binary)
    if value_flags is None:
        return ""
    idx = 1
    duration_seen = binary != "timeout"
    while idx < len(matches):
        tok = matches[idx].group(0)
        if tok == "--":
            idx += 1
            break
        if tok.startswith("-"):
            opt = tok.split("=", 1)[0]
            if opt in value_flags and "=" not in tok:
                idx += 2
            else:
                idx += 1
            continue
        if binary in {"env", "sudo"} and re.match(r"^[A-Za-z_]\w*=", tok):
            idx += 1
            continue
        if not duration_seen:
            duration_seen = True
            idx += 1
            continue
        break
    if idx < len(matches):
        return candidate[matches[idx].start() :].strip()
    return ""


def _deny_match_candidates(subcommand: str) -> list[str]:
    """Strip wrappers (including multi-arg options, env, sudo) and leading env vars for deny/ask rules."""
    candidates = [subcommand]
    seen = {subcommand}
    # ``curl$IFS evil.com`` runs curl, but a ``curl:*`` prefix rule requires the
    # command name to be followed by whitespace. Offer the word-split form so a
    # deny rule cannot be evaded by substituting the separator.
    if "$IFS" in subcommand or "${IFS}" in subcommand:
        normalized = subcommand.replace("${IFS}", " ").replace("$IFS", " ")
        if normalized not in seen:
            candidates.append(normalized)
            seen.add(normalized)
    start = 0
    while start < len(candidates):
        end = len(candidates)
        for position in range(start, end):
            candidate = candidates[position]
            for stripped in (
                _strip_deny_wrapper_once(candidate),
                _SAFE_WRAPPER_RE.sub("", candidate, count=1).strip(),
                _ENV_ASSIGN_RE.sub("", candidate, count=1).strip(),
            ):
                if stripped and stripped not in seen:
                    candidates.append(stripped)
                    seen.add(stripped)
        start = end
    return candidates


def _powershell_host(shell: str | None) -> bool:
    """Whether PowerShell reads the command text instead of a POSIX shell.

    This follows command_shell_argv/executor_shell_argv: an explicit ``shell``
    names the host, otherwise the controller platform selects PowerShell on
    Windows.
    """
    if shell is None:
        return sys.platform == "win32"
    name = re.split(r"[/\\]", str(shell).strip())[-1].lower()
    for suffix in (".exe", ".cmd", ".bat", ".com"):
        if name.endswith(suffix):
            name = name[: -len(suffix)]
    return name in {"powershell", "pwsh"}


def _literal_restriction_candidates(command: str, *, shell: str | None) -> list[str]:
    from backend.permissions import powershell_ast, shell_ast
    from backend.permissions.argv_rules import strip_transparent_prefixes
    from backend.permissions.shell_ast import DYNAMIC_WORD

    # POSIX wrapper lowering (sudo/env/xargs) applies to any host that can run
    # those binaries. A PowerShell host also needs the PowerShell lowering:
    # Source exec_policy.rs parses the script with it, and the Bash AST cannot
    # read ``& 'echo' audit`` as echo. Restrictions take every reading.
    parsers = [shell_ast, powershell_ast] if _powershell_host(shell) else [shell_ast]
    candidates = []
    for parser in parsers:
        parsed = parser.parse_literal_commands(command)
        if parsed is None:
            continue
        for argv in parsed.commands:
            unwrapped = strip_transparent_prefixes(argv)
            if unwrapped and unwrapped[0] != DYNAMIC_WORD:
                candidates.append(shlex.join(unwrapped))
    return candidates


def _safe_wrapper_candidates(command: str) -> list[str]:
    """cc's allow-side stripSafeWrappers fixed point (wrappers only)."""
    candidates = [command]
    seen = {command}
    start = 0
    while start < len(candidates):
        end = len(candidates)
        for position in range(start, end):
            candidate = candidates[position]
            stripped = _SAFE_WRAPPER_RE.sub("", candidate, count=1).strip()
            if stripped and stripped not in seen:
                candidates.append(stripped)
                seen.add(stripped)
        start = end
    return candidates


def rule_matches_call(
    rule: ContentRule,
    tool_name: str,
    args: dict[str, Any] | None,
    *,
    effect: str = "allow",
    policy_aliases: tuple[str, ...] = (),
    shell: str | None = None,
) -> bool:
    """True if ``rule`` matches a tool call (tool name + content).

    ``effect`` is the rule's outcome ("deny", "ask", or "allow") and selects
    MiniCode's compound-command semantics: deny/ask rules match any subcommand of a
    compound expression (with env/wrapper prefixes stripped), while allow rules
    only ever match a single non-compound command. ``shell`` names the host
    shell that reads a command (the captured executor shell when known) and
    selects the literal-command parser.
    """
    if not any(_tool_rule_matches(name, rule.tool_glob) for name in (tool_name, *policy_aliases)):
        return False
    if rule.content is None:
        return True  # whole-tool rule
    values = _extract_contents(tool_name, args)
    if not values:
        return False
    if not _is_command_tool(tool_name):
        if effect in {"deny", "ask"}:
            return any(_content_pattern_matches(rule.content, val, is_command=False) for val in values)
        return all(_content_pattern_matches(rule.content, val, is_command=False) for val in values)

    value = values[0]
    effective_shell = shell if shell is not None else (args or {}).get("shell")
    backslash_escapes = (
        _BACKSLASH_ESCAPES if effective_shell is None else not _powershell_host(effective_shell)
    )

    if effect in {"deny", "ask"}:
        return any(
            _content_pattern_matches(
                rule.content,
                candidate,
                is_command=True,
                backslash_escapes=backslash_escapes,
            )
            for reading in command_readings(value)
            for subcommand in _split_unquoted_subcommands(
                reading, backslash_escapes=backslash_escapes
            )
            for candidate in _deny_match_candidates(subcommand)
        ) or any(
            _content_pattern_matches(
                rule.content,
                candidate,
                is_command=True,
                backslash_escapes=backslash_escapes,
            )
            for candidate in _literal_restriction_candidates(value, shell=effective_shell)
        )
    # Strip only the SAFE wrapper list for allow rules. Bare env prefixes and
    # `env VAR=val ...` stay literal, so run_command(npm install:*) matches
    # "timeout 10 npm install" but never "FOO=1 npm install" or "env FOO=1 npm install".
    return any(
        _content_pattern_matches(
            rule.content,
            candidate,
            is_command=True,
            backslash_escapes=backslash_escapes,
        )
        for candidate in _safe_wrapper_candidates(value)
    )
