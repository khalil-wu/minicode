"""Codex permissions.rs, compact_permissions.rs and WorldStateHash translation.

Reference: 37103d7f01e82162472c6fba7b4088d5a1303321. The permission
renderer and execution-policy owner provide facts; this section owns diffs.
"""
from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass
import hashlib
import json
import unicodedata
from typing import Any, Literal

from backend.agent.agents_md_world_state import _ASCII_LOWER, _RUST_WHITESPACE
from backend.llm.base import LLMMessage
from backend.llm.native_compaction import native_compaction_windows


PERMISSIONS_SECTION = "permissions"
COMPACT_PERMISSIONS_SECTION = "approved_command_prefixes"
SAVED_PREFIX_KIND = "permissions.approved_command_prefix_saved"
SAVED_PREFIX_MARKER = "Approved command prefix saved:"


def fragment_hash(role: str, text: str) -> str:
    hasher = hashlib.sha1(b"codex-world-state-fragment-v1\0")
    for component in (role, text):
        encoded = component.replace("\r\n", "\n").encode("utf-8")
        hasher.update(len(encoded).to_bytes(8, "big"))
        hasher.update(encoded)
    return hasher.hexdigest()


def _prefixes(value: Any) -> frozenset[tuple[str, ...]] | None:
    if not isinstance(value, Sequence) or isinstance(value, (str, bytes)):
        return None
    result = []
    for prefix in value:
        if not isinstance(prefix, Sequence) or isinstance(prefix, (str, bytes)) or any(
            not isinstance(token, str) for token in prefix
        ):
            return None
        result.append(tuple(prefix))
    return frozenset(result)


def format_allow_prefixes(prefixes: Sequence[Sequence[str]]) -> str:
    # models.rs deliberately uses char_indices().nth(5000), even though the
    # constant is named MAX_ALLOW_PREFIX_TEXT_BYTES. Preserve that exact limit.
    ordered = sorted(prefixes, key=lambda prefix: (
        len(prefix), sum(len(token.encode("utf-8")) for token in prefix), tuple(prefix)))
    text = "\n".join("- [" + ", ".join(json.dumps(token, ensure_ascii=False) for token in prefix) + "]"
        for prefix in ordered[:100])
    truncated = len(prefixes) > 100 or len(text) > 5000
    return text[:5000] + ("...\n[Some commands were truncated]" if truncated else "")


def saved_prefix_heading(messages: Mapping[str, Any] | None) -> str | None:
    permissions = messages.get("permissions") if isinstance(messages, Mapping) else None
    heading = permissions.get("approved_command_prefix_saved") if isinstance(permissions, Mapping) else None
    if (not isinstance(heading, str) or len(heading.encode("utf-8")) > 500
        or not heading.strip(_RUST_WHITESPACE)
        or any(unicodedata.category(char) == "Cc" or char in "<>{}\u2028\u2029" for char in heading)):
        return None
    return heading


def saved_prefix_fragment(prefixes: Sequence[Sequence[str]], heading: str | None = None) -> LLMMessage:
    text = SAVED_PREFIX_MARKER + "\n"
    if heading is not None and heading != SAVED_PREFIX_MARKER:
        text += heading + "\n"
    return LLMMessage(role="developer", content=text + format_allow_prefixes(prefixes),
        content_kind=SAVED_PREFIX_KIND, content_metadata={"provenance": {"type": "harness", "hook": False}},
        private_model_only=True)


def matches_permissions_fragment(role: str, text: str) -> bool:
    trimmed = text.strip(_RUST_WHITESPACE).translate(_ASCII_LOWER)
    return role == "developer" and trimmed.startswith("<permissions instructions>") and trimmed.endswith("</permissions instructions>")


def matches_saved_prefix_fragment(role: str, text: str) -> bool:
    return role == "developer" and text.lstrip(_RUST_WHITESPACE).startswith(SAVED_PREFIX_MARKER)


