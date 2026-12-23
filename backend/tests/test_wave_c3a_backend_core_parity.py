"""Wave C3a regression tests for the 9 backend-core parity audit items.

Covers:
1. AUDIT261205-CORE-001: Dynamic tool media order, model audio, completion media & omission gate.
2. HARNESS-RETAIN-CLIENT-TOOL-OUTPUTS: AppServer/SDK retain provenance & orphan-repair normalization.
3. AUDIT261205-CORE-007: Unsampled subagent mail retention before/after compaction & ACK proof.
4. AUDIT261204-W8RS1-14: Post-turn compaction threshold runtime consumer.
5. AUDIT261205-CORE-011: Reopen mailbox queue when continuing after final item (Stop Hook / end_turn=False).
6. AUDIT261205-CORE-012: Preserve native Responses `message` items across snapshot export/load.
7. AUDIT261205-CORE-013: Explicit skill activation uses refreshed step skill snapshot.
8. AUDIT261204-W5AG2-03: Strip complete hidden memory citation tags even when body is unparseable.
9. AUDIT261205-CORE-014: Code Mode store writes commit atomically only on non-cancelled completion.
"""

from __future__ import annotations

import asyncio
import base64
from copy import deepcopy
from dataclasses import replace
import json
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import httpx
import pytest

from backend.agent.answer_acceptance import apply_stop_hook_policy
from backend.agent.answer_commit_projection import build_answer_commit_projection
from backend.agent.async_compaction import AsyncCompaction
from backend.agent.code_execution import CodeExecutionRuntime
from backend.agent.code_execution_store import CodeExecutionStore
from backend.agent.code_execution_vm import CodeVM
from backend.agent.context import ContextBuilder, _sanitize_provider_items
from backend.agent.context_window import ContextWindowConfig
from backend.agent.loop_process_events import model_process_text_event
from backend.agent.mailbox_delivery import (
    _parent_notification_model_input,
    inject_parent_notifications,
    inject_subagent_mailbox_updates,
)
from backend.agent.message import AgentEvent
from backend.agent.provider_follow_up import retain_provider_follow_up
from backend.agent.provider_text_projection import (
    finish_provider_text_item,
    project_provider_text_chunk,
)
from backend.agent.run_context import RunContext
from backend.agent.runtime_records import SwarmMessageRecord
from backend.agent.skill_activation import activate_turn_skills
from backend.agent.state import AgentState
from backend.agent.stream_attempt import StreamAttemptState, StreamTextState
from backend.agent.stream_sanitizer import ThinkingStreamSanitizer
from backend.agent.tool_execution import store_result_events
from backend.agent.turn_context_runtime import _coerce_extension_context_messages
from backend.agent.turn_input import TurnInputQueue
from backend.agent.turn_iteration_execution import TurnIterationExecutor
from backend.agent.turn_iteration_runtime import TurnIterationRuntime
from backend.agent.turn_kernel import TurnKernel
from backend.app_server.turn_bridge import (
    _create_app_server_dynamic_tool,
    build_turn_tool_output_message,
    build_v2_tool_item,
    response_item_to_llm_message_and_v2,
    validate_and_normalize_tool_output,
    without_notification_media,
)
from backend.artifact.store import ArtifactStore
from backend.config import LLMSettings
from backend.config_layers import ConfigLayer, ConfigLayerSource, ConfigLayerStack
from backend.feature_flags import FeatureFlags
from backend.hooks.manager import HookResult
from backend.llm.audio_preparation import (
    AUDIO_PROCESSING_ERROR_PLACEHOLDER,
    UNSUPPORTED_AUDIO_FORMAT_PLACEHOLDER,
)
from backend.llm.base import (
    LLMMessage,
    LLMTurnContext,
    StreamEvent,
    StreamEventType,
    ToolCallEvent,
)
from backend.llm.compaction_v2 import retained_input
from backend.llm.native_compaction import native_compaction_windows
from backend.llm.openai_adapter import OpenAIAdapter
from backend.llm.responses_input import (
    IMAGE_PROCESSING_ERROR_PLACEHOLDER,
    REMOTE_IMAGE_URL_PLACEHOLDER,
    _responses_function_call_output_item,
)
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.skills.loader import SkillLoader
from backend.skills.manager import SkillManager
from backend.tools.registry import ToolRegistry
from backend.tools.toolsets import ACTIVE_TOOLSET_POLICY_METADATA_KEY, ToolsetPolicy


PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jVZkAAAAASUVORK5CYII="
PNG_URL = f"data:image/png;base64,{PNG_B64}"
WAV_B64 = base64.b64encode(b"RIFF\x24\x00\x00\x00WAVEfmt \x10\x00\x00\x00\x01\x00\x01\x00\x40\x1f\x00\x00\x80\x3e\x00\x00\x02\x00\x10\x00data\x00\x00\x00\x00").decode("ascii")
WAV_URL = f"data:audio/wav;base64,{WAV_B64}"
ROOT = Path(__file__).resolve().parents[2]


