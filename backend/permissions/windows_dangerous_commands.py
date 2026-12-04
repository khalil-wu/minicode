"""Windows dangerous-command detection ported 1:1 from Codex ``windows_dangerous_commands.rs``.

Covers:
1. PowerShell / ``cmd /c`` / direct GUI ShellExecute URL launches
   (``Start-Process``, ``start``, ``saps``, ``Invoke-Item``, ``ii``,
   ``ShellExecute``, ``Shell.Application``, ``rundll32 url.dll,FileProtocolHandler``,
   ``mshta``, ``explorer.exe``, and browsers with HTTP(S) URLs);
2. ``powershell_commands_are_independent`` guard rejecting independent lowering
   when scripts contain ``|``, command-rebinding cmdlets/aliases
   (``Set-Alias``/``sal``/``New-Alias``/``nal``/``Set-Item``/``si``/``New-Item``/``ni``),
   or ShellExecute markers inside arguments;
3. ``has_force_delete_cmdlet`` catching ``Remove-Item`` / ``ri`` / ``rm`` / ``del`` /
   ``erase`` / ``rd`` / ``rmdir`` with ``-Force`` (even without ``-Recurse``);
4. ``is_dangerous_cmd`` + ``split_embedded_cmd_operators`` splitting unspaced
   ``&``/``&&``/``|``/``||`` and flagging ``start <url>``, ``del /f``, ``erase /f``,
   and ``rd /s /q`` / ``rmdir /s /q`` for any target.
"""

from __future__ import annotations

from collections.abc import Sequence
import re
import shlex
import sys
from urllib.parse import urlparse

_URL_CAPTURE_RE = re.compile(r'^[ "\'(\s]*([^\s"\');]+)[\s;\)]*$')

_POWERSHELL_EXECUTABLES = frozenset({"powershell", "powershell.exe", "pwsh", "pwsh.exe"})
_BROWSER_EXECUTABLES = frozenset({
    "chrome",
    "chrome.exe",
    "msedge",
    "msedge.exe",
    "firefox",
    "firefox.exe",
    "iexplore",
    "iexplore.exe",
})
_REBINDING_CMDLETS = frozenset({
    "set-alias",
    "sal",
    "new-alias",
    "nal",
    "set-item",
    "si",
    "new-item",
    "ni",
})
_SHELLEXECUTE_MARKERS = (
    "start-process",
    "invoke-item",
    "shellexecute",
    "shell.application",
)
_PS_URL_LAUNCHERS = frozenset({"start-process", "start", "saps", "invoke-item", "ii"})
_DELETE_CMDLETS = frozenset({"remove-item", "ri", "rm", "del", "erase", "rd", "rmdir"})
_SEG_SEPS = frozenset({";", "|", "&", "\n", "\r", "\t"})
_SOFT_SEPS = frozenset({"{", "}", "(", ")", "[", "]", ",", ";"})
_CMD_SEPARATORS = frozenset({"&", "&&", "|", "||"})
_OPAQUE_WRAPPERS = frozenset({"cmd", "cmd.exe", "wt", "wt.exe"})


def executable_basename(exe: str) -> str | None:
    """Return lowercased basename of *exe*, stripping path prefixes and drive prefixes."""
    if not exe:
        return None
    name = exe.replace("\\", "/").rsplit("/", 1)[-1]
    if not name:
        return None
    if len(name) >= 2 and name[0].isascii() and name[0].isalpha() and name[1] == ":":
        name = name[2:]
    return name.lower() if name else None


def is_powershell_executable(exe: str) -> bool:
    return executable_basename(exe) in _POWERSHELL_EXECUTABLES


def is_browser_executable(name: str) -> bool:
    return name.lower() in _BROWSER_EXECUTABLES


def looks_like_url(token: str) -> bool:
    """Return True if *token* is or embeds an ``http://`` or ``https://`` URL."""
    if not token:
        return False
    lower = token.lower()
    idx = lower.find("https://")
    if idx < 0:
        idx = lower.find("http://")
    urlish = token[idx:] if idx >= 0 else token
    match = _URL_CAPTURE_RE.match(urlish)
    candidate = match.group(1) if match else urlish
    try:
        parsed = urlparse(candidate)
    except ValueError:
        return False
    return parsed.scheme.lower() in {"http", "https"} and bool(parsed.netloc)


def args_have_url(args: Sequence[str]) -> bool:
    return any(looks_like_url(arg) for arg in args)


