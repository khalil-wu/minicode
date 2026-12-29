from __future__ import annotations

import asyncio
import base64
from copy import deepcopy
from types import SimpleNamespace

import pytest

from backend.agent.context import ContextBuilder
from backend.agent.run_context import RunContext
from backend.agent.state import AgentState
from backend.agent.tool_execution import store_result_events
from backend.app_server.turn_bridge import (
    _create_app_server_dynamic_tool,
    build_v2_tool_item,
    without_notification_media,
)
from backend.artifact.store import ArtifactStore
from backend.llm.audio_preparation import (
    AUDIO_PROCESSING_ERROR_PLACEHOLDER,
    UNSUPPORTED_AUDIO_FORMAT_PLACEHOLDER,
)
from backend.llm.base import LLMMessage, ToolCallEvent
from backend.llm.responses_input import (
    IMAGE_PROCESSING_ERROR_PLACEHOLDER,
    REMOTE_IMAGE_URL_PLACEHOLDER,
    _responses_function_call_output_item,
)
from backend.permissions.context import PermissionContext, ToolExecutionContext


PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jVZkAAAAASUVORK5CYII="


PNG_URL = f"data:image/png;base64,{PNG_B64}"


WAV_B64 = base64.b64encode(b"RIFF\x24\x00\x00\x00WAVEfmt \x10\x00\x00\x00\x01\x00\x01\x00\x40\x1f\x00\x00\x80\x3e\x00\x00\x02\x00\x10\x00data\x00\x00\x00\x00").decode("ascii")


WAV_URL = f"data:audio/wav;base64,{WAV_B64}"


@pytest.mark.asyncio
async def test_core001_dynamic_tool_preserves_multimodal_order_audio_and_completion_media(tmp_path):
    response_items = [
        {"type": "inputText", "text": "A"},
        {"type": "inputImage", "imageUrl": PNG_URL},
        {"type": "inputText", "text": "B"},
        {"type": "inputAudio", "audioUrl": WAV_URL},
        {"type": "inputText", "text": "C"},
    ]

    class FakeSession:
        async def send_request(self, method, params, **_kwargs):
            assert method == "item/tool/call"
            return {"success": True, "contentItems": deepcopy(response_items)}

    async def safe_notify(_method, _payload):
        return None

    active_turn = SimpleNamespace(cancel_event=asyncio.Event())
    dyn_tool = _create_app_server_dynamic_tool(
        spec={"name": "inspect_doc", "description": "Inspect", "inputSchema": {"type": "object"}},
        thread_id="t1",
        turn_id="u1",
        session=FakeSession(),
        active_turn=active_turn,
        safe_notify=safe_notify,
    )
    tool_ctx = ToolExecutionContext(
        permission=PermissionContext(),
        run_context=RunContext(),
        workspace_root=tmp_path,
        conversation_id="conv-dyn",
        turn_id="u1",
        tool_call_id="call-dyn-1",
        artifact_store=ArtifactStore(storage_dir=tmp_path / "artifacts"),
    )
    result = await dyn_tool.execute({"doc": "spec"}, context=tool_ctx)
    assert not result.is_error
    assert result.runtime_metadata["dynamic_content_items"] == response_items

    ctx = ContextBuilder(workspace_root=tmp_path)
    ctx.append_assistant_tool_calls([ToolCallEvent(id="call-dyn-1", name="inspect_doc", arguments={"doc": "spec"})])
    state = AgentState(user_message="inspect")
    events = store_result_events(
        ToolCallEvent(id="call-dyn-1", name="inspect_doc", arguments={"doc": "spec"}),
        result,
        ctx,
        state,
        tool_ctx=tool_ctx,
    )
    result_event = next(ev for ev in events if ev.type == "tool_result")
    assert "not transcribed" not in result_event.data.get("summary", "")
    assert result_event.data["dynamic_content_items"] == response_items

    tool_msg = ctx._history[-1]
    wire = _responses_function_call_output_item(tool_msg)
    assert wire["type"] == "function_call_output"
    assert wire["call_id"] == "call-dyn-1"
    assert wire["output"] == [
        {"type": "input_text", "text": "A"},
        {"type": "input_image", "image_url": PNG_URL, "detail": "high"},
        {"type": "input_text", "text": "B"},
        {"type": "input_audio", "audio_url": WAV_URL},
        {"type": "input_text", "text": "C"},
    ]

    completed_item = build_v2_tool_item(
        "call-dyn-1",
        "inspect_doc",
        {"doc": "spec"},
        status="completed",
        output=result_event.data["summary"],
        is_error=False,
        dynamic_content_items=result_event.data["dynamic_content_items"],
    )
    assert completed_item["type"] == "dynamicToolCall"
    assert completed_item["contentItems"] == response_items

    omitted = without_notification_media(
        "item/completed",
        {"threadId": "t1", "turnId": "u1", "item": completed_item},
    )
    assert omitted["item"]["contentItems"] == [
        {"type": "inputText", "text": "A"},
        {"type": "inputText", "text": "B"},
        {"type": "inputText", "text": "C"},
    ]
    assert completed_item["contentItems"] == response_items