# ---------------------------------------------------------------------------
# 1. AUDIT261205-CORE-001
# ---------------------------------------------------------------------------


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


# ---------------------------------------------------------------------------
# 2. HARNESS-RETAIN-CLIENT-TOOL-OUTPUTS
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_harness_retain_client_tool_outputs_end_to_end():
    def forbid_network(_request):
        raise AssertionError("network forbidden")

    async with httpx.AsyncClient(transport=httpx.MockTransport(forbid_network)) as client:
        adapter = OpenAIAdapter(
            LLMSettings(
                provider="custom",
                model="audit-retain",
                base_url="https://fixture.invalid/v1",
                api_key="fixture",
                wire_api="responses",
            ),
            http_client=client,
        )
        try:
            spec_on = validate_and_normalize_tool_output(
                {"name": "calendar_result", "output": "client evidence", "retain": True},
                has_non_empty_input=False,
            )
            msg_on = build_turn_tool_output_message(spec_on)
            assert msg_on.role == "tool"
            assert msg_on.tool_call_id is None
            assert msg_on.name == "calendar_result"
            assert msg_on.client_authored is True
            assert "retain" not in msg_on.provider_items[0]

            # AppServer retain=True enters V2 compaction selection when flag enabled, skipped when disabled.
            retained_on = retained_input(adapter, [msg_on], retain_client_tool_outputs=True)
            assert retained_on == [
                {"type": "function_call_output", "call_id": None, "name": "calendar_result", "output": "client evidence"}
            ]
            assert retained_input(adapter, [msg_on], retain_client_tool_outputs=False) == []

            # AppServer retain=False does NOT enter V2 compaction, yet survives repair/projection for the next turn.
            spec_off = validate_and_normalize_tool_output(
                {"name": "ephemeral_result", "output": "transient", "retain": False},
                has_non_empty_input=False,
            )
            msg_off = build_turn_tool_output_message(spec_off)
            assert msg_off.client_authored is False
            assert retained_input(adapter, [msg_off], retain_client_tool_outputs=True) == []

            # SDK tool-role named output with call_id=None survives reconcile, budget projection, extension validation, and snapshot round-trip.
            sdk_tool = LLMMessage(
                role="tool",
                content="sdk evidence",
                name="calendar_result",
                tool_call_id=None,
                client_authored=True,
            )
            builder = ContextBuilder(llm=adapter)
            builder._history_store.append(msg_on)
            builder._history_store.append(msg_off)
            builder._history_store.append(sdk_tool)
            assert builder.reconcile_dangling_tool_calls() == 0
            assert len(builder._history) == 3
            projected = builder._get_history_within_budget()
            assert len(projected) == 3
            assert len(_coerce_extension_context_messages([msg_on, msg_off, sdk_tool])) == 3

            # Wire projection emits valid standalone named function_call_output items.
            wire = adapter._build_responses_input(projected)
            assert [item["type"] for item in wire] == ["function_call_output"] * 3
            assert all(item["call_id"] is None and item["name"] for item in wire)

            # Snapshot round-trip preserves client_authored and provider_items.
            snap = json.loads(json.dumps(builder.export_snapshot()))
            restored = ContextBuilder(llm=adapter)
            restored.load_snapshot(snap)
            assert [m.client_authored for m in restored._history] == [True, False, True]
            assert len(retained_input(adapter, restored._history, retain_client_tool_outputs=True)) == 2

            # Negative control: real orphan with non-None call_id is still dropped/rejected.
            orphan = LLMMessage(role="tool", content="orphan", tool_call_id="missing-call", name="read_file")
            builder._history_store.append(orphan)
            builder.reconcile_dangling_tool_calls()
            assert len(builder._history) == 3
            with pytest.raises(ValueError, match="orphan tool result"):
                _coerce_extension_context_messages([orphan])

            # Developer client_authored injection also survives snapshot round-trip.
            dev_msg, _ = response_item_to_llm_message_and_v2(
                {"type": "message", "role": "developer", "content": [{"type": "input_text", "text": "client dev"}]}
            )
            assert dev_msg.client_authored is True
            assert len(retained_input(adapter, [dev_msg], retain_client_developer_messages=True)) == 1
        finally:
            await adapter.aclose()