def split_embedded_cmd_operators(token: str) -> list[str]:
    """Split concatenated CMD operators so ``echo hi&del`` -> ``['echo hi', '&', 'del']``."""
    parts: list[str] = []
    start = 0
    idx = 0
    length = len(token)
    while idx < length:
        ch = token[idx]
        if ch in {"&", "|"}:
            if idx > start:
                parts.append(token[start:idx])
            if idx + 1 < length and token[idx + 1] == ch:
                op_len = 2
            else:
                op_len = 1
            parts.append(token[idx : idx + op_len])
            idx += op_len
            start = idx
            continue
        idx += 1
    if start < length:
        parts.append(token[start:])
    return [part for part in parts if part.strip()]


def powershell_commands_are_independent(script: str, commands: Sequence[Sequence[str]]) -> bool:
    """Return False when a PowerShell script must not be lowered into independent commands.

    Matches Codex ``windows_dangerous_commands.rs:45-77``:
    - Any ``|`` character in *script* (including quoted pipes and ``||``);
    - Any command starting with ``Set-Alias``/``sal``/``New-Alias``/``nal``/
      ``Set-Item``/``si``/``New-Item``/``ni``;
    - Any argument containing ``start-process``, ``invoke-item``,
      ``shellexecute``, or ``shell.application``.
    """
    if "|" in script:
        return False
    for words in commands:
        if not words:
            continue
        base = executable_basename(words[0])
        if base in _REBINDING_CMDLETS:
            return False
        for word in words[1:]:
            lowered = word.lower()
            if any(marker in lowered for marker in _SHELLEXECUTE_MARKERS):
                return False
    return True


def has_force_delete_cmdlet(tokens: Sequence[str]) -> bool:
    """Detect PowerShell force-delete cmdlets/aliases (``Remove-Item -Force`` etc.) in any segment."""
    segments: list[list[str]] = [[]]
    for tok in tokens:
        cur: list[str] = []
        for ch in tok:
            if ch in _SEG_SEPS:
                piece = "".join(cur).strip()
                if piece:
                    segments[-1].append(piece)
                cur.clear()
                if segments[-1]:
                    segments.append([])
            else:
                cur.append(ch)
        piece = "".join(cur).strip()
        if piece:
            segments[-1].append(piece)

    any_rebinding = False
    any_delete = False
    any_force = False
    for seg in segments:
        has_delete = False
        has_force = False
        for tok in seg:
            for atom in re.split(r"[{}()\[\],;]+", tok):
                cleaned = atom.strip().strip("'\"")
                if not cleaned:
                    continue
                low = cleaned.lower()
                base = executable_basename(low) or low
                if base in _REBINDING_CMDLETS:
                    any_rebinding = True
                if base in _DELETE_CMDLETS:
                    has_delete = True
                    any_delete = True
                if low == "-force" or low.startswith("-force:"):
                    has_force = True
                    any_force = True
        if has_delete and has_force:
            return True
    if any_rebinding and any_delete and any_force:
        return True
    return False


def _classify_powershell_words_reason(words: Sequence[str], *, opaque: bool) -> str:
    tokens_lc = [t.strip("'\"").lower() for t in words]
    if not tokens_lc:
        return ""
    first = executable_basename(tokens_lc[0]) or tokens_lc[0]
    has_url = args_have_url(words)

    if has_url:
        if opaque:
            for tok in tokens_lc:
                if (
                    tok in _PS_URL_LAUNCHERS
                    or "start-process" in tok
                    or "invoke-item" in tok
                ):
                    return "Windows PowerShell URL ShellExecute launch"
            if any("shellexecute" in tok or "shell.application" in tok for tok in tokens_lc):
                return "Windows PowerShell Shell.Application/ShellExecute URL launch"
        else:
            # Independent literal command: only words[0] is the command verb.
            # Never false-positive on prose/commit messages like
            # `git commit -m "fix Start-Process https://example.com"`.
            if (
                first in _PS_URL_LAUNCHERS
                or "start-process" in first
                or "invoke-item" in first
            ):
                return "Windows PowerShell URL ShellExecute launch"
            if "shellexecute" in first or "shell.application" in first:
                return "Windows PowerShell Shell.Application/ShellExecute URL launch"

    # Direct GUI/ShellExecute launcher verbs at position 0.
    if (
        first in {"rundll32", "rundll32.exe"}
        and any("url.dll,fileprotocolhandler" in tok for tok in tokens_lc[1:])
        and has_url
    ):
        return "Windows rundll32 FileProtocolHandler URL launch"
    if first in {"mshta", "mshta.exe"} and has_url:
        return "Windows mshta URL launch"
    if is_browser_executable(first) and has_url:
        return "Windows browser URL launch"
    if first in {"explorer", "explorer.exe"} and has_url:
        return "Windows explorer URL launch"

    if opaque:
        if has_force_delete_cmdlet(tokens_lc):
            return "Windows PowerShell force-delete cmdlet (-Force)"
    else:
        # Independent literal command: require verb in _DELETE_CMDLETS AND an actual
        # -Force / -Force:... flag token in arguments (never match `echo rm -force`).
        if first in _DELETE_CMDLETS and any(
            tok == "-force" or tok.startswith("-force:") for tok in tokens_lc[1:]
        ):
            return "Windows PowerShell force-delete cmdlet (-Force)"
    return ""