@pytest.mark.asyncio
async def test_core001_dynamic_tool_media_placeholders_and_terminal_contracts():
    msg = LLMMessage(
        role="tool",
        content="",
        name="inspect_doc",
        tool_call_id="call-bad-media",
        native_tool_output=[
            {"type": "input_text", "text": "before"},
            {"type": "input_image", "image_url": "https://example.invalid/pic.png", "detail": "high"},
            {"type": "input_image", "image_url": "data:image/png;base64,not-valid-b64!!!", "detail": "high"},
            {"type": "input_audio", "audio_url": "data:audio/flac;base64,AAAA"},
            {"type": "input_audio", "audio_url": "https://example.invalid/sound.wav"},
            {"type": "input_text", "text": "after"},
        ],
    )
    wire = _responses_function_call_output_item(msg)
    assert wire["output"] == [
        {"type": "input_text", "text": "before"},
        {"type": "input_text", "text": REMOTE_IMAGE_URL_PLACEHOLDER},
        {"type": "input_text", "text": IMAGE_PROCESSING_ERROR_PLACEHOLDER},
        {"type": "input_text", "text": UNSUPPORTED_AUDIO_FORMAT_PLACEHOLDER},
        {"type": "input_text", "text": AUDIO_PROCESSING_ERROR_PLACEHOLDER},
        {"type": "input_text", "text": "after"},
    ]

    # Cancelled dynamic tool contract.
    cancel_turn = SimpleNamespace(cancel_event=asyncio.Event())
    cancel_turn.cancel_event.set()
    dyn_tool = _create_app_server_dynamic_tool(
        spec={"name": "cancel_me", "description": "Cancel", "inputSchema": {"type": "object"}},
        thread_id="t1",
        turn_id="u1",
        session=SimpleNamespace(),
        active_turn=cancel_turn,
        safe_notify=lambda *_a: asyncio.sleep(0),
    )
    cancelled = await dyn_tool.execute({})
    assert cancelled.is_error and cancelled.status == "cancelled"
    assert cancelled.runtime_metadata["dynamic_content_items"] == []
    assert "cancelled" in cancelled.content.lower()

    # Plain text single item collapses to wire string, matching Codex FunctionToolOutput.
    class TextOnlySession:
        async def send_request(self, *_a, **_kw):
            return {"success": False, "contentItems": [{"type": "inputText", "text": "plain failure"}]}

    dyn_fail = _create_app_server_dynamic_tool(
        spec={"name": "fail_text", "description": "Fail", "inputSchema": {"type": "object"}},
        thread_id="t1",
        turn_id="u1",
        session=TextOnlySession(),
        active_turn=SimpleNamespace(cancel_event=asyncio.Event()),
        safe_notify=lambda *_a: asyncio.sleep(0),
    )
    failed = await dyn_fail.execute({})
    assert failed.is_error and failed.status == "failed"
    assert failed.native_tool_output == "plain failure"
    assert failed.runtime_metadata["dynamic_content_items"] == [{"type": "inputText", "text": "plain failure"}]