# ---------------------------------------------------------------------------
# 3. AUDIT261205-CORE-007
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_core007_unsampled_mail_retained_after_summary_and_verified_before_ack():
    requests = []

    def local_compaction_response(request):
        requests.append(json.loads(request.content))
        events = [
            {
                "type": "response.output_item.done",
                "item": {"type": "compaction", "id": f"cmp-{len(requests)}", "encrypted_content": f"opaque-{len(requests)}"},
            },
            {
                "type": "response.completed",
                "response": {"id": f"resp-{len(requests)}", "status": "completed", "usage": {"input_tokens": 120, "output_tokens": 15}},
            },
        ]
        return httpx.Response(
            200,
            headers={"content-type": "text/event-stream"},
            content="".join("data: " + json.dumps(v) + "\n\n" for v in events).encode(),
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(local_compaction_response)) as client:
        adapter = OpenAIAdapter(
            LLMSettings(
                provider="custom",
                model="audit-v2",
                base_url="https://fixture.invalid/v1",
                api_key="fixture",
                wire_api="responses",
                max_tokens=1024,
            ),
            http_client=client,
        )
        try:
            adapter.configure_remote_compaction("v2")
            builder = ContextBuilder(llm=adapter)
            builder.bind_llm_turn_context(LLMTurnContext())
            state = AgentState(user_message="Parent task")
            await builder.start_turn("Parent task", state)

            # Inject an earlier notification and mark it as sampled by regular inference.
            old_notif = {
                "notification_id": "notif-old",
                "kind": "subagent_completed",
                "status": "pending",
                "payload": {
                    "source_spawn_version": "v2",
                    "author_agent_path": "/root/old_child",
                    "recipient_agent_path": "/root",
                    "status": "completed",
                    "content": "Already sampled old child evidence",
                    "error": "",
                },
            }
            old_input = _parent_notification_model_input(old_notif, SimpleNamespace())
            builder.append_agent_input_messages([old_input])
            builder.mark_regular_inference_sampled(list(builder._history))

            # Now inject a new unsampled FINAL_ANSWER via production inject_parent_notifications.
            new_notif = {
                "notification_id": "notif-new",
                "kind": "subagent_completed",
                "status": "pending",
                "payload": {
                    "source_spawn_version": "v2",
                    "author_agent_path": "/root/child",
                    "recipient_agent_path": "/root",
                    "status": "completed",
                    "content": "Unsampled child evidence UNIQUE-472",
                    "error": "",
                },
            }
            acked = []
            runtime = SimpleNamespace(
                list_parent_notifications=lambda **_kw: [new_notif],
                list_swarm_messages=lambda **_kw: [],
                ack_parent_notification=lambda nid, **_kw: acked.append(nid),
                mark_parent_notification_delivered=lambda *_a, **_kw: None,
                mark_parent_notification_failed=lambda *_a, **_kw: None,
            )
            queue = TurnInputQueue()
            queue.begin_turn("audit-run")
            run_ctx = RunContext(turn_input_queue=queue, agent_runtime=runtime)
            injected = await inject_parent_notifications(
                ctx=builder,
                state=state,
                metadata={"run_id": "audit-run"},
                runtime=runtime,
                run_context=run_ctx,
                parent_run_id="audit-run",
                conversation_id="audit-conv",
            )
            assert injected == 1

            # Pre-turn V2 compaction runs before regular inference.
            await builder.compact(restore_state=state)
            after_first = adapter._build_responses_input(builder._history)
            types = [item.get("type") for item in after_first]
            assert "compaction" in types and "agent_message" in types
            # Compaction checkpoint MUST precede pending unsampled mail.
            assert types.index("compaction") < types.index("agent_message")
            agent_texts = [
                item["content"][0]["text"] for item in after_first if item.get("type") == "agent_message"
            ]
            assert any("UNIQUE-472" in t for t in agent_texts)
            assert not any("Already sampled old child" in t for t in agent_texts)
            assert state.prompt_context["delivered_parent_notification_ids"] == ["notif-new"]

            # A second compaction before regular inference STILL keeps the unsampled mail after summary.
            await builder.compact(restore_state=state)
            after_second = adapter._build_responses_input(builder._history)
            types2 = [item.get("type") for item in after_second]
            assert types2.index("compaction") < types2.index("agent_message")
            assert any("UNIQUE-472" in item["content"][0]["text"] for item in after_second if item.get("type") == "agent_message")

            # Regular inference succeeds with the compacted history -> ACK confirms notif-new and advances sampled_through.
            sampled_msgs = list(builder._history)
            builder.mark_regular_inference_sampled(sampled_msgs)
            executor = object.__new__(TurnIterationExecutor)
            executor.agent_state = state
            executor.run_record = SimpleNamespace(run_id="audit-run", conversation_id="audit-conv")
            executor.runtime = runtime
            executor._ack_consumed_parent_notifications(sampled_messages=sampled_msgs)
            assert acked == ["notif-new"]

            # After regular sampling, subsequent compaction filters out the now-sampled FINAL_ANSWER.
            await builder.compact(restore_state=state)
            after_sampled = adapter._build_responses_input(builder._history)
            assert [item for item in after_sampled if item.get("type") == "agent_message"] == []

            # Oversized (>10,000 tokens) unsampled mail is NOT retained and MUST NOT be falsely ACKed.
            huge_notif = {
                "notification_id": "notif-huge",
                "kind": "subagent_completed",
                "status": "pending",
                "payload": {
                    "source_spawn_version": "v2",
                    "author_agent_path": "/root/big",
                    "recipient_agent_path": "/root",
                    "status": "completed",
                    "content": "X" * 50_000,
                    "error": "",
                },
            }
            acked.clear()
            runtime_huge = SimpleNamespace(
                list_parent_notifications=lambda **_kw: [huge_notif],
                list_swarm_messages=lambda **_kw: [],
                ack_parent_notification=lambda nid, **_kw: acked.append(nid),
                mark_parent_notification_delivered=lambda *_a, **_kw: None,
                mark_parent_notification_failed=lambda *_a, **_kw: None,
            )
            await inject_parent_notifications(
                ctx=builder,
                state=state,
                metadata={"run_id": "audit-run"},
                runtime=runtime_huge,
                run_context=run_ctx,
                parent_run_id="audit-run",
                conversation_id="audit-conv",
            )
            await builder.compact(restore_state=state)
            after_huge = adapter._build_responses_input(builder._history)
            assert [item for item in after_huge if item.get("type") == "agent_message"] == []
            assert "delivered_parent_notification_ids" not in state.prompt_context
            executor.runtime = runtime_huge
            executor._ack_consumed_parent_notifications(sampled_messages=list(builder._history))
            assert acked == []
        finally:
            await adapter.aclose()


