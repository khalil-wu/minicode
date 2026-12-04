"""Literal command extraction from PowerShell scripts.

On Windows the command tool runs its script under PowerShell, so a model may
write ``Remove-Item -Recurse C:\\``, ``rm -rf /`` (an alias), or a mix of the
two. This module lowers every ``command`` node of a PowerShell parse into an
argv-like word list the same way :mod:`backend.permissions.shell_ast` does for
POSIX shells: quoting resolved, words that only exist after evaluation
(variables, sub-expressions, script blocks) replaced by ``DYNAMIC_WORD``.

Like the POSIX extractor this identifies dangerous literal commands and must
never be used to prove a script safe: unparseable input yields ``None`` and
callers stay on their string-level floor.
"""

from __future__ import annotations

import base64
import re
import shlex
import threading
from typing import Any

from backend.permissions.shell_ast import DYNAMIC_WORD, MAX_WRAPPER_DEPTH, LiteralShell
from backend.permissions.windows_dangerous_commands import (
    powershell_commands_are_independent,
    split_embedded_cmd_operators,
)

try:
    import tree_sitter as _ts
    import tree_sitter_powershell as _ts_ps

    _AVAILABLE = True
except Exception:  # pragma: no cover - exercised only without the wheels
    _ts = None
    _ts_ps = None
    _AVAILABLE = False

_POWERSHELL_HOSTS = frozenset({"powershell", "pwsh"})
_CMD_HOSTS = frozenset({"cmd"})
_DYNAMIC_KINDS = frozenset({
    "variable",
    "sub_expression",
    "script_block_expression",
    "script_block",
    "invokation_expression",
    "member_access",
    "parenthesized_expression",
    "hashtable_expression",
    "cast_expression",
})
_CMD_SEPARATORS = re.compile(r"\s*(?:&&|\|\||&|\|)\s*")

_parser_lock = threading.Lock()
_parser: Any = None

# PowerShell's tokenizer treats typographic quotes as the ASCII quote
# characters, the en/em dash and horizontal bar as the parameter dash, and a
# lone carriage return as a newline. Classifying the ASCII spelling therefore
# judges exactly the script PowerShell will run.
_POWERSHELL_EQUIVALENTS = str.maketrans({
    **dict.fromkeys(map(chr, (0x2018, 0x2019, 0x201A, 0x201B)), "'"),
    **dict.fromkeys(map(chr, (0x201C, 0x201D, 0x201E)), '"'),
    **dict.fromkeys(map(chr, (0x2013, 0x2014, 0x2015)), "-"),
})


def powershell_equivalent(script: str) -> str:
    """Spell *script* the way PowerShell's tokenizer reads it."""
    return script.replace("\r\n", "\n").replace("\r", "\n").translate(_POWERSHELL_EQUIVALENTS)


def command_readings(command: str) -> tuple[str, ...]:
    """Every spelling of *command* a host shell may act on.

    POSIX shells keep typographic quotes, dashes and a lone CR literal while
    PowerShell reads them as syntax, so a rule must hold for both readings.
    """
    equivalent = powershell_equivalent(command)
    return (command,) if equivalent == command else (command, equivalent)


def is_available() -> bool:
    return _AVAILABLE


def _get_parser() -> Any:
    global _parser
    if _parser is None:
        _parser = _ts.Parser(_ts.Language(_ts_ps.language()))
    return _parser


_ALLOWED_INDEPENDENT_KINDS = frozenset({
    "program",
    "statement_list",
    "pipeline",
    "pipeline_chain",
    "pipeline_chain_tail",
    "command",
    "command_name",
    "command_elements",
    "command_argument_sep",
    "command_parameter",
    "generic_token",
    "array_literal_expression",
    "unary_expression",
    "string_literal",
    "verbatim_string_characters",
    "expandable_string_literal",
    "integer_literal",
    "decimal_integer_literal",
    "comment",
    "empty_statement",
    "expression_with_unary_operator",
})

_BACKTICK_ESCAPES: dict[str, str] = {
    "0": "\0",
    "a": "\a",
    "b": "\b",
    "f": "\f",
    "n": "\n",
    "r": "\r",
    "t": "\t",
    "v": "\v",
}


def _decode_powershell_bare_word(text: str) -> str | None:
    """Decode PowerShell backtick escapes (`powershell_tree_sitter.rs:399-439`).

    Rejects trailing backticks and version-dependent `` `e `` escapes (returns None).
    """
    if "`" not in text:
        return text
    out: list[str] = []
    idx = 0
    length = len(text)
    while idx < length:
        ch = text[idx]
        if ch == "`":
            if idx + 1 >= length:
                return None
            nxt = text[idx + 1]
            if nxt == "e":
                return None
            out.append(_BACKTICK_ESCAPES.get(nxt, nxt))
            idx += 2
            continue
        out.append(ch)
        idx += 1
    return "".join(out)


