"""Codex 37103d7f core/src/context/world_state/persistent_mode.rs."""
from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from backend.agent.agents_md_world_state import _ASCII_LOWER, _RUST_WHITESPACE
from backend.agent.permissions_world_state import fragment_hash, retained_developer_texts
from backend.llm.base import LLMMessage


SECTION = "persistent_mode"
KIND = "persistent_mode.instructions"
_OPEN = "<persistent_mode>"
_CLOSE = "</persistent_mode>"
_TEMPLATE = (Path(__file__).with_name("codex_prompt_resources") / "persistent_mode.md").read_text(encoding="utf-8")
_REPLACEMENT = "These persistent-mode instructions replace all previously provided persistent-mode instructions."
_REMOVAL = "The previously provided persistent-mode instructions no longer apply."


def _block(body: str) -> str:
    return f"{_OPEN}\n{body}\n{_CLOSE}"


def matches_fragment(text: str) -> bool:
    trimmed = text.strip(_RUST_WHITESPACE)
    return (trimmed[:len(_OPEN)].translate(_ASCII_LOWER) == _OPEN
            and trimmed[-len(_CLOSE):].translate(_ASCII_LOWER) == _CLOSE)


@dataclass(frozen=True, slots=True)
class PersistentModeState:
    instructions: str

    @classmethod
    def resolve(cls, model_messages: Mapping[str, Any] | None,
                send_user_message_async_available: bool) -> PersistentModeState:
        template = (model_messages or {}).get("persistent_instructions")
        if template is None:
            template = _TEMPLATE
        message_tool = "functions.send_user_message_async"
        channel = f" via {message_tool}" if send_user_message_async_available else ""
        text = template.strip(_RUST_WHITESPACE).replace("{{ approval_request_channel }}", channel)
        return cls(text.replace("{{ async_message_tool }}", message_tool))

    @property
    def block(self) -> str | None:
        return _block(self.instructions) if self.instructions else None

    def snapshot(self) -> dict[str, str]:
        # WorldStateSnapshot removes null fields but preserves disabled sections.
        block = self.block
        return {"instructions": fragment_hash("developer", block)} if block else {}

    def render_diff(self, world_state: Mapping[str, Any], prefix: str | None,
                    history: Sequence[LLMMessage]) -> tuple[dict[str, str], LLMMessage | None]:
        current = self.snapshot()
        previous = world_state.get(SECTION)
        # A known empty section and an absent section have identical transitions.
        # Otherwise, only retained developer content can establish a baseline.
        retained = previous != {} and (bool(prefix) or any(
            matches_fragment(text) for text in retained_developer_texts(history)))
        if retained and isinstance(previous, Mapping):
            old = previous.get("instructions")
            if old is None or isinstance(old, str):
                if old == current.get("instructions"):
                    return current, None
                retained = old is not None
        if not self.instructions and not retained:
            return current, None
        body = self.instructions or _REMOVAL
        if self.instructions and retained:
            body = f"{_REPLACEMENT}\n\n{body}"
        return current, LLMMessage(role="developer", content=_block(body), content_kind=KIND,
            content_metadata={"provenance": {"type": "harness", "hook": False}}, private_model_only=True)