# ---------------------------------------------------------------------------
# 4. AUDIT261204-W8RS1-14
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_w8rs1_14_post_turn_compaction_threshold_consumer_and_guards():
    requests = []

    def local_compaction_response(request):
        requests.append(json.loads(request.content))
        events = [
            {"type": "response.output_item.done", "item": {"type": "compaction", "id": "cmp-pt", "encrypted_content": "opaque-pt"}},
            {"type": "response.completed", "response": {"id": "resp-pt", "status": "completed",
                "output": [{"type": "compaction", "id": "cmp-pt", "encrypted_content": "opaque-pt"}],
                "usage": {"input_tokens": 90, "output_tokens": 10}}},
        ]
        return httpx.Response(
            200,
            headers={"content-type": "text/event-stream"},
            content="".join("data: " + json.dumps(v) + "\n\n" for v in events).encode(),
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(local_compaction_response)) as client:
        adapter = OpenAIAdapter(
            LLMSettings(
                provider="custom",
                model="audit-post-turn",
                base_url="https://fixture.invalid/v1",
                api_key="fixture",
                wire_api="responses",
            ),
            http_client=client,
        )
        adapter.configure_remote_compaction("v2")
        try:
            def make_ctx(threshold_percent: int, usage_tokens: int, *, token_budget: bool = False):
                ctx = ContextBuilder(llm=adapter)
                ctx._model_context_window_config = ContextWindowConfig.from_settings({
                    "model_context_window": 1000,
                    "model_post_turn_compact_threshold_percent": threshold_percent,
                })
                ctx._context_window_model_info = SimpleNamespace(
                    context_window=1000,
                    max_context_window=1000,
                    effective_context_window_percent=95,
                    auto_compact_token_limit=None,
                    model_messages={},
                    extra={},
                )
                if token_budget:
                    ctx._context_window_token_budget_enabled = True
                ctx._history = [
                    LLMMessage(role="user", content="task", is_user_input=True),
                    LLMMessage(role="assistant", content="completed answer"),
                ]
                ctx._context_window_state.last_response_total_tokens = usage_tokens
                ctx._context_window_state.last_usage_history_count = len(ctx._history)
                return ctx

            # 1) Threshold reached (600 >= 50% of 950), regular limit NOT reached (600 < 950), async OFF -> compacts!
            ctx = make_ctx(50, 600)
            state = AgentState(user_message="task")
            executor = object.__new__(TurnIterationExecutor)
            executor.context_builder = ctx
            executor.agent_state = state
            assert ctx.context_window_status()["turn_end_compaction_threshold_reached"] is True
            assert ctx.context_window_status()["token_limit_reached"] is False
            events = [ev.type async for ev in executor.settle_context(needs_follow_up=False, tool_schemas=[])]
            assert "context_compacted" in events
            assert ctx._compaction_count == 1
            assert state.stopped_reason is None

            # 2) Below threshold (300 < 475) -> no compaction.
            ctx_low = make_ctx(50, 300)
            executor_low = object.__new__(TurnIterationExecutor)
            executor_low.context_builder = ctx_low
            executor_low.agent_state = AgentState(user_message="task")
            assert [ev.type async for ev in executor_low.settle_context(needs_follow_up=False, tool_schemas=[])] == []
            assert ctx_low._compaction_count == 0

            # 3) Disabled threshold (0) -> no compaction.
            ctx_off = make_ctx(0, 600)
            executor_off = object.__new__(TurnIterationExecutor)
            executor_off.context_builder = ctx_off
            executor_off.agent_state = AgentState(user_message="task")
            assert [ev.type async for ev in executor_off.settle_context(needs_follow_up=False, tool_schemas=[])] == []
            assert ctx_off._compaction_count == 0

            # 4) Pending input in turn_kernel -> no compaction.
            ctx_pending = make_ctx(50, 600)
            q = TurnInputQueue()
            q.begin_turn("run-1")
            q.enqueue_command(SimpleNamespace(data={"content": "follow-up steer"}))
            assert q.pending_count() == 1
            executor_pending = object.__new__(TurnIterationExecutor)
            executor_pending.context_builder = ctx_pending
            executor_pending.agent_state = AgentState(user_message="task")
            executor_pending.turn_kernel = SimpleNamespace(has_pending_input=lambda: q.pending_count() > 0)
            assert [ev.type async for ev in executor_pending.settle_context(needs_follow_up=False, tool_schemas=[])] == []
            assert ctx_pending._compaction_count == 0

            # 5) Cancelled -> no compaction.
            ctx_cancel = make_ctx(50, 600)
            cancel_ev = asyncio.Event()
            cancel_ev.set()
            executor_cancel = object.__new__(TurnIterationExecutor)
            executor_cancel.context_builder = ctx_cancel
            executor_cancel.agent_state = AgentState(user_message="task")
            executor_cancel.tool_context = SimpleNamespace(cancel_event=cancel_ev)
            assert [ev.type async for ev in executor_cancel.settle_context(needs_follow_up=False, tool_schemas=[])] == []
            assert ctx_cancel._compaction_count == 0

            # 6) needs_follow_up=True -> no post-turn compaction.
            ctx_follow = make_ctx(50, 600)
            executor_follow = object.__new__(TurnIterationExecutor)
            executor_follow.context_builder = ctx_follow
            executor_follow.agent_state = AgentState(user_message="task")
            assert [ev.type async for ev in executor_follow.settle_context(needs_follow_up=True, tool_schemas=[])] == []
            assert ctx_follow._compaction_count == 0

            # 7) Compaction failure preserves the completed answer (does NOT set stopped_reason).
            ctx_fail = make_ctx(50, 600)
            fail_state = AgentState(user_message="task")
            async def boom(**_kw):
                raise RuntimeError("transient post-turn error")
            ctx_fail.compact = boom
            executor_fail = object.__new__(TurnIterationExecutor)
            executor_fail.context_builder = ctx_fail
            executor_fail.agent_state = fail_state
            fail_events = [ev async for ev in executor_fail.settle_context(needs_follow_up=False, tool_schemas=[])]
            assert any(ev.type == "item.completed" and ev.data["item"]["status"] == "failed" for ev in fail_events)
            assert fail_state.stopped_reason is None

            # 8) AsyncCompaction.maybe_start skips post_turn launch when foreground turn-end threshold is reached.
            ctx_async = make_ctx(50, 600)
            owner = AsyncCompaction()
            execution = SimpleNamespace(
                llm=adapter,
                model_info=ctx_async._context_window_model_info,
                config=SimpleNamespace(
                    feature_flags=FeatureFlags({"async_compaction": True}),
                    config_layer_stack=None,
                ),
            )
            owner.maybe_start(
                ctx_async,
                AgentState(user_message="task"),
                execution=execution,
                tools=[],
                metadata={},
                run_context=RunContext(),
                rollout_budget=SimpleNamespace(record_usage_total=lambda *_a: None),
                phase="post_turn",
            )
            assert owner.current is None
        finally:
            await adapter.aclose()


