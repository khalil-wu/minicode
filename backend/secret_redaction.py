"""Best-effort secret redaction ported from Codex's secrets sanitizer."""

from __future__ import annotations

import math
import re
from typing import Any
from urllib.parse import unquote


_OPENAI_KEY_RE = re.compile(r"\bsk-[A-Za-z0-9_-]{20,512}\b")
_UNDERSCORE_GATEWAY_KEY_RE = re.compile(r"\bsk_[A-Za-z0-9_-]{20,512}\b")
_AWS_ACCESS_KEY_RE = re.compile(r"\bAKIA[0-9A-Z]{16}\b")
_BEARER_TOKEN_RE = re.compile(
    r"(?i:\bBearer)[ \t]+[A-Za-z0-9._~+/-]{16,}=*"
)
_SECRET_ASSIGNMENT_RE = re.compile(
    r"(?i)\b(api[_-]?key|token|secret|password)\b(\s*[:=]\s*)([\"']?)[^\s\"']{8,}"
)
_JSON_SECRET_FIELD_RE = re.compile(
    r'"(session_ingress_token|environment_secret|access_token|secret|token)"\s*:\s*"([^"]*)"',
)

_SENSITIVE_FIELD_NAMES = frozenset(
    {
        "authorization",
        "proxyauthorization",
        "cookie",
        "setcookie",
        "headers",
        "defaultheaders",
        "apikey",
        "accesskey",
        "accesstoken",
        "refreshtoken",
        "idtoken",
        "sessiontoken",
        "csrftoken",
        "token",
        "password",
        "passwd",
        "secret",
        "clientsecret",
        "privatekey",
        "sshkey",
        "credential",
        "credentials",
        "environmentsecret",
        "sessioningresstoken",
        "oauthcode",
        "codeverifier",
        "runtimeownertoken",
        "runtimeinstanceid",
        "runtimeprocessid",
        "runtimeprocessstartidentity",
        "requestbody",
        "responsebody",
        "rawbody",
        "systemprompt",
        "traceback",
        "stack",
        "stacktrace",
    }
)


def redact_secrets(value: str, *, preserve_length: bool = False) -> str:
    if preserve_length:
        # Terminal cursors count UTF-16 code units, so masking must preserve
        # those positions even when a match contains a non-BMP character.
        redacted = str(value or "")
        for pattern in (_BEARER_TOKEN_RE, _OPENAI_KEY_RE, _UNDERSCORE_GATEWAY_KEY_RE,
                        _AWS_ACCESS_KEY_RE, _SECRET_ASSIGNMENT_RE, _JSON_SECRET_FIELD_RE):
            redacted = pattern.sub(
                lambda match: "".join(char if char.isspace() else "*" * (2 if ord(char) > 0xFFFF else 1)
                                      for char in match.group()),
                redacted,
            )
        return redacted
    redacted = _BEARER_TOKEN_RE.sub("Bearer [REDACTED_SECRET]", str(value or ""))
    redacted = _OPENAI_KEY_RE.sub("[REDACTED_SECRET]", redacted)
    redacted = _UNDERSCORE_GATEWAY_KEY_RE.sub("[REDACTED_SECRET]", redacted)
    redacted = _AWS_ACCESS_KEY_RE.sub("[REDACTED_SECRET]", redacted)
    redacted = _SECRET_ASSIGNMENT_RE.sub(
        lambda match: f"{match.group(1)}{match.group(2)}{match.group(3)}[REDACTED_SECRET]",
        redacted,
    )
    return _JSON_SECRET_FIELD_RE.sub(
        lambda match: f'"{match.group(1)}":"[REDACTED_SECRET]"',
        redacted,
    )


# Codex 26.1218.102019 build 49173, app.asar early-bootstrap-269
# rB/rL and early-bootstrap-601 Qd. Diagnostics contain pasted HTTP headers
# as well as JSON and URLs. Keep these rules separate from terminal output,
# which has a UTF-16 cursor contract, and from normal conversation text.
_DIAGNOSTIC_SUFFIXES = (
    "authorization", "cookie", "apikey", "accesskey", "accesskeyid", "token",
    "bearertokenbedrock", "credential", "credentialid", "credentialspath",
    "signature", "secret", "password", "privatekey", "passphrase",
)
_DIAGNOSTIC_ASSIGNMENT_HINTS = (
    "api", "access", "token", "auth", "cookie", "secret", "pass", "credential", "signature", "verifier", "private",
)
_DIAGNOSTIC_HEADER = re.compile(
    r"""((?:authorization|cookie)(?:\\?["'])?[ \t]*[:=][ \t]*)(?!["'\\ \t])"""
    r"""(?:(?:Basic|Bearer)[ \t]+[^\s,;{}]+|\[REDACTED_SECRET\]|[^\r\n}]+)""", re.IGNORECASE,
)
_DIAGNOSTIC_ASSIGNMENT = re.compile(
    r"""((?:api[_-]?key|access[_-]?key(?:[_-]?id)?|token(?:[_-]?bedrock)?|auth(?:orization)?|cookie|"""
    r"""secret(?:[_-]?(?:value|key))?|password|passwd|passphrase|credential(?:s?[_-]?(?:path|id)|s)?|"""
    r"""signature|code[_-]?verifier|private[_-]?key)(?:\\?["'])?[ \t]*[:=][ \t]*)"""
    r"""("(?:\\.|[^"\\\r\n])*"|\\"(?:(?!\\")[^\r\n])*\\"|'(?:\\.|[^'\\\r\n])*'|[^\s,;{}&]+)""",
    re.IGNORECASE,
)
_DIAGNOSTIC_PRIVATE_KEY = re.compile(
    r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----.*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)", re.DOTALL,
)
_DIAGNOSTIC_QUERY = re.compile(r"""([?&#;])([^=&;\s?#/]+)=([^&;\s#"']+)""")
_DIAGNOSTIC_PROVIDER_KEY = re.compile(
    r"\b(?:sk[-_][A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+|"
    r"tskey-[A-Za-z0-9_-]{8,}|AIza[0-9A-Za-z_-]{20,}|(?:AKIA|ASIA)[0-9A-Z]{16})\b"
)