def is_dangerous_powershell_words(words: Sequence[str]) -> bool:
    return bool(_classify_powershell_words_reason(words, opaque=True))


def is_dangerous_powershell_literal_words(words: Sequence[str]) -> bool:
    opaque = bool(
        words
        and (
            is_powershell_executable(words[0])
            or executable_basename(words[0]) in _OPAQUE_WRAPPERS
        )
    )
    return bool(_classify_powershell_words_reason(words, opaque=opaque))


def _shlex_split_lenient(script: str) -> list[str] | None:
    try:
        return shlex.split(script, posix=True)
    except ValueError:
        try:
            return shlex.split(script, posix=False)
        except ValueError:
            parts = script.split()
            return parts if parts else None


def _parse_powershell_invocation(args: Sequence[str]) -> tuple[list[str], str | None] | None:
    if not args:
        return None
    idx = 0
    length = len(args)
    while idx < length:
        arg = args[idx]
        lower = arg.lower()
        if lower in {"-command", "/command", "-c"}:
            if idx + 2 != length:
                return None
            script = args[idx + 1]
            tokens = _shlex_split_lenient(script)
            if tokens is None:
                return None
            return tokens, script
        if lower.startswith("-command:") or lower.startswith("/command:"):
            if idx + 1 != length:
                return None
            _, script = arg.split(":", 1)
            tokens = _shlex_split_lenient(script)
            if tokens is None:
                return None
            return tokens, script
        if lower in {"-nologo", "-noprofile", "-noninteractive", "-mta", "-sta"} or lower.startswith("-"):
            idx += 1
            continue
        return list(args[idx:]), None
    return None


def _dangerous_powershell_reason(command: Sequence[str]) -> str:
    if not command:
        return ""
    exe, rest = command[0], command[1:]
    if not is_powershell_executable(exe):
        return ""
    parsed = _parse_powershell_invocation(rest)
    if parsed is None:
        return ""
    tokens, script = parsed
    if script is not None:
        from backend.permissions import powershell_ast
        from backend.permissions.shell_ast import DYNAMIC_WORD

        ast_parsed = powershell_ast.parse_literal_commands(
            powershell_ast.powershell_equivalent(script)
        )
        strictly_literal = (
            ast_parsed is not None
            and bool(ast_parsed.commands)
            and ast_parsed.dynamic_command_names == 0
            and all(DYNAMIC_WORD not in words for words in ast_parsed.commands)
            and powershell_commands_are_independent(script, ast_parsed.commands)
        )
        if strictly_literal:
            for words in ast_parsed.commands:
                opaque = bool(
                    words
                    and (
                        is_powershell_executable(words[0])
                        or executable_basename(words[0]) in _OPAQUE_WRAPPERS
                    )
                )
                reason = _classify_powershell_words_reason(words, opaque=opaque)
                if reason:
                    return reason
            return ""
    return _classify_powershell_words_reason(tokens, opaque=True)