# ---------------------------------------------------------------------------
# 5. AUDIT261205-CORE-011
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["stop_hook", "end_turn_false"])
async def test_core011_continuation_reopens_mailbox_delivery_for_current_turn(kind):
    class BlockingHook:
        def has_hooks(self, _event):
            return True

        async def run_stop(self, *_args, **_kwargs):
            return HookResult(blocked=True, feedback="Check one more thing.")

    queue = TurnInputQueue()
    queue.begin_turn("audit-run")
    mail = SwarmMessageRecord(
        message_id="mail-1",
        sender_id="child",
        recipient_id="parent",
        content="Queued child result.",
        seq=1,
        delivery_mode="queue_only",
    )
    runtime = SimpleNamespace(
        has_pending_agent_input=lambda **_kw: False,
        list_swarm_messages=lambda **_kw: [mail],
    )
    owner = RunContext(turn_input_queue=queue, agent_runtime=runtime)
    kernel = TurnKernel.__new__(TurnKernel)
    kernel._turn_input_queue = queue
    kernel.runtime = runtime
    kernel.metadata = {"run_id": "audit-run"}
    kernel.run_record = SimpleNamespace(run_id="audit-run", conversation_id="audit-conv")

    context = ContextBuilder()
    state = AgentState(user_message="Hi")
    text = StreamTextState()
    text.record_visible_text("Candidate answer.")
    text.append_final_text("Candidate answer.", item_id="answer")
    text.saw_final_answer_phase = True
    item = {
        "type": "message",
        "id": "answer",
        "role": "assistant",
        "phase": "final_answer",
        "content": [{"type": "output_text", "text": "Candidate answer."}],
    }
    assert kernel.observe_completed_assistant_item(item) is True
    assert queue.mailbox_phase.value == "next_turn"

    if kind == "stop_hook":
        context.bind_hook_manager(BlockingHook())
        decision = await apply_stop_hook_policy(
            user_message="Hi",
            candidate_text="Candidate answer.",
            state=state,
            context_builder=context,
            stream_text=text,
            provider_phase="final_answer",
            provider_items=[item],
            turn_kernel=kernel,
        )
        assert decision.action == "retry"
    else:
        stream = StreamAttemptState()
        stream.end_turn = False
        stream.response_phase = "final_answer"
        stream.response_items = [item]
        list(
            retain_provider_follow_up(
                state=state,
                stream_state=stream,
                stream_text=text,
                context_builder=context,
                turn_kernel=kernel,
            )
        )

    assert queue.mailbox_phase.value == "current_turn"
    injected = await inject_subagent_mailbox_updates(
        ctx=context,
        state=state,
        metadata=kernel.metadata,
        conversation_id="audit-conv",
        run_context=owner,
    )
    assert injected == 1
    assert any("Queued child result." in m.content for m in context._history)

    # Sealed queue or wrong turn_id must NEVER be reopened.
    queue.seal_and_drain_commands()
    assert kernel.accept_mailbox_for_current_turn() is False
    assert queue.mailbox_phase.value == "sealed"


