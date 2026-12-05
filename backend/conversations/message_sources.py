"""Desktop message origins derived from their original attributed input."""
from __future__ import annotations

import re
from dataclasses import dataclass


_CODEX_DELEGATION = re.compile(
    r"^<codex_delegation>\s*<source_thread_id>([^<]*)</source_thread_id>\s*"
    r"(?:<source_orbit_id>([^<]*)</source_orbit_id>\s*)?"
    r"<input>([\s\S]*)</input>\s*</codex_delegation>$"
)

_CODEX_DELEGATION_CONTENT_V1 = re.compile(
    r'^\s*<codex_delegation_content\s+version="1"\s*>\s*'
    r"(?:<source_orbit_id>([^<]*)</source_orbit_id>\s*)?"
    r"<task>([\s\S]*)</task>\s*</codex_delegation_content>\s*$"
)


@dataclass(frozen=True, slots=True)
class CodexDelegation:
    source_thread_id: str
    input: str
    source_orbit_id: str | None = None
    content_version: str | None = None


def _decode_delegation_text(value: str) -> str:
    return value.replace("&lt;", "<").replace("&gt;", ">").replace("&amp;", "&")


def _encode_delegation_text(value: str) -> str:
    return value.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")


def format_codex_delegation(
    source_thread_id: str,
    input_text: str,
    *,
    source_orbit_id: str | None = None,
) -> str:
    """Wrap a delegated message in the XML-escaped `<codex_delegation>` envelope."""
    parts = [
        "<codex_delegation>\n",
        f"  <source_thread_id>{_encode_delegation_text(source_thread_id.strip())}</source_thread_id>\n",
    ]
    if source_orbit_id and source_orbit_id.strip():
        parts.append(
            f"  <source_orbit_id>{_encode_delegation_text(source_orbit_id.strip())}</source_orbit_id>\n"
        )
    parts.append(f"  <input>{_encode_delegation_text(input_text)}</input>\n")
    parts.append("</codex_delegation>")
    return "".join(parts)


def parse_codex_delegation(content: str) -> CodexDelegation | None:
    """Parse native `<codex_delegation>` envelopes including optional `<source_orbit_id>` and v1 structured content."""
    match = _CODEX_DELEGATION.fullmatch(content.strip())
    if match is None:
        return None
    source_thread_id = _decode_delegation_text(match[1].strip())
    outer_orbit = _decode_delegation_text(match[2].strip()) if match[2] is not None else None
    raw_input = match[3]

    v1_match = _CODEX_DELEGATION_CONTENT_V1.fullmatch(raw_input)
    if v1_match is not None:
        inner_orbit = _decode_delegation_text(v1_match[1].strip()) if v1_match[1] is not None else None
        task_body = v1_match[2]
        if "<" in task_body:
            return None
        return CodexDelegation(
            source_thread_id=source_thread_id,
            input=_decode_delegation_text(task_body.strip()),
            source_orbit_id=inner_orbit or outer_orbit,
            content_version="1",
        )

    if "<" in raw_input:
        return None
    return CodexDelegation(
        source_thread_id=source_thread_id,
        input=_decode_delegation_text(raw_input.strip()),
        source_orbit_id=outer_orbit,
    )