def _dangerous_cmd_segments_reason(cmd_tokens: Sequence[str]) -> str:
    tokens: list[str] = []
    for tok in cmd_tokens:
        tokens.extend(split_embedded_cmd_operators(tok))

    segments: list[list[str]] = [[]]
    for tok in tokens:
        if tok in _CMD_SEPARATORS:
            if segments[-1]:
                segments.append([])
        else:
            segments[-1].append(tok)

    for segment in segments:
        if not segment:
            continue
        # If the first token contains spaces (e.g. from unspaced "echo hi&del /f x"),
        # split it further so the command verb and flags are inspected accurately.
        expanded: list[str] = []
        for piece in segment:
            if any(ch.isspace() for ch in piece):
                split_piece = _shlex_split_lenient(piece)
                expanded.extend(split_piece if split_piece else [piece])
            else:
                expanded.append(piece)
        if not expanded:
            continue
        cmd = expanded[0].strip("'\"").lower()
        base = executable_basename(cmd) or cmd
        if base == "start" and args_have_url(expanded):
            return "Windows cmd start URL ShellExecute launch"
        if base in {"del", "erase"} and any(a.lower() == "/f" for a in expanded[1:]):
            return "Windows cmd force delete (del/erase /f)"
        if (
            base in {"rd", "rmdir"}
            and any(a.lower() == "/s" for a in expanded[1:])
            and any(a.lower() == "/q" for a in expanded[1:])
        ):
            return "Windows cmd recursive quiet delete (rd/rmdir /s /q)"
        direct_reason = _direct_gui_launch_reason(expanded)
        if direct_reason:
            return direct_reason
    return ""


def _dangerous_cmd_reason(command: Sequence[str]) -> str:
    if not command:
        return ""
    exe, rest = command[0], command[1:]
    base = executable_basename(exe)
    if base not in {"cmd", "cmd.exe"}:
        return ""
    idx = 0
    found_flag = False
    while idx < len(rest):
        lower = rest[idx].lower()
        idx += 1
        if lower in {"/c", "/r", "-c"}:
            found_flag = True
            break
        if lower.startswith("/"):
            continue
        return ""
    if not found_flag:
        return ""
    remaining = list(rest[idx:])
    if not remaining:
        return ""
    if len(remaining) == 1:
        cmd_tokens = _shlex_split_lenient(remaining[0]) or [remaining[0]]
    else:
        cmd_tokens = remaining
    return _dangerous_cmd_segments_reason(cmd_tokens)


def _direct_gui_launch_reason(command: Sequence[str]) -> str:
    if not command:
        return ""
    exe, rest = command[0], command[1:]
    base = executable_basename(exe)
    if not base:
        return ""
    if base in {"explorer", "explorer.exe"} and args_have_url(rest):
        return "Windows explorer URL launch"
    if base in {"mshta", "mshta.exe"} and args_have_url(rest):
        return "Windows mshta URL launch"
    if (
        base in {"rundll32", "rundll32.exe"}
        and any("url.dll,fileprotocolhandler" in tok.lower() for tok in rest)
        and args_have_url(rest)
    ):
        return "Windows rundll32 FileProtocolHandler URL launch"
    if is_browser_executable(base) and args_have_url(rest):
        return "Windows browser URL launch"
    return ""


def _split_unquoted_cmd_segments(command: str) -> list[str]:
    """Split a command on unquoted ``&``/``&&``/``|``/``||`` preserving quoted strings intact."""
    parts: list[str] = []
    cur: list[str] = []
    quote = ""
    idx = 0
    length = len(command)
    while idx < length:
        ch = command[idx]
        if ch in {"'", '"'}:
            if not quote:
                quote = ch
            elif quote == ch:
                quote = ""
            cur.append(ch)
            idx += 1
            continue
        if not quote and ch in {"&", "|"}:
            seg = "".join(cur).strip()
            if seg:
                parts.append(seg)
            cur.clear()
            op = ch * 2 if (idx + 1 < length and command[idx + 1] == ch) else ch
            parts.append(op)
            idx += len(op)
            continue
        cur.append(ch)
        idx += 1
    tail = "".join(cur).strip()
    if tail:
        parts.append(tail)
    return parts


def is_dangerous_command_windows(command: Sequence[str]) -> bool:
    """Return True if argv *command* matches Codex's Windows dangerous-command policy."""
    return bool(windows_dangerous_command_reason(command))