# ---------------------------------------------------------------------------
# 6. AUDIT261205-CORE-012
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_core012_native_responses_messages_survive_snapshot_export_and_import():
    items = [
        {"type": "reasoning", "id": "reason-one", "encrypted_content": "opaque-reasoning", "summary": []},
        {
            "type": "message",
            "id": "message-one",
            "role": "assistant",
            "status": "completed",
            "phase": "commentary",
            "encrypted_content": "opaque-msg-blob",
            "content": [
                {"type": "output_text", "text": "Intermediate.", "annotations": [{"type": "url_citation", "url": "https://example.invalid"}]},
            ],
        },
        {
            "type": "message",
            "id": "message-two",
            "role": "assistant",
            "status": "completed",
            "content": [{"type": "output_text", "text": "Second chunk.", "annotations": []}],
        },
    ]
    wire = {
        "type": "response.completed",
        "response": {
            "id": "response-one",
            "status": "completed",
            "end_turn": False,
            "output": items,
            "usage": {"input_tokens": 10, "output_tokens": 4},
        },
    }

    def respond(_request):
        return httpx.Response(
            200,
            headers={"content-type": "text/event-stream"},
            text="data: " + json.dumps(wire) + "\n\n",
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
        adapter = OpenAIAdapter(
            LLMSettings(
                provider="custom",
                model="native-model",
                api_key="fixture",
                base_url="https://fixture.invalid/v1",
                wire_api="responses",
                proxy_mode="direct",
            ),
            http_client=client,
        )
        try:
            events = [ev async for ev in adapter.stream_chat([LLMMessage(role="user", content="Hi")])]
            done = next(ev for ev in events if ev.type == StreamEventType.DONE)
            assert done.end_turn is False and done.provider_items == items

            context = ContextBuilder()
            context.append_user("Hi")
            stream = StreamAttemptState()
            stream.end_turn = done.end_turn
            stream.response_phase = "commentary"
            stream.response_items = done.provider_items
            text = StreamTextState()
            text.record_visible_text("Intermediate.Second chunk.")
            list(retain_provider_follow_up(state=AgentState(user_message="Hi"), stream_state=stream, stream_text=text, context_builder=context))

            before = adapter._build_responses_input(context._history)
            snapshot = json.loads(json.dumps(context.export_snapshot()))
            assert snapshot["history"][-1]["provider_items"] == items

            restored = ContextBuilder()
            restored.load_snapshot(snapshot)
            assert restored._history[-1].provider_items == items
            after = adapter._build_responses_input(restored._history)
            assert after == before

            # Invalid/malformed message items are still rejected.
            bad_items = [
                {"type": "message", "role": "", "content": []},
                {"type": "message", "role": "assistant", "content": ["not-a-dict"]},
                {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": object()}]},
            ]
            assert _sanitize_provider_items(bad_items) == []
        finally:
            await adapter.aclose()


# ---------------------------------------------------------------------------
# 7. AUDIT261205-CORE-013
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize("initially_enabled,refreshed_enabled", [(True, False), (False, True)])
async def test_core013_refreshed_skill_snapshot_used_for_explicit_activation(
    initially_enabled: bool,
    refreshed_enabled: bool,
):
    class ActivationObserved(Exception):
        pass

    async def noop(*_args, **_kwargs):
        return None

    def make_stack(enabled: bool) -> ConfigLayerStack:
        return ConfigLayerStack(
            (
                ConfigLayer(
                    ConfigLayerSource("user", file="/in-memory/audit-settings.json"),
                    {"skills": {"config": [{"name": "setup-codex", "enabled": enabled}]}},
                ),
            )
        )

    skill_root = ROOT / "backend/skills/curated/onboard-new-user"
    initial_stack, refreshed_stack = make_stack(initially_enabled), make_stack(refreshed_enabled)
    with patch.object(SkillLoader, "_search_dirs", lambda _self: [("user", skill_root)]):
        loader = SkillLoader(ROOT)
        loader._config_stack = initial_stack
        host = SkillManager(loader)
        host.discover()
        context = ContextBuilder(workspace_root=ROOT, skill_manager=host, skill_config_stack=initial_stack)
        old_manager = context.skill_manager
        assert (old_manager.get_meta("setup-codex") is not None) is initially_enabled

        run_context = RunContext()
        run_context.skill_manager = old_manager
        run_context.invalidate_plugin_capabilities(refreshed_stack)

        tool_context = ToolExecutionContext(
            permission=PermissionContext(),
            run_context=run_context,
            workspace_root=ROOT,
            conversation_id="audit-skill-refresh",
            turn_id="audit-turn",
            model_execution=SimpleNamespace(config=SimpleNamespace(feature_flags=FeatureFlags())),
        )
        state = AgentState(user_message="$setup-codex")
        registry = ToolRegistry()
        llm = SimpleNamespace(
            _settings=SimpleNamespace(supports_search_tool=False),
            supports_hosted_web_search=lambda: False,
            hosted_web_search_supports_cached=lambda: False,
            supports_session_prewarm=False,
        )
        boundary = SimpleNamespace(
            has_new_input=True,
            content="$setup-codex",
            consumed_steer=SimpleNamespace(input_origin="user", preceding_response_items=()),
            attachments=None,
        )
        kernel = SimpleNamespace(
            refresh_live_permission_context=lambda: None,
            take_boundary_input=lambda **_kw: asyncio.sleep(0, result=boundary),
            run_record=SimpleNamespace(agent_path="/root"),
        )
        runtime = TurnIterationRuntime(
            context=context,
            state=state,
            llm=llm,
            tool_registry=registry,
            permission_checker=SimpleNamespace(),
            tool_context=tool_context,
            turn_kernel=kernel,
            metadata={"turn_id": "audit-turn"},
            workspace_root=ROOT,
            mcp_catalog=lambda _registry: asyncio.sleep(0, result=(0, {})),
            active_toolset_policy_factory=lambda **_kw: ToolsetPolicy(),
            populate_prompt_context=lambda **_kw: None,
            run_record=kernel.run_record,
            skill_manager=old_manager,
        )
        observed = {}

        async def observe(manager, *args, **kwargs):
            async for event in activate_turn_skills(manager, *args, **kwargs):
                yield event
            observed["manager_is_refreshed"] = manager is context.skill_manager
            observed["injected"] = [x["name"] for x in state.prompt_context.get("skill_injections", [])]
            raise ActivationObserved()

        with (
            patch.object(runtime, "sync_active_session_model", lambda _s: llm),
            patch.object(context, "prepare_history_notes_thread_context", noop),
            patch("backend.agent.shell_version.shell_version_for_environment", noop),
            patch("backend.tools.plugin_install.bind_plugin_install_tools", noop),
            patch(
                "backend.agent.turn_iteration_runtime.derive_turn_tool_schema_state",
                lambda **_kw: SimpleNamespace(
                    tool_schemas=[],
                    tool_names=[],
                    runtime_guidance="",
                    deferred_tools_prompt_block="",
                    model_catalog=None,
                ),
            ),
            patch("backend.agent.turn_iteration_runtime.effective_toolset_policy", lambda **_kw: ToolsetPolicy()),
            patch("backend.tools.environment_policy.policy_for_environment_snapshot", lambda p, *_a, **_kw: p),
            patch("backend.agent.turn_iteration_runtime.activate_turn_skills", observe),
        ):
            with pytest.raises(ActivationObserved):
                await runtime.prepare(
                    previous_tool_schema_state=None,
                    initial_turn_pending=False,
                    pending_turn_context=[],
                )

        assert observed["manager_is_refreshed"] is True
        assert runtime.skill_manager is context.skill_manager
        assert bool(observed["injected"]) is refreshed_enabled


# ---------------------------------------------------------------------------
# 8. AUDIT261204-W5AG2-03
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_w5ag2_03_unparseable_memory_citation_bodies_are_hidden_from_public_text():
    async def run_projection(raw: str):
        stream, text = StreamAttemptState(), StreamTextState(iteration_id="audit-citation")
        sanitizer = ThinkingStreamSanitizer()
        common = dict(
            stream_state=stream,
            stream_text=text,
            visible_text_sanitizer=sanitizer,
            live_text_streaming=True,
            awaiting_trailing_done=False,
            process_event_factory=model_process_text_event,
        )
        projected = []
        for chunk in (raw[:15], raw[15:]):
            ev = StreamEvent(type=StreamEventType.TEXT_CHUNK, content=chunk, phase="final_answer", item_id="cit-msg")
            projected.extend(
                [
                    e
                    async for e in project_provider_text_chunk(ev, provider_raw_final_text=stream.raw_final_text, **common)
                    if isinstance(e, AgentEvent)
                ]
            )
        projected.extend([e async for e in finish_provider_text_item(**common)])
        final = text.final_candidate_text
        commit = build_answer_commit_projection(
            stream_text=text,
            final_text=final,
            finish_reason="completed",
            provider_raw={},
            degraded_reason="",
        )
        projected.extend(commit.text_events)
        completed_texts = [e.data["item"].get("text") for e in projected if e.type == "item.completed"]
        return final, sanitizer.citations, completed_texts

    valid_body = "<rollout_ids>\nr1\n</rollout_ids>"
    for raw in (
        "Answer<oai-mem-citation>source",
        "Answer<oai-mem-citation><citation_entries>broken</citation_entries></oai-mem-citation>",
        "Answer<oai-mem-citation>plain</minicode-memory-citation>trailing",
    ):
        final, cits, completed = await run_projection(raw)
        assert final == "Answer"
        assert completed == ["Answer"]
        assert cits == []

    # Cross-tag close delimiter must never close an <oai-mem-citation> early;
    # trailing prose after the wrong closer stays hidden through EOF auto-close.
    final, cits, completed = await run_projection(
        "Answer<oai-mem-citation><rollout_ids>x</rollout_ids></minicode-memory-citation>After"
    )
    assert final == "Answer"
    assert completed == ["Answer"]
    assert len(cits) == 1 and "<rollout_ids>x</rollout_ids>" in cits[0]

    for raw in (
        f"Answer<oai-mem-citation>{valid_body}</oai-mem-citation>",
        f"Answer<oai-mem-citation>{valid_body}",
    ):
        final, cits, completed = await run_projection(raw)
        assert final == "Answer"
        assert completed == ["Answer"]
        assert cits == [valid_body]

    # Incomplete open tag prefix remains literal text.
    final, cits, completed = await run_projection("Answer<oai-mem-")
    assert final == "Answer<oai-mem-"
    assert completed == ["Answer<oai-mem-"]
    assert cits == []


# ---------------------------------------------------------------------------
# 9. AUDIT261205-CORE-014
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_core014_code_mode_store_writes_commit_only_on_non_cancelled_completion():
    class InProcessTransport:
        def __init__(self):
            self.vm = CodeVM()

        async def step(self, *args, **kwargs):
            return await self.vm.step(*args, **kwargs)

        async def wait_failure(self):
            await asyncio.Future()

        async def aclose(self):
            self.vm.close()

    store = CodeExecutionStore()
    store.create_vm = InProcessTransport
    run_context = RunContext()
    run_context.code_store = store
    tool_context = ToolExecutionContext(
        permission=PermissionContext(),
        run_context=run_context,
        workspace_root=ROOT,
        tool_registry=ToolRegistry(),
        metadata={ACTIVE_TOOLSET_POLICY_METADATA_KEY: ToolsetPolicy()},
    )
    runtime = CodeExecutionRuntime(
        context=ContextBuilder(),
        state=AgentState(user_message="audit"),
        tool_context=tool_context,
        permission_checker=SimpleNamespace(),
        skill_manager=None,
        turn_kernel=SimpleNamespace(),
    )

    async def execute(call_id: str, code: str):
        res = await runtime.execute(code, replace(tool_context, tool_call_id=call_id), yield_time_ms=3000)
        return json.loads(res.content)

    try:
        # 1) Normal completion publishes baseline and same-cell load sees its own write immediately.
        seed = await execute("seed", "store('shared', 'baseline'); text(load('shared'));")
        assert seed["status"] == "completed" and seed["output"] == ["baseline"]
        assert store.values == {"shared": "baseline"}

        # 2) Running writer sees its own tentative write locally, but does NOT publish to session store before completion.
        writer = await execute(
            "writer",
            "store('shared', 'tentative'); text(load('shared')); await yield_control(); await new Promise(resolve => setTimeout(resolve, 60000));",
        )
        assert writer["status"] == "running" and writer["output"] == ["tentative"]
        assert store.values == {"shared": "baseline"}

        # Concurrent reader cell B sees only committed baseline.
        during_reader = await execute("reader-b", "text(load('shared'));")
        assert during_reader["status"] == "completed" and during_reader["output"] == ["baseline"]

        # 3) Terminating writer discards tentative store write; baseline stays intact for cell C.
        terminated = json.loads((await runtime.wait(writer["cell_id"], yield_time_ms=0, terminate=True)).content)
        assert terminated["status"] == "cancelled"
        assert store.values == {"shared": "baseline"}
        after_reader = await execute("reader-c", "text(load('shared'));")
        assert after_reader["status"] == "completed" and after_reader["output"] == ["baseline"]

        # 4) Non-cancelled ordinary script error still commits writes made before throwing (Codex cell_actor/mod.rs).
        err_writer = await execute("err-writer", "store('from_error', 'kept'); throw new Error('boom');")
        assert err_writer["status"] == "failed"
        assert store.values["from_error"] == "kept"

        # 5) Store >8 MiB fails atomically without partially committing earlier keys from the same cell.
        oversized = await execute(
            "oversized",
            "store('partial_should_not_commit', 'nope'); store('huge', 'x'.repeat(9 * 1024 * 1024));",
        )
        assert oversized["status"] == "failed"
        assert "partial_should_not_commit" not in store.values
        assert "huge" not in store.values
        assert store.values["shared"] == "baseline"
    finally:
        await store.aclose()