def retained_permissions_fragments(history: Sequence[LLMMessage]) -> list[str]:
    # world_state/mod.rs checks each retained Message/InputText component,
    # including bundled developer items. Native windows replace their carrier.
    retained = []
    for message in history:
        if not native_compaction_windows(message) and message.annotated_content is not None:
            message._validate_annotated_content()
            for part in message.annotated_content:
                content = part.content
                if content.get("type") == "input_text" and matches_permissions_fragment(
                    message.role, content.get("text", "")
                ):
                    retained.append(content["text"])
            continue
        windows = native_compaction_windows(message)
        if not windows and matches_permissions_fragment(message.role, message.content):
            retained.append(message.content)
        items = [item for window in windows for item in window["output"]] if windows else message.provider_items
        for item in items:
            if item.get("type") == "message" and item.get("role") == "developer":
                retained.extend(part["text"] for part in item.get("content", ())
                    if isinstance(part, dict) and part.get("type") == "input_text"
                    and matches_permissions_fragment("developer", part.get("text", "")))
    return retained


@dataclass(frozen=True, slots=True)
class PermissionsSnapshot:
    instructions: str
    approved_command_prefixes: frozenset[tuple[str, ...]]

    @classmethod
    def from_snapshot(cls, value: Any) -> PermissionsSnapshot | str | None:
        if isinstance(value, str):
            return value
        if not isinstance(value, Mapping) or not isinstance(value.get("instructions"), str):
            return None
        prefixes = _prefixes(value.get("approved_command_prefixes"))
        return cls(value["instructions"], prefixes) if prefixes is not None else None

    def snapshot(self) -> dict[str, Any]:
        return {"instructions": self.instructions,
            "approved_command_prefixes": [list(prefix) for prefix in sorted(self.approved_command_prefixes)]}


@dataclass(frozen=True, slots=True)
class PermissionsState:
    instructions: str
    comparison: PermissionsSnapshot
    heading: str | None = None

    @classmethod
    def from_context(cls, context) -> PermissionsState:
        from backend.permissions.prompt import permission_instructions

        model = context.model_execution
        inspection = context.run_context.exec_policy_owner.inspect_for_model(model)
        prefixes = _prefixes(inspection.get("allowed_prefixes"))
        full = permission_instructions(context, approved_prefixes_text=inspection["allowed_prefixes_text"])
        # Older fallback transports cannot expose canonical prefix vectors.
        # Keep their full-text change detection rather than inventing vectors.
        baseline = permission_instructions(context, approved_prefixes_text="") if prefixes is not None else full
        snapshot = PermissionsSnapshot(fragment_hash("developer", baseline), prefixes or frozenset())
        messages = model.model_info.model_messages if model.model_info is not None else None
        return cls(full, snapshot, saved_prefix_heading(messages))

    def render_diff(self, previous: PermissionsSnapshot | str | Literal["absent", "unknown"]) -> tuple[dict[str, Any] | None, LLMMessage | None]:
        current = self.comparison
        if isinstance(previous, PermissionsSnapshot) and previous.instructions == current.instructions:
            if previous.approved_command_prefixes == current.approved_command_prefixes:
                return None, None
            if previous.approved_command_prefixes.issubset(current.approved_command_prefixes):
                added = sorted(current.approved_command_prefixes - previous.approved_command_prefixes)
                return current.snapshot(), saved_prefix_fragment(added, self.heading)
        elif isinstance(previous, str) and previous == fragment_hash("developer", self.instructions):
            return current.snapshot(), None
        return current.snapshot(), LLMMessage(role="developer", content=self.instructions,
            content_kind="permissions.instructions", content_metadata={"provenance": {"type": "harness", "hook": False}},
            private_model_only=True)


@dataclass(frozen=True, slots=True)
class CompactPermissionsState:
    prefixes: frozenset[tuple[str, ...]]
    heading: str | None = None

    @classmethod
    def from_context(cls, context) -> CompactPermissionsState:
        model = context.model_execution
        inspection = context.run_context.exec_policy_owner.inspect_for_model(model)
        messages = model.model_info.model_messages if model.model_info is not None else None
        return cls(_prefixes(inspection.get("allowed_prefixes")) or frozenset(), saved_prefix_heading(messages))

    @classmethod
    def from_snapshot(cls, value: Any) -> CompactPermissionsState | None:
        prefixes = _prefixes(value)
        return cls(prefixes) if prefixes is not None else None

    def snapshot(self) -> list[list[str]]:
        return [list(prefix) for prefix in sorted(self.prefixes)]

    def render_diff(self, previous: CompactPermissionsState | Literal["absent", "unknown"]) -> tuple[list[list[str]], LLMMessage | None]:
        added = sorted(self.prefixes - previous.prefixes) if isinstance(previous, CompactPermissionsState) else []
        return self.snapshot(), saved_prefix_fragment(added, self.heading) if added and format_allow_prefixes(added) else None