def _has_requires_directive(root: Any, source: bytes) -> bool:
    stack = [root]
    while stack:
        node = stack.pop()
        if node.type == "comment":
            text = _text(node, source).lstrip().lower()
            if text.startswith("#requires"):
                return True
        stack.extend(node.named_children)
    return False


def _has_using_declaration(root: Any, source: bytes) -> bool:
    stack = [root]
    while stack:
        node = stack.pop()
        if node.type in {"using_statement", "using_expression"}:
            return True
        stack.extend(node.named_children)
    return False


def _has_unrecognized_independent_kind(root: Any) -> bool:
    stack = [root]
    while stack:
        node = stack.pop()
        if node.is_named and node.type not in _ALLOWED_INDEPENDENT_KINDS:
            return True
        stack.extend(node.named_children)
    return False


def _source_is_covered_by_commands(source: bytes, command_ranges: list[tuple[int, int]]) -> bool:
    """Verify bytes outside lowered command nodes are only known whitespace/separators/comments."""
    if not command_ranges:
        return False
    sorted_ranges = sorted(command_ranges)
    idx = 0
    range_idx = 0
    length = len(source)
    while idx < length:
        if range_idx < len(sorted_ranges) and idx == sorted_ranges[range_idx][0]:
            idx = sorted_ranges[range_idx][1]
            range_idx += 1
            continue
        if range_idx < len(sorted_ranges) and idx > sorted_ranges[range_idx][0]:
            # Nested command range inside an already-covered span.
            idx = max(idx, sorted_ranges[range_idx][1])
            range_idx += 1
            continue
        ch = chr(source[idx])
        if ch in " \t\r\n;()":
            idx += 1
            continue
        if source[idx : idx + 2] in {b"&&", b"||"}:
            idx += 2
            continue
        if ch in {"&", "|"}:
            idx += 1
            continue
        if ch == "#":
            # Line comment; `#requires` was already rejected.
            nl = source.find(b"\n", idx)
            idx = length if nl < 0 else nl + 1
            continue
        if source[idx : idx + 2] == b"<#":
            end = source.find(b"#>", idx + 2)
            if end < 0:
                return False
            idx = end + 2
            continue
        return False
    return True


def parse_literal_commands(script: str, *, _depth: int = 0) -> LiteralShell | None:
    """Return every literal command in a PowerShell *script*, or ``None``."""
    if not _AVAILABLE or not script or not script.strip():
        return None
    if _depth > MAX_WRAPPER_DEPTH:
        return None
    source = script.encode("utf-8", errors="surrogateescape")
    with _parser_lock:
        tree = _get_parser().parse(source)
    root = tree.root_node
    if root.has_error:
        return None
    if _has_requires_directive(root, source) or _has_using_declaration(root, source):
        return None

    result = LiteralShell(compound=_is_compound(root))
    if _has_unrecognized_independent_kind(root):
        result.independent = False
    command_ranges: list[tuple[int, int]] = []
    stack = [root]
    while stack:
        node = stack.pop()
        if node.type == "command":
            command_ranges.append((node.start_byte, node.end_byte))
            argv = _lower_command(node, source)
            if argv is None:
                result.dynamic_command_names += 1
                result.independent = False
            else:
                if argv and argv[0].lower() == "using":
                    return None
                result.commands.append(argv)
                nested = _unwrap(argv, _depth)
                if nested is _UNPARSEABLE:
                    return None
                if nested is not None:
                    result.commands.extend(nested.commands)
                    result.dynamic_command_names += nested.dynamic_command_names
                    result.compound = result.compound or nested.compound
                    result.independent = result.independent and nested.independent
        stack.extend(node.children)
    if result.independent and not _source_is_covered_by_commands(source, command_ranges):
        result.independent = False
    if result.independent and not powershell_commands_are_independent(script, result.commands):
        result.independent = False
    return result


def parse_independent_literal_commands(script: str) -> LiteralShell | None:
    """Return literal PowerShell commands only when every command can be judged independently."""
    parsed = parse_literal_commands(script)
    if parsed is None or not parsed.independent:
        return None
    return parsed


_UNPARSEABLE = LiteralShell()
_INVALID_PAYLOAD = object()


def _is_compound(root: Any) -> bool:
    stack = [root]
    while stack:
        node = stack.pop()
        if node.type == "statement_list" and node.named_child_count >= 2:
            statements = [
                child for child in node.named_children if child.type != "empty_statement"
            ]
            if len(statements) >= 2:
                return True
        if node.type == "pipeline_chain_tail":
            return True
        stack.extend(node.children)
    return False


