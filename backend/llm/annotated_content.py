"""Keep content and its positional annotations together during history edits.

Rust-to-Python port of OpenAI Codex context-fragments/annotated_content.rs and
protocol/models/item_metadata.rs at 37103d7f01e82162472c6fba7b4088d5a1303321.
Copyright 2025 OpenAI. Apache-2.0; see NOTICE.source-annotated-content.
The token truncation planner is not ported here.
"""
from __future__ import annotations

from collections.abc import Iterable, Mapping
from copy import deepcopy
from dataclasses import dataclass
from typing import Any


def _content_metadata(stored: Mapping[str, Any] | None) -> dict[str, Any]:
    """Deserialize source attribution, including its precise legacy fallback."""
    stored = {} if stored is None else stored
    if not isinstance(stored, Mapping):
        raise TypeError("content metadata must be an object")
    provenance = stored.get("provenance")
    if provenance is None:
        namespace = stored.get("source_tool_namespace")
        injected = stored.get("harness_injected")
        if namespace is not None:
            if not isinstance(namespace, str):
                raise TypeError("source tool namespace must be a string")
            provenance = {"type": "tool", "namespace": namespace}
        elif injected is True:
            provenance = {"type": "harness", "hook": False}
        else:
            if injected is not None and not isinstance(injected, bool):
                raise ValueError("harness_injected must be a boolean")
            provenance = {"type": "unknown"}
    if not isinstance(provenance, Mapping):
        raise TypeError("content provenance must be an object")
    kind = provenance.get("type")
    if kind in {"unknown", "user_configured"}:
        result = {"type": "unknown"}
    elif kind == "developer_instructions":
        additional = provenance.get("from_additional_requirements")
        if not isinstance(additional, bool):
            raise ValueError("developer provenance requires from_additional_requirements")
        result = {"type": kind, "from_additional_requirements": additional}
    elif kind == "harness":
        hook = provenance.get("hook", False)
        if not isinstance(hook, bool):
            raise ValueError("harness hook must be a boolean")
        result = {"type": kind, "hook": hook}
    elif kind == "tool":
        namespace = provenance.get("namespace")
        if namespace is not None and not isinstance(namespace, str):
            raise ValueError("tool namespace must be a string")
        result = {"type": kind, **({"namespace": namespace} if namespace is not None else {})}
    elif kind in {"skills", "agents_md", "user"}:
        result = {"type": kind}
    else:
        raise ValueError("unknown content provenance variant")
    return {"provenance": result}


@dataclass(frozen=True, init=False)
class AnnotatedContent:
    """Content, classification and attribution travel together through edits."""

    _content: dict[str, Any]
    kind: str
    _metadata: dict[str, Any]

    def __init__(self, content: Mapping[str, Any], kind: str, metadata: Mapping[str, Any] | None = None):
        if not isinstance(content, Mapping) or content.get("type") not in {
            "input_text", "output_text", "input_image", "input_audio",
        }:
            raise ValueError("annotated content requires a source ContentItem")
        if content["type"] in {"input_text", "output_text"} and not isinstance(content.get("text"), str):
            raise ValueError("text content requires a string")
        if not isinstance(kind, str):
            raise TypeError("content kind must be a string")
        object.__setattr__(self, "_content", deepcopy(dict(content)))
        object.__setattr__(self, "kind", kind)
        object.__setattr__(self, "_metadata", _content_metadata(metadata))

    @classmethod
    def new(cls, content: Mapping[str, Any], kind: str) -> AnnotatedContent:
        return cls(content, kind)

    @classmethod
    def from_parts(cls, content: Mapping[str, Any], kind: str, metadata: Mapping[str, Any]) -> AnnotatedContent:
        return cls(content, kind, metadata)

    @classmethod
    def text(cls, text: str, kind: str, metadata: Mapping[str, Any]) -> AnnotatedContent:
        return cls({"type": "input_text", "text": text}, kind, metadata)

    @property
    def content(self) -> dict[str, Any]:
        return deepcopy(self._content)

    @property
    def metadata(self) -> dict[str, Any]:
        return deepcopy(self._metadata)

    def into_parts(self) -> tuple[dict[str, Any], str, dict[str, Any]]:
        return self.content, self.kind, self.metadata

    def text_slice(self, start: int, end: int) -> AnnotatedContent:
        """Take a UTF-8-aligned byte range, retaining kind and attribution."""
        content = self.content
        if content["type"] not in {"input_text", "output_text"}:
            raise ValueError("only text parts have byte ranges")
        text = content["text"].encode("utf-8")
        if not 0 <= start <= end <= len(text):
            raise ValueError("text range is outside its UTF-8 bytes")
        content["text"] = text[start:end].decode("utf-8")
        if content["type"] == "output_text":
            content["annotations"] = None
            content["logprobs"] = None
        return type(self)(content, self.kind, self._metadata)

    def snapshot(self) -> dict[str, Any]:
        return {"content": self.content, "kind": self.kind, "metadata": self.metadata}

    @classmethod
    def from_snapshot(cls, value: Mapping[str, Any]) -> AnnotatedContent:
        return cls(value["content"], value.get("kind", "unknown"), value.get("metadata"))


def message_from_parts(role: str, parts: Iterable[AnnotatedContent]) -> dict[str, Any]:
    """Assemble a message without separating content from its attribution."""
    item: dict[str, Any] = {"type": "message", "role": role, "content": []}
    set_annotated_content(item, parts)
    return item


def to_annotated_content(item: dict[str, Any]) -> list[AnnotatedContent] | None:
    """Take message content and annotations; legacy missing entries are unknown."""
    if item.get("type") != "message":
        return None
    content = item["content"]
    metadata = item.get("internal_chat_message_metadata_passthrough")
    kinds = metadata.pop("content_item_kinds", None) or [] if metadata is not None else []
    sources = metadata.pop("content_item_metadata", None) or [] if metadata is not None else []
    item["content"] = []
    return [AnnotatedContent(part, kinds[index] if index < len(kinds) else "unknown",
        sources[index] if index < len(sources) else None) for index, part in enumerate(content)]


def set_annotated_content(item: dict[str, Any], parts: Iterable[AnnotatedContent]) -> bool | None:
    """Replace content and its positional annotations together."""
    if item.get("type") != "message":
        return None
    content, kinds, sources = [], [], []
    for part in parts:
        body, kind, metadata = part.into_parts()
        content.append(body)
        kinds.append(kind)
        sources.append(metadata)
    item["content"] = content
    metadata = item.get("internal_chat_message_metadata_passthrough")
    if metadata is None:
        metadata = {}
        item["internal_chat_message_metadata_passthrough"] = metadata
    metadata["content_item_kinds"] = kinds
    if any(source != {"provenance": {"type": "unknown"}} for source in sources):
        metadata["content_item_metadata"] = sources
    else:
        metadata.pop("content_item_metadata", None)
    return True
