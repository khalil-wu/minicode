"""
Tool argument JSON 修复工具。

当 LLM 输出的 tool_use 参数 JSON 不完整或格式错误时，
尝试常见修复策略，避免直接 fallback 到 {"_raw": ...}。
"""

from __future__ import annotations

import json


def _strip_trailing_commas_outside_strings(raw: str) -> str:
    """Remove trailing commas before `}` or `]` strictly outside JSON string literals."""
    out: list[str] = []
    in_string = False
    escape = False
    length = len(raw)
    i = 0
    while i < length:
        ch = raw[i]
        if in_string:
            out.append(ch)
            if escape:
                escape = False
            elif ch == "\\":
                escape = True
            elif ch == '"':
                in_string = False
            i += 1
            continue
        if ch == '"':
            in_string = True
            out.append(ch)
            i += 1
            continue
        if ch == ",":
            j = i + 1
            while j < length and raw[j] in " \t\r\n":
                j += 1
            if j < length and raw[j] in "}]":
                i += 1
                continue
        out.append(ch)
        i += 1
    return "".join(out)


def repair_tool_json(raw: str) -> dict | None:
    """尝试修复不完整的 JSON，返回 dict 或 None（无法修复）。"""
    if not raw or not raw.strip():
        return None

    stripped = raw.strip()

    # 1. 直接 parse
    try:
        result = json.loads(stripped)
        return result if isinstance(result, dict) else None
    except (json.JSONDecodeError, TypeError):
        pass

    # 2. 移除字符串外部的 trailing comma（无损保护字符串字面量）
    cleaned = _strip_trailing_commas_outside_strings(stripped)
    try:
        result = json.loads(cleaned)
        return result if isinstance(result, dict) else None
    except (json.JSONDecodeError, TypeError):
        pass

    # 3. 尝试闭合未完成的结构
    repaired = _try_close_json(stripped)
    if repaired is not None:
        return repaired

    # 4. 如果不以 { 开头，尝试包裹
    if not stripped.startswith("{"):
        wrapped = _strip_trailing_commas_outside_strings("{" + stripped + "}")
        try:
            result = json.loads(wrapped)
            return result if isinstance(result, dict) else None
        except (json.JSONDecodeError, TypeError):
            pass

    return None


def _try_close_json(raw: str) -> dict | None:
    """尝试通过词法级无损闭合引号与 LIFO 括号栈修复截断的 JSON。"""
    # Never discard arbitrary trailing bytes to make a call parse.  That turns
    # `{"path":"safe", ... malicious suffix` into an apparently approved
    # operation.  Only a lossless structural close of the original bytes is
    # permitted; execution still rejects every repaired call.
    in_string = False
    escape = False
    stack: list[str] = []

    for ch in raw:
        if in_string:
            if escape:
                escape = False
            elif ch == "\\":
                escape = True
            elif ch == '"':
                in_string = False
            continue
        if ch == '"':
            in_string = True
        elif ch == "{":
            stack.append("}")
        elif ch == "[":
            stack.append("]")
        elif ch in "}]":
            if not stack or stack[-1] != ch:
                return None
            stack.pop()

    patched = raw
    if in_string:
        # If truncated immediately after an unescaped backslash inside a string,
        # escape the trailing backslash before closing the quote so it stays valid JSON.
        if escape:
            patched += "\\"
        patched += '"'
    if stack:
        patched += "".join(reversed(stack))
    patched = _strip_trailing_commas_outside_strings(patched)
    try:
        result = json.loads(patched)
        return result if isinstance(result, dict) else None
    except (json.JSONDecodeError, TypeError):
        pass

    return None