def _unwrap(argv: list[str], depth: int) -> LiteralShell | None:
    if not argv:
        return None
    name = _executable_key(argv[0])
    if name in _POWERSHELL_HOSTS:
        payload = _powershell_payload(argv[1:])
        if payload is _INVALID_PAYLOAD:
            return _UNPARSEABLE
        if payload is None:
            return None
        if payload == DYNAMIC_WORD:
            return LiteralShell(dynamic_command_names=1, independent=False)
        nested = parse_literal_commands(payload, _depth=depth + 1)
        return _UNPARSEABLE if nested is None else nested
    if name in _CMD_HOSTS:
        payload = _cmd_payload(argv[1:])
        if payload is None:
            return None
        if payload == DYNAMIC_WORD:
            return LiteralShell(dynamic_command_names=1, independent=False)
        if depth + 1 > MAX_WRAPPER_DEPTH:
            return _UNPARSEABLE
        return _lower_cmd_script(payload, depth + 1)
    return None


def _executable_key(raw: str) -> str:
    name = raw.replace("\\", "/").rsplit("/", 1)[-1].lower()
    for suffix in (".exe", ".cmd", ".bat", ".com"):
        if name.endswith(suffix):
            return name[: -len(suffix)]
    return name


def _classify_ps_payload_flag(raw_flag: str) -> tuple[str | None, str | None]:
    """Match PowerShell `-Command`, `-EncodedCommand`, and `-File` (including unique prefixes and `:value`)."""
    head, sep, inline_value = raw_flag.partition(":")
    low = head.lower()
    if low.startswith("/"):
        low = "-" + low[1:]
    value = inline_value if sep else None
    if low in {"-c", "-commandwithargs"} or (low.startswith("-co") and "-command".startswith(low)):
        return "command", value
    if low in {"-e", "-ec"} or (low.startswith("-en") and "-encodedcommand".startswith(low)):
        return "encoded", value
    if low == "-f" or (low.startswith("-fi") and "-file".startswith(low)):
        return "file", value
    return None, None


def _decode_encoded_powershell_command(encoded: str) -> Any:
    if encoded == DYNAMIC_WORD or not encoded:
        return DYNAMIC_WORD if encoded == DYNAMIC_WORD else _INVALID_PAYLOAD
    stripped = "".join(encoded.split())
    if not stripped:
        return _INVALID_PAYLOAD
    # PowerShell accepts Base64 with omitted trailing '=' padding; add padding
    # when length % 4 is 2 or 3, and fail closed on any invalid Base64/UTF-16LE.
    rem = len(stripped) % 4
    if rem == 1:
        return _INVALID_PAYLOAD
    if rem in {2, 3}:
        stripped += "=" * (4 - rem)
    try:
        raw = base64.b64decode(stripped, validate=True)
        if not raw or len(raw) % 2 != 0:
            return _INVALID_PAYLOAD
        return raw.decode("utf-16-le")
    except (ValueError, UnicodeDecodeError):
        return _INVALID_PAYLOAD


def _powershell_payload(args: list[str]) -> Any:
    index = 0
    while index < len(args):
        kind, inline_val = _classify_ps_payload_flag(args[index])
        if kind == "command":
            if inline_val is not None:
                parts = [inline_val, *args[index + 1 :]]
                if DYNAMIC_WORD in parts:
                    return DYNAMIC_WORD
                return " ".join(part for part in parts if part)
            if index + 1 < len(args):
                parts = args[index + 1 :]
                if DYNAMIC_WORD in parts:
                    return DYNAMIC_WORD
                return " ".join(parts)
            return _INVALID_PAYLOAD
        if kind == "encoded":
            if inline_val is not None:
                return _decode_encoded_powershell_command(inline_val)
            if index + 1 < len(args):
                return _decode_encoded_powershell_command(args[index + 1])
            return _INVALID_PAYLOAD
        if kind == "file":
            return None
        index += 1
    return None


def _cmd_payload(args: list[str]) -> str | None:
    for index, flag in enumerate(args):
        if flag.lower() in {"/c", "/k"} and index + 1 < len(args):
            return " ".join(args[index + 1 :])
    return None


def _lower_cmd_script(script: str, depth: int) -> LiteralShell:
    """cmd.exe has no grammar worth a parser; split on its operators (including unspaced)."""
    result = LiteralShell()
    raw_parts = split_embedded_cmd_operators(script)
    segments: list[str] = []
    current_parts: list[str] = []
    for part in raw_parts:
        if part in {"&", "&&", "|", "||"}:
            seg = " ".join(current_parts).strip()
            if seg:
                segments.append(seg)
            current_parts.clear()
        else:
            current_parts.append(part)
    tail = " ".join(current_parts).strip()
    if tail:
        segments.append(tail)
    result.compound = len(segments) >= 2
    for segment in segments:
        try:
            words = shlex.split(segment, posix=False)
        except ValueError:
            return _UNPARSEABLE
        words = [word[1:-1] if len(word) >= 2 and word[0] == word[-1] == '"' else word for word in words]
        words = [DYNAMIC_WORD if "%" in word or "!" in word else word for word in words]
        if not words or words[0] == DYNAMIC_WORD:
            result.dynamic_command_names += 1
            continue
        result.commands.append(words)
        nested = _unwrap(words, depth)
        if nested is _UNPARSEABLE:
            return _UNPARSEABLE
        if nested is not None:
            result.commands.extend(nested.commands)
            result.dynamic_command_names += nested.dynamic_command_names
    return result