def windows_dangerous_command_reason(command: str | Sequence[str]) -> str:
    """Return a non-empty reason string when *command* matches Windows dangerous rules."""
    if isinstance(command, str):
        stripped = command.strip()
        if not stripped:
            return ""
        tokens = _shlex_split_lenient(stripped)
        if not tokens:
            return ""
        reason = windows_dangerous_command_reason(tokens)
        if reason:
            return reason
        # Also evaluate bare PowerShell / CMD script strings passed directly to run_command.
        # Only engage opaque scanning on a bare string when it actually invokes a
        # PowerShell/Windows command, rebinding cmdlet, or ShellExecute expression
        # (so unrelated POSIX/git commands like `git commit -m "Start-Process https://..."`
        # or `echo rm -force` are never false-positived).
        first_base = executable_basename(tokens[0]) or tokens[0].lower()
        from backend.permissions import powershell_ast
        from backend.permissions.shell_ast import DYNAMIC_WORD

        ps_reason = ""
        ast_parsed = powershell_ast.parse_literal_commands(
            powershell_ast.powershell_equivalent(stripped)
        )
        strictly_literal = (
            ast_parsed is not None
            and bool(ast_parsed.commands)
            and ast_parsed.dynamic_command_names == 0
            and all(DYNAMIC_WORD not in words for words in ast_parsed.commands)
            and powershell_commands_are_independent(stripped, ast_parsed.commands)
        )
        if strictly_literal:
            for words in ast_parsed.commands:
                w_base = executable_basename(words[0]) if words else None
                if w_base == "start" and sys.platform != "win32":
                    continue
                opaque = bool(
                    words
                    and (
                        is_powershell_executable(words[0])
                        or w_base in _OPAQUE_WRAPPERS
                    )
                )
                ps_reason = _classify_powershell_words_reason(words, opaque=opaque)
                if ps_reason:
                    break
        else:
            # Non-independent or non-literal script: only run opaque PowerShell
            # classification when the script actually looks like PowerShell / Windows
            # execution (not a POSIX/git command carrying arbitrary quoted text).
            bare_ps_verbs = (
                _PS_URL_LAUNCHERS
                | _DELETE_CMDLETS
                | _REBINDING_CMDLETS
                | _POWERSHELL_EXECUTABLES
                | {"new-object", "invoke-expression", "iex", "rundll32", "rundll32.exe", "mshta", "mshta.exe", "explorer", "explorer.exe"}
                | _BROWSER_EXECUTABLES
            )
            has_ps_head = (
                first_base in bare_ps_verbs
                or any(first_base.startswith(p) for p in ("start-process(", "invoke-item("))
                or (
                    ast_parsed is not None
                    and any(
                        (executable_basename(w[0]) or "") in bare_ps_verbs
                        for w in ast_parsed.commands
                        if w
                    )
                )
                or (
                    stripped.startswith("(")
                    and ("shell.application" in stripped.lower() or "shellexecute" in stripped.lower())
                )
            )
            if has_ps_head and (first_base != "start" or sys.platform == "win32"):
                ps_reason = _classify_powershell_words_reason(tokens, opaque=True)
        if ps_reason:
            return ps_reason
        # Check bare Windows CMD destructive patterns (del /f, erase /f, rd /s /q, rmdir /s /q)
        # including unspaced operators like `echo hi&del /f file.txt`.
        # Guard against quoted strings inside non-cmd commands (e.g. `git commit -m "a&del /f x"`)
        # by only splitting unquoted tokens or checking tokens when command head/separator is outside quotes.
        if first_base in {"cmd", "cmd.exe", "del", "erase", "rd", "rmdir"} or (
            sys.platform == "win32" and first_base == "start"
        ):
            cmd_reason = _dangerous_cmd_segments_reason(tokens)
            if cmd_reason:
                if "cmd start URL" in cmd_reason and sys.platform != "win32":
                    return ""
                return cmd_reason
        else:
            # Check top-level unquoted `&` / `&&` / `|` / `||` compound tail segments
            # like `echo hi&del /f file.txt` without splitting inside quoted arguments.
            unquoted_segments = _split_unquoted_cmd_segments(stripped)
            if len(unquoted_segments) >= 2:
                cmd_reason = _dangerous_cmd_segments_reason(unquoted_segments)
                if cmd_reason:
                    if "cmd start URL" in cmd_reason and sys.platform != "win32":
                        return ""
                    return cmd_reason
        return ""

    argv = [str(part) for part in command]
    if not argv:
        return ""
    reason = _dangerous_powershell_reason(argv)
    if reason:
        return reason
    reason = _dangerous_cmd_reason(argv)
    if reason:
        return reason
    return _direct_gui_launch_reason(argv)


__all__ = [
    "args_have_url",
    "executable_basename",
    "has_force_delete_cmdlet",
    "is_browser_executable",
    "is_dangerous_command_windows",
    "is_dangerous_powershell_literal_words",
    "is_dangerous_powershell_words",
    "is_powershell_executable",
    "looks_like_url",
    "powershell_commands_are_independent",
    "split_embedded_cmd_operators",
    "windows_dangerous_command_reason",
]
