"""Tests for BE-TYPED-TOOL-IMAGES-BYPASS-MEDIA-SIZE-RECOVERY."""

from __future__ import annotations

import base64
import io
from types import SimpleNamespace
from typing import Any

import pytest
from PIL import Image

from backend.agent.context import ContextBuilder
from backend.agent.error_withholding import ErrorWithholdingController
from backend.agent.loop_recovery import (
    strip_historical_media as recovery_strip_historical_media,
    try_error_withholding_recovery,
)
from backend.agent.state import AgentState
from backend.llm.base import LLMMessage, ToolCallEvent
from backend.llm.capabilities import ProviderCapabilities
from backend.llm.responses_input import _responses_function_call_output_item


def _valid_png_b64() -> str:
    buf = io.BytesIO()
    Image.new("RGBA", (1, 1), (255, 0, 0, 255)).save(buf, format="PNG")
    return base64.b64encode(buf.getvalue()).decode("ascii")


def _valid_png_data_url() -> str:
    return f"data:image/png;base64,{_valid_png_b64()}"


class _FakeAdapter:
    def __init__(self, *, vision: bool = True, model: str = "vision-model") -> None:
        self.capabilities = ProviderCapabilities(
            provider="openai",
            model=model,
            vision=vision,
            native_compaction=False,
        )
        self._model = model
        self._settings = SimpleNamespace(model=model)


def _typed_items(tag: str) -> list[dict[str, Any]]:
    return [
        {"type": "input_text", "text": f"before-{tag}"},
        {"type": "input_image", "image_url": _valid_png_data_url()},
        {"type": "input_text", "text": f"after-{tag}"},
    ]


@pytest.mark.parametrize(
    "field_name",
    [
        "code_mode_output",
        "mcp_output",
        "history_notes_output",
        "native_tool_output",
    ],
)
@pytest.mark.asyncio
async def test_typed_tool_images_included_in_media_size_recovery_and_restored(
    field_name: str,
) -> None:
    llm_a = _FakeAdapter(vision=True, model="model-a")
    builder = ContextBuilder(llm=llm_a)
    state = AgentState(user_message="turn 1")
    await builder.start_turn("turn 1", state)

    call_id = f"call_{field_name}"
    builder.append_assistant_tool_calls(
        [ToolCallEvent(id=call_id, name="tool_exec", arguments={"k": "v"})]
    )
    tool_msg = LLMMessage(
        role="tool",
        name="tool_exec",
        tool_call_id=call_id,
        content=f"log-{field_name}",
        is_error=True,
        **{field_name: _typed_items(field_name)},
    )
    builder._history_store.append(tool_msg, raw_content=tool_msg.content)

    # Next user turn without new attachments
    state2 = AgentState(user_message="turn 2")
    await builder.start_turn("turn 2", state2)

    stats = builder.strip_historical_media(keep_recent_user_turns=1)
    assert stats == {"messages": 1, "images": 1, "documents": 0}

    # Repeated strip is a no-op
    assert builder.strip_historical_media(keep_recent_user_turns=1) == {
        "messages": 0,
        "images": 0,
        "documents": 0,
    }

    # Recovery request omits input_image while preserving call_id, is_error, and text order
    projected = await builder.build(state2, allow_time_based_microcompact=False)
    projected_tool = next(m for m in projected if m.tool_call_id == call_id)
    assert projected_tool.is_error is True
    assert projected_tool.name == "tool_exec"
    typed_body = getattr(projected_tool, field_name)
    assert isinstance(typed_body, list)
    assert [item["type"] for item in typed_body] == [
        "input_text",
        "input_text",
        "input_text",
    ]
    assert typed_body[0]["text"] == f"before-{field_name}"
    assert "[media-size recovery]" in typed_body[1]["text"]
    assert "do not support image input" not in typed_body[1]["text"]
    assert typed_body[2]["text"] == f"after-{field_name}"
    assert not projected_tool.has_image_inputs()

    # Wire projection also has zero input_image items
    wire_item = _responses_function_call_output_item(projected_tool)
    assert wire_item["call_id"] == call_id
    assert not any(
        isinstance(part, dict) and part.get("type") == "input_image"
        for part in wire_item["output"]
    )

    # Canonical history still retains the original input_image
    canonical_tool = next(m for m in builder._history if m.tool_call_id == call_id)
    assert canonical_tool.has_image_inputs()
    assert getattr(canonical_tool, field_name)[1]["type"] == "input_image"

    # Model switch clears withheld set and restores original typed image
    llm_b = _FakeAdapter(vision=True, model="model-b")
    builder.bind_llm(llm_b)
    after_switch = await builder.build(state2, allow_time_based_microcompact=False)
    restored_after_switch = next(m for m in after_switch if m.tool_call_id == call_id)
    assert restored_after_switch.has_image_inputs()
    assert getattr(restored_after_switch, field_name)[1]["type"] == "input_image"

    # Re-withhold, then verify snapshot cold recovery restores original typed image
    assert builder.strip_historical_media(keep_recent_user_turns=1)["images"] == 1
    snapshot = builder.export_snapshot()
    cold_builder = ContextBuilder(llm=llm_a)
    cold_builder.load_snapshot(snapshot)
    after_cold = await cold_builder.build(state2, allow_time_based_microcompact=False)
    restored_after_cold = next(m for m in after_cold if m.tool_call_id == call_id)
    assert restored_after_cold.has_image_inputs()
    assert getattr(restored_after_cold, field_name)[1]["type"] == "input_image"

    # Next new user turn clears withheld set and restores original typed image
    state3 = AgentState(user_message="turn 3")
    await builder.start_turn("turn 3", state3)
    after_new_turn = await builder.build(state3, allow_time_based_microcompact=False)
    restored_after_turn = next(m for m in after_new_turn if m.tool_call_id == call_id)
    assert restored_after_turn.has_image_inputs()