def _lower_command(node: Any, source: bytes) -> list[str] | None:
    words: list[str] = []
    name: str | None = None
    for child in node.named_children:
        if child.type == "command_name":
            decoded = _decode_powershell_bare_word(_text(child, source))
            if decoded is None:
                return None
            name = decoded
        elif child.type == "command_name_expr":
            name = _literal_value(child, source)
            if name is None or name == DYNAMIC_WORD:
                return None
        elif child.type == "command_elements":
            for element in child.named_children:
                if element.type == "command_argument_sep":
                    continue
                if element.type == "command_parameter":
                    decoded_param = _decode_powershell_bare_word(_text(element, source))
                    words.append(DYNAMIC_WORD if decoded_param is None else decoded_param)
                    continue
                words.extend(_lower_argument(element, source))
        elif child.type == "command_invokation_operator":
            continue
    if not name:
        return None
    return [name, *words]


def _lower_argument(node: Any, source: bytes) -> list[str]:
    kind = node.type
    if kind == "generic_token" or kind.endswith("integer_literal"):
        decoded = _decode_powershell_bare_word(_text(node, source))
        return [DYNAMIC_WORD if decoded is None else decoded]
    if kind == "expression_with_unary_operator":
        decoded = _decode_powershell_bare_word(_text(node, source))
        return [DYNAMIC_WORD if decoded is None else decoded]
    if kind == "string_literal":
        value = _literal_value(node, source)
        return [DYNAMIC_WORD if value is None else value]
    if kind in _DYNAMIC_KINDS:
        return [DYNAMIC_WORD]
    if kind in {"array_literal_expression", "array_expression", "unary_expression"} or "expression" in kind:
        if _contains_dynamic(node):
            return [DYNAMIC_WORD]
        unary = _descendants(node, "expression_with_unary_operator")
        if unary and not _descendants(node, "string_literal"):
            # Negative numeric flags such as ``git log -1``.
            out: list[str] = []
            for part in unary:
                decoded = _decode_powershell_bare_word(_text(part, source))
                out.append(DYNAMIC_WORD if decoded is None else decoded)
            return out
        literals = [_literal_value(part, source) for part in _descendants(node, "string_literal")]
        tokens = []
        for part in _descendants(node, "generic_token"):
            decoded = _decode_powershell_bare_word(_text(part, source))
            tokens.append(DYNAMIC_WORD if decoded is None else decoded)
        values = [value for value in literals if value is not None] + tokens
        return values or [DYNAMIC_WORD]
    return [DYNAMIC_WORD]


def _contains_dynamic(node: Any) -> bool:
    stack = [node]
    while stack:
        current = stack.pop()
        if current.type in _DYNAMIC_KINDS:
            return True
        stack.extend(current.named_children)
    return False


def _descendants(node: Any, kind: str) -> list[Any]:
    found: list[Any] = []
    stack = [node]
    while stack:
        current = stack.pop()
        if current.type == kind:
            found.append(current)
            continue
        stack.extend(reversed(current.named_children))
    return found


def _literal_value(node: Any, source: bytes) -> str | None:
    """Unquote a string literal; ``None`` when it needs evaluation."""
    if node.type == "string_literal":
        inner = node.named_children[0] if node.named_children else node
        return _literal_value(inner, source)
    raw = _text(node, source)
    if node.type == "verbatim_string_characters" or (raw.startswith("'") and raw.endswith("'") and len(raw) >= 2):
        return raw[1:-1].replace("''", "'")
    if node.type == "expandable_string_literal" or (raw.startswith('"') and raw.endswith('"') and len(raw) >= 2):
        body = raw[1:-1]
        if "$" in body or "`" in body:
            return None
        return body.replace('""', '"')
    if node.type == "command_name_expr":
        parts = [_literal_value(child, source) for child in node.named_children]
        if not parts or any(part is None for part in parts):
            return None
        return "".join(parts)  # type: ignore[arg-type]
    if node.type == "generic_token":
        return _decode_powershell_bare_word(raw)
    return None


def _text(node: Any, source: bytes) -> str:
    return source[node.start_byte : node.end_byte].decode("utf-8", errors="surrogateescape")
