"""Codex core/context/world_state/agents_md.rs section and user fragment.

Reference: 37103d7f01e82162472c6fba7b4088d5a1303321. Filesystem discovery
belongs to the instruction manager; this section owns model-visible state.
"""
from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any, Literal

from backend.llm.base import LLMMessage


AGENTS_MD_SECTION = "agents_md"
AGENTS_MD_KIND = "agents_md.instructions"
REPLACEMENT_NOTICE = "These AGENTS.md instructions replace all previously provided AGENTS.md instructions."
REMOVAL_NOTICE = "The previously provided AGENTS.md instructions no longer apply."
_RUST_WHITESPACE = "\t\n\v\f\r \x85\xa0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000"
_ASCII_LOWER = str.maketrans("ABCDEFGHIJKLMNOPQRSTUVWXYZ", "abcdefghijklmnopqrstuvwxyz")


@dataclass(frozen=True, slots=True)
class AgentsMdState:
    directory: str | None = None
    text: str | None = None

    @classmethod
    def from_snapshot(cls, snapshot: Any) -> AgentsMdState | None:
        if not isinstance(snapshot, Mapping):
            return None
        directory, text = snapshot.get("directory"), snapshot.get("text")
        if any(value is not None and not isinstance(value, str) for value in (directory, text)):
            return None
        return cls(directory, text)

    def snapshot(self) -> dict[str, str]:
        # WorldStateSnapshot removes null object fields before persistence.
        return {key: value for key, value in (("directory", self.directory), ("text", self.text))
            if value is not None}

    def fragment(self) -> LLMMessage | None:
        if self.text is None:
            return None
        directory = f" for {self.directory}" if self.directory is not None else ""
        return LLMMessage(role="user", content=f"# AGENTS.md instructions{directory}\n\n<INSTRUCTIONS>\n{self.text}\n</INSTRUCTIONS>",
            content_kind=AGENTS_MD_KIND, content_metadata={"provenance": {"type": "agents_md"}})

    def render_diff(self, previous: AgentsMdState | Literal["absent", "unknown"]) -> tuple[dict[str, str] | None, LLMMessage | None]:
        if isinstance(previous, AgentsMdState) and previous == self:
            return None, None
        previous_may_contain_instructions = (previous.text is not None
            if isinstance(previous, AgentsMdState) else previous == "unknown")
        if self.text is not None:
            text = f"{REPLACEMENT_NOTICE}\n\n{self.text}" if previous_may_contain_instructions else self.text
            fragment = AgentsMdState(self.directory, text).fragment()
        elif previous_may_contain_instructions:
            fragment = AgentsMdState(text=REMOVAL_NOTICE).fragment()
        else:
            fragment = None
        return self.snapshot(), fragment


def matches_legacy_agents_md_fragment(role: str, text: str) -> bool:
    # ContextualUserFragment::matches_text: Rust whitespace and ASCII case.
    trimmed = text.strip(_RUST_WHITESPACE).translate(_ASCII_LOWER)
    return role == "user" and trimmed.startswith("# agents.md instructions") and trimmed.endswith("</instructions>")
