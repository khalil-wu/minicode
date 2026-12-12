"""Source content/attribution invariants and the actual MiniCode consumers."""
from copy import deepcopy
from dataclasses import replace

import pytest

from backend.agent.context import ContextBuilder, clone_context_builder
from backend.agent.permissions_world_state import retained_permissions_fragments
from backend.config import LLMSettings
from backend.llm.annotated_content import (
    AnnotatedContent,
    message_from_parts,
    set_annotated_content,
    to_annotated_content,
)
from backend.llm.anthropic_adapter import AnthropicAdapter
from backend.llm.base import (
    LLMMessage,
    estimate_llm_message_tokens,
    estimate_text_tokens,
)
from backend.llm.model_request_policy import ModelRequestPolicy
from backend.llm.openai_adapter import OpenAIAdapter

UNKNOWN = {"provenance": {"type": "unknown"}}
ORDINARY = {"provenance": {"type": "developer_instructions", "from_additional_requirements": False}}
HARNESS = {"provenance": {"type": "harness", "hook": False}}
TEXT = "  HISTORY_DEVELOPER_原字节\r\n"
PERMISSIONS = "<permissions instructions>\nretained permission facts\n</permissions instructions>"


def source_parts():
    return (AnnotatedContent.text(TEXT, "generic.developer_instructions", ORDINARY),
        AnnotatedContent.text(PERMISSIONS, "permissions.instructions", HARNESS))


def source_message(role="developer"):
    return LLMMessage(role, annotated_content=source_parts(), message_metadata={"turn_id": "captured-turn-A"})


def test_source_zip_fills_only_missing_annotations_and_preserves_message_attribution():
    item = {"type": "message", "role": "developer", "id": "original-id",
        "content": [{"type": "input_text", "text": TEXT}, {"type": "input_text", "text": PERMISSIONS}],
        "internal_chat_message_metadata_passthrough": {"turn_id": "original-turn",
            "content_item_kinds": ["generic.developer_instructions"], "content_item_metadata": [ORDINARY]}}
    parts = to_annotated_content(item)
    assert [(part.kind, part.metadata) for part in parts] == [("generic.developer_instructions", ORDINARY), ("unknown", UNKNOWN)]
    assert item["content"] == []
    assert item["internal_chat_message_metadata_passthrough"] == {"turn_id": "original-turn"}
    set_annotated_content(item, parts)
    assert item["id"] == "original-id"
    assert item["internal_chat_message_metadata_passthrough"] == {"turn_id": "original-turn",
        "content_item_kinds": ["generic.developer_instructions", "unknown"],
        "content_item_metadata": [ORDINARY, UNKNOWN]}
    assert item["content"][0]["text"].encode() == TEXT.encode()
    legacy = message_from_parts("user", [AnnotatedContent.new({"type": "input_text", "text": "literal <AGENTS.md>"}, "unknown")])
    assert legacy["internal_chat_message_metadata_passthrough"] == {"content_item_kinds": ["unknown"]}
    assert to_annotated_content({"type": "function_call"}) is None


@pytest.mark.parametrize("stored,expected", [
    ({}, UNKNOWN), ({"harness_injected": False}, UNKNOWN),
    ({"provenance": {"type": "user_configured"}}, UNKNOWN),
    ({"harness_injected": True}, HARNESS),
    ({"source_tool_namespace": "configured-tool", "harness_injected": True},
        {"provenance": {"type": "tool", "namespace": "configured-tool"}}),
])
def test_source_legacy_metadata_never_guesses_from_body(stored, expected):
    assert AnnotatedContent.text("AGENTS.md developer instructions", "unknown", stored).metadata == expected


def test_owned_parts_and_utf8_slices_keep_kind_source_and_clear_stale_output_offsets():
    content = {"type": "output_text", "text": "α😀z", "annotations": [{"index": 0}], "logprobs": ["old"]}
    metadata = deepcopy(ORDINARY)
    part = AnnotatedContent.from_parts(content, "source.kind", metadata)
    content["text"] = "caller mutation"
    metadata["provenance"]["from_additional_requirements"] = True
    owned = part.content
    owned["text"] = "read mutation"
    sliced = part.text_slice(len("α".encode()), len("α😀".encode()))
    assert part.content["text"] == "α😀z"
    assert sliced.content == {"type": "output_text", "text": "😀", "annotations": None, "logprobs": None}
    assert sliced.kind == "source.kind" and sliced.metadata == ORDINARY
    with pytest.raises(UnicodeDecodeError):
        part.text_slice(1, 2)


def test_formal_parts_have_one_text_authority_and_legacy_scalar_messages_still_edit():
    message = source_message()
    assert message.content == TEXT + PERMISSIONS
    assert message.content_kind == "" and message.content_metadata == {}
    assert replace(message, private_model_only=True).content == message.content
    for changed in ["different", ""]:
        with pytest.raises(ValueError, match="annotated_content"):
            replace(message, content=changed)
        with pytest.raises(ValueError, match="annotated_content"):
            message.content = changed
    updated = message.with_annotated_content([source_parts()[1]])
    assert updated.content == PERMISSIONS and message.content == TEXT + PERMISSIONS
    assert updated.message_metadata == message.message_metadata
    assert estimate_llm_message_tokens(message) == estimate_text_tokens(TEXT + PERMISSIONS)
    with pytest.raises(ValueError, match="annotated_content"):
        estimate_llm_message_tokens(message, "conflicting estimator text")
    old = LLMMessage("user")
    assert old.content == ""
    old.content = "plain scalar"
    assert replace(old, content="edited").content == "edited"