def _mask_argument(match: re.Match[str]) -> str:
    prefix, value = match.groups()
    quote = '\\"' if value.startswith('\\"') else value[0] if value[0] in "'\"" else ""
    return f"{prefix}{quote}[REDACTED_SECRET]{quote}"


def _mask_query(match: re.Match[str]) -> str:
    separator, name = match.group(1, 2)
    if is_sensitive_field_name(unquote(name), for_diagnostics=True):
        return f"{separator}{name}=[REDACTED_SECRET]"
    return match.group()


def redact_diagnostic_text(value: str) -> str:
    text = str(value or "")
    if "PRIVATE KEY-----" in text:
        text = _DIAGNOSTIC_PRIVATE_KEY.sub("[REDACTED PRIVATE KEY]", text)
    if "//" in text and "@" in text:
        text = re.sub(r"//[^/\s?#]*@(?=[^/\s?#]+)", "//[REDACTED]@", text)
    if "=" in text and any(separator in text for separator in "?&#;"):
        text = _DIAGNOSTIC_QUERY.sub(_mask_query, text)
    # Most log records are ordinary status lines. For large ASCII batches,
    # avoid repeated case-insensitive scans when no field can match.
    lower = text.lower() if 1024 <= len(text) <= 4 * 1024 * 1024 and text.isascii() else None
    if ":" in text or "=" in text:
        if lower is None or "cookie" in lower or "authorization" in lower:
            text = _DIAGNOSTIC_HEADER.sub(r"\1[REDACTED_SECRET]", text)
        if lower is None or any(key in lower for key in _DIAGNOSTIC_ASSIGNMENT_HINTS):
            text = _DIAGNOSTIC_ASSIGNMENT.sub(_mask_argument, text)
    if lower is None or "bearer" in lower:
        text = re.sub(r"""\bBearer[ \t]+[^\s,;{}"'\\]+""", "Bearer [REDACTED_SECRET]", text, flags=re.IGNORECASE)
    return _DIAGNOSTIC_PROVIDER_KEY.sub("[REDACTED_SECRET]", text)


def is_sensitive_field_name(value: Any, *, for_diagnostics: bool = False) -> bool:
    normalized = re.sub(r"[^a-z0-9]+", "", str(value or "").casefold())
    return normalized in _SENSITIVE_FIELD_NAMES or (
        for_diagnostics and (
            normalized in {"auth", "key", "sig", "bearer", "jwt"}
            or normalized.endswith(_DIAGNOSTIC_SUFFIXES)
        )
    )


def redact_json_secrets(
    value: Any,
    *,
    preserve_data_urls: bool = False,
    for_diagnostics: bool = False,
    max_depth: int = 32,
    _depth: int = 0,
) -> Any:
    """Recursively redact public JSON while preserving its useful structure.

    Credential-shaped and runtime-ownership fields are omitted by exact field
    name. Ordinary strings are pattern-redacted, and non-JSON values are
    converted to redacted strings rather than reaching a serializer by
    accident.
    """

    mask = redact_diagnostic_text if for_diagnostics else redact_secrets
    if _depth > max_depth:
        return "[public value omitted: nesting limit exceeded]"
    if isinstance(value, str):
        if preserve_data_urls and value[:5].casefold() == "data:":
            return value
        return mask(value)
    if value is None or isinstance(value, bool):
        return value
    if isinstance(value, int) and not isinstance(value, bool):
        return value
    if isinstance(value, float):
        return value if math.isfinite(value) else None
    if isinstance(value, (list, tuple)):
        return [
            redact_json_secrets(
                item,
                preserve_data_urls=preserve_data_urls,
                for_diagnostics=for_diagnostics,
                max_depth=max_depth,
                _depth=_depth + 1,
            )
            for item in value
        ]
    if isinstance(value, dict):
        result: dict[str, Any] = {}
        for raw_key, item in value.items():
            if is_sensitive_field_name(raw_key, for_diagnostics=for_diagnostics):
                continue
            key = mask(str(raw_key))
            result[key] = redact_json_secrets(
                item,
                preserve_data_urls=preserve_data_urls,
                for_diagnostics=for_diagnostics,
                max_depth=max_depth,
                _depth=_depth + 1,
            )
        return result
    return mask(str(value))


__all__ = [
    "is_sensitive_field_name",
    "redact_json_secrets",
    "redact_diagnostic_text",
    "redact_secrets",
]