@pytest.mark.asyncio
async def test_latest_user_attachments_protected_and_ordinary_media_stripped() -> None:
    llm = _FakeAdapter(vision=True)
    builder = ContextBuilder(llm=llm)

    # Older user message with ordinary image + PDF
    old_user = LLMMessage(
        role="user",
        content="older user turn",
        images=[{"media_type": "image/png", "data": _valid_png_b64()}],
        documents=[{"media_type": "application/pdf", "data": "JVBERi0xLjQK", "file_name": "a.pdf"}],
        is_user_input=True,
    )
    builder._history_store.append(old_user, raw_content=old_user.content)

    # Latest user turn with an image attachment that must remain protected
    latest_user = LLMMessage(
        role="user",
        content="latest user turn",
        images=[{"media_type": "image/png", "data": _valid_png_b64()}],
        is_user_input=True,
    )
    builder._history_store.append(latest_user, raw_content=latest_user.content)

    stats = builder.strip_historical_media(keep_recent_user_turns=1)
    assert stats == {"messages": 1, "images": 1, "documents": 1}

    projected = await builder.build(
        AgentState(user_message="latest user turn"),
        allow_time_based_microcompact=False,
    )
    old_projected = next(m for m in projected if "older user turn" in m.content)
    latest_projected = next(m for m in projected if "latest user turn" in m.content)
    assert old_projected.images == []
    assert old_projected.documents == []
    assert "[media-size recovery]" in old_projected.content
    assert len(latest_projected.images) == 1


@pytest.mark.asyncio
async def test_text_only_model_keeps_capability_omission_placeholder() -> None:
    text_only_llm = _FakeAdapter(vision=False, model="text-only")
    builder = ContextBuilder(llm=text_only_llm)
    state = AgentState(user_message="turn 1")
    await builder.start_turn("turn 1", state)
    builder.append_assistant_tool_calls(
        [ToolCallEvent(id="call_cm", name="tool_exec", arguments={})]
    )
    tool_msg = LLMMessage(
        role="tool",
        name="tool_exec",
        tool_call_id="call_cm",
        content="log",
        code_mode_output=_typed_items("cm"),
    )
    builder._history_store.append(tool_msg, raw_content="log")

    projected = await builder.build(state, allow_time_based_microcompact=False)
    projected_tool = next(m for m in projected if m.tool_call_id == "call_cm")
    assert projected_tool.code_mode_output[1]["text"] == (
        "image content omitted because you do not support image input"
    )


@pytest.mark.asyncio
async def test_try_error_withholding_recovery_recovers_typed_image_without_emergency_compact() -> None:
    llm = _FakeAdapter(vision=True)
    builder = ContextBuilder(llm=llm)
    state = AgentState(user_message="turn 1")
    await builder.start_turn("turn 1", state)
    builder.append_assistant_tool_calls(
        [ToolCallEvent(id="call_rec", name="tool_exec", arguments={})]
    )
    tool_msg = LLMMessage(
        role="tool",
        name="tool_exec",
        tool_call_id="call_rec",
        content="log",
        code_mode_output=_typed_items("rec"),
    )
    builder._history_store.append(tool_msg, raw_content="log")
    state2 = AgentState(user_message="turn 2")
    await builder.start_turn("turn 2", state2)

    compact_called = False

    async def fail_if_compact(_state: AgentState, _ctx: ContextBuilder) -> bool:
        nonlocal compact_called
        compact_called = True
        return False

    recovered = await try_error_withholding_recovery(
        error_controller=ErrorWithholdingController(),
        classification=SimpleNamespace(error_type="media_size", provider_error_type="invalid_request"),
        error_content="Image exceeds 5 MB limit",
        state=state2,
        context=builder,
        compact=fail_if_compact,
        strip_media=recovery_strip_historical_media,
    )
    assert recovered is True
    assert compact_called is False
    projected = await builder.build(state2, allow_time_based_microcompact=False)
    projected_tool = next(m for m in projected if m.tool_call_id == "call_rec")
    assert not projected_tool.has_image_inputs()