@pytest.mark.parametrize("extra", [
    {"content_kind": "false-single-kind"}, {"content_metadata": HARNESS},
    {"is_user_input": True}, {"accepted_input": {"model_item_id": "unrelated"}},
    {"provider_items": [{"type": "reasoning", "encrypted_content": "opaque+/=="}]},
    {"images": [{"data": "not-ported"}]}, {"runtime_context": "not-ported"},
])
def test_text_stage_cannot_override_native_origin_admission_or_another_body(extra):
    with pytest.raises(ValueError):
        LLMMessage("user", annotated_content=source_parts(), **extra)
    with pytest.raises(ValueError):
        LLMMessage("developer", annotated_content=source_parts(),
            message_metadata={"content_item_kinds": ["another authority"]})


@pytest.mark.asyncio
@pytest.mark.parametrize("role", ["developer", "user"])
@pytest.mark.parametrize("enabled", [False, True])
async def test_actual_responses_projection_keeps_parts_turn_attribution_and_existing_gates(role, enabled):
    adapter = OpenAIAdapter(LLMSettings(api_key="fixture", provider="custom", model="explicit", wire_api="responses"))
    adapter.configure_content_item_kinds(enabled)
    message = source_message(role)
    before = deepcopy(message)
    try:
        item, = adapter._build_responses_input([message])
        assert item["content"] == [part.content for part in source_parts()]
        assert item["role"] == role and "id" not in item
        expected = {"turn_id": "captured-turn-A"}
        if enabled:
            expected.update(content_item_kinds=[part.kind for part in source_parts()], content_item_metadata=[ORDINARY, HARNESS])
        assert item["internal_chat_message_metadata_passthrough"] == expected
        payload = {"model": "explicit", "input": [deepcopy(item)]}
        adapter.apply_model_request_policy(ModelRequestPolicy(model="explicit", use_responses_lite=True))
        adapter._apply_responses_request_prefix(payload, model="explicit")
        lite_item, = payload["input"]
        assert lite_item["internal_chat_message_metadata_passthrough"] == expected
        payload = {"model": "explicit", "input": [deepcopy(item)]}
        adapter.apply_model_request_policy(ModelRequestPolicy(model="explicit", use_responses_lite=False))
        adapter._apply_responses_request_prefix(payload, model="explicit")
        ordinary_item, = payload["input"]
        assert ordinary_item["internal_chat_message_metadata_passthrough"] == {
            key: value for key, value in expected.items() if key != "content_item_metadata"
        }
        assert message == before and message.accepted_input is None and not message.is_user_input
    finally:
        await adapter.aclose()


def test_existing_chat_and_anthropic_consumers_receive_ordered_text_projection():
    message = source_message()
    assert message.to_openai_message() == {"role": "developer", "content": TEXT + PERMISSIONS}
    system, messages = AnthropicAdapter._convert_messages([message, LLMMessage("user", "real input")])
    assert system == TEXT + PERMISSIONS
    assert messages == [{"role": "user", "content": "real input"}]


@pytest.mark.parametrize("recent_count", [0, 1, 2, 5])
def test_snapshot_full_partial_and_history_clone_preserve_formal_parts_without_scalar_kind(recent_count):
    builder = ContextBuilder()
    builder._history_store.append(source_message())
    builder._history_store.append(LLMMessage("user", "real input", is_user_input=True))
    builder._history_store.append(LLMMessage("assistant", "answer"))
    snapshot = builder.export_snapshot()
    first = snapshot["history"][0]
    assert first["annotated_content"] == [{"content": part.content, "kind": part.kind, "metadata": part.metadata} for part in source_parts()]
    assert first["message_metadata"] == {"turn_id": "captured-turn-A"}
    assert "content_kind" not in first
    # A cached display projection is not allowed to supersede the durable parts.
    snapshot["history"][0]["content"] = "stale scalar cache"
    frozen = deepcopy(snapshot)
    full = ContextBuilder()
    full.load_snapshot(snapshot)
    partial = ContextBuilder()
    pending = partial.load_snapshot_partial(snapshot, recent_history_count=recent_count)
    partial.prepend_history_messages(ContextBuilder._deserialize_normalized_history(pending))
    assert full.export_snapshot()["history"] == partial.export_snapshot()["history"]
    assert full._history[0].content == TEXT + PERMISSIONS
    assert full._history[0].annotated_content == source_parts()
    assert full._history_tokens_total == partial._history_tokens_total
    assert snapshot == frozen
    cloned = clone_context_builder(full)
    cloned._history[0].message_metadata["turn_id"] = "branch-turn"
    assert full._history[0].message_metadata == {"turn_id": "captured-turn-A"}
    assert cloned._history[0].annotated_content == full._history[0].annotated_content


def test_retained_permission_owner_reads_each_formal_part_and_keeps_native_carrier_semantics():
    message = source_message()
    assert not message.content.startswith("<permissions instructions>")
    assert retained_permissions_fragments([message]) == [PERMISSIONS]
    assert retained_permissions_fragments([LLMMessage("developer", PERMISSIONS)]) == [PERMISSIONS]
