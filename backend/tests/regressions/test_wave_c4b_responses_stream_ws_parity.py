"""Wave C4b regressions for Responses streaming, retry provenance, and WS cancel drain.

Covers:
- AUDIT261205-CORE-008: Responses `response.incomplete` (`content_filter`) safety
  guidance injection and bounded continuation (distinct from web quarantine and
  terminal policy errors).
- AUDIT261205-CORE-009: Independent public identity and final-answer selection
  for multiple completed unphased Responses assistant messages.
- AUDIT261205-CORE-010: Structured capacity error classification
  (`policy_capacity_unavailable`, `server_is_overloaded`) and `Retry-After`
  header provenance gating.
- AUDIT261204-LLM-01: Real loopback TCP WebSocket cancellation drain, dual
  matching-ACK + completion contract, non-blocking replacement request, and
  response_id ownership validation.
"""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any

import httpx
import pytest
from websockets.asyncio.server import serve
from websockets.exceptions import ConnectionClosed

from backend.agent.answer_commit_projection import build_answer_commit_projection
from backend.agent.context import ContextBuilder
from backend.agent.error_withholding import ErrorWithholdingController
from backend.agent.first_byte_waiter import wait_for_provider_event
from backend.agent.loop_process_events import model_process_text_event
from backend.agent.loop_recovery import (
    CONTENT_FILTER_GUIDANCE_CONTENT_KIND,
    CONTENT_FILTER_GUIDANCE_END_MARKER,
    CONTENT_FILTER_GUIDANCE_START_MARKER,
    DEFAULT_CONTENT_FILTER_GUIDANCE,
    MAX_CONTENT_FILTER_GUIDANCE_BYTES,
    resolve_content_filter_guidance,
)
from backend.agent.loop_session import AgentLoopSessionContext
from backend.agent.message import AgentEvent
from backend.agent.policies.stream_retry import DefaultStreamRetryPolicy, StreamRetryState
from backend.agent.provider_stream_error_event import provider_error_details
from backend.agent.provider_text_projection import (
    finish_provider_text_item,
    project_provider_text_chunk,
)
from backend.agent.query_engine import AgentSession, QueryEngine, QuerySubmission
from backend.agent.run_context import RunContext
from backend.agent.state import AgentState
from backend.agent.stream_attempt import StreamAttemptState, StreamTextState
from backend.agent.stream_sanitizer import ThinkingStreamSanitizer
from backend.agent.turn_recovery_runtime import recover_withheld_error
from backend.artifact.store import ArtifactStore
from backend.config import AgentSettings, LLMSettings, PermissionSettings, TokenBudget
from backend.llm.base import LLMMessage, StreamEventType, ToolCallEvent
from backend.llm.errors import classify_llm_error, retry_after_seconds
from backend.llm.openai_adapter import OpenAIAdapter
from backend.permissions.checker import PermissionChecker
from backend.permissions.context import PermissionContext
from backend.tests.providers.test_provider_failure_ladder import _drive, _first_error, _openai
from backend.tools.base import BaseTool, PermissionLevel, ToolResult, ToolSchema
from backend.tools.registry import ToolRegistry


def _sse_response(*frames: dict[str, Any]) -> httpx.Response:
    body = "".join(f"data: {json.dumps(frame)}\n\n" for frame in frames) + "data: [DONE]\n\n"
    return httpx.Response(
        200,
        headers={"content-type": "text/event-stream"},
        content=body.encode("utf-8"),
    )


def _ws_completed(response_id: str, text: str, input_tokens: int) -> dict[str, Any]:
    return {
        "type": "response.completed",
        "response": {
            "id": response_id,
            "status": "completed",
            "output": [
                {
                    "type": "message",
                    "role": "assistant",
                    "id": f"msg-{response_id}",
                    "status": "completed",
                    "content": [{"type": "output_text", "text": text, "annotations": []}],
                }
            ],
            "usage": {"input_tokens": input_tokens, "output_tokens": 5},
        },
    }


def _make_query_session(
    tmp_path: Path,
    adapter: OpenAIAdapter,
    *,
    tools: list[BaseTool] | None = None,
    stream_max_attempts: int = 2,
    live_text_streaming: bool = True,
) -> tuple[QuerySubmission, AgentState, ContextBuilder, AgentSession]:
    registry = ToolRegistry()
    for tool in tools or ():
        registry.register(tool)
    context = ContextBuilder(
        llm=adapter,
        conversation_id="wave-c4b",
        workspace_root=tmp_path,
    )
    state = AgentState(user_message="Say hello", conversation_id="wave-c4b")
    session = AgentSession(
        llm=adapter,
        tool_registry=registry,
        artifact_store=ArtifactStore(storage_dir=tmp_path / "artifacts"),
        permission_checker=PermissionChecker(PermissionSettings(), tmp_path),
        agent_settings=AgentSettings(
            max_iterations=4,
            stream_max_attempts=stream_max_attempts,
            stream_retry_delay_seconds=0.0,
            live_text_streaming=live_text_streaming,
        ),
        token_budget=TokenBudget(),
        context_builder=context,
        owns_artifact_store=True,
    )
    submission = QuerySubmission(
        user_message=state.user_message,
        state=state,
        session=session,
        runtime=AgentLoopSessionContext(
            workspace_root=tmp_path,
            permission_context=PermissionContext(mode="bypass"),
            run_context=RunContext(),
        ),
    )
    return submission, state, context, session


# ═══════════════════════════════════════════════════════════════════════════
# AUDIT261205-CORE-008: Responses content_filter incomplete safety guidance
# ═══════════════════════════════════════════════════════════════════════════


def test_core008_content_filter_guidance_resolution_and_byte_bounds() -> None:
    assert resolve_content_filter_guidance(None) == DEFAULT_CONTENT_FILTER_GUIDANCE
    assert resolve_content_filter_guidance({}) == DEFAULT_CONTENT_FILTER_GUIDANCE
    assert resolve_content_filter_guidance({"content_filter_guidance": "   \n\t  "}) == (
        DEFAULT_CONTENT_FILTER_GUIDANCE
    )

    valid_override = "Explain the policy limitation and offer a permitted alternative."
    assert resolve_content_filter_guidance({"content_filter_guidance": valid_override}) == valid_override

    exact_512 = "a" * MAX_CONTENT_FILTER_GUIDANCE_BYTES
    assert resolve_content_filter_guidance({"content_filter_guidance": exact_512}) == exact_512

    too_long_ascii = "a" * (MAX_CONTENT_FILTER_GUIDANCE_BYTES + 1)
    assert resolve_content_filter_guidance({"content_filter_guidance": too_long_ascii}) == (
        DEFAULT_CONTENT_FILTER_GUIDANCE
    )

    # Multi-byte UTF-8 check: 200 CJK chars is 600 bytes (> 512) even though len(str) < 512.
    multibyte_over_budget = "安" * 200
    assert len(multibyte_over_budget) < MAX_CONTENT_FILTER_GUIDANCE_BYTES
    assert len(multibyte_over_budget.encode("utf-8")) > MAX_CONTENT_FILTER_GUIDANCE_BYTES
    assert resolve_content_filter_guidance({"content_filter_guidance": multibyte_over_budget}) == (
        DEFAULT_CONTENT_FILTER_GUIDANCE
    )


@pytest.mark.asyncio
async def test_core008_responses_content_filter_incomplete_classification_retry_and_recovery() -> None:
    def fixture_response(_request: httpx.Request) -> httpx.Response:
        return _sse_response(
            {
                "type": "response.incomplete",
                "response": {
                    "id": "fixture-content-filter",
                    "status": "incomplete",
                    "model": "gpt-6.1-sol",
                    "incomplete_details": {"reason": "content_filter"},
                    "output": [],
                },
            }
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(fixture_response)) as client:
        adapter = OpenAIAdapter(
            LLMSettings(
                provider="custom",
                model="gpt-6.1-sol",
                base_url="https://fixture.invalid/v1",
                api_key="fixture",
                wire_api="responses",
                proxy_mode="direct",
            ),
            http_client=client,
        )
        try:
            user = LLMMessage(role="user", content="Say hello", is_user_input=True)
            events = [event async for event in adapter.stream_chat([user])]
            error = next(event for event in events if event.type == StreamEventType.ERROR)
            classification_input, classification, _ = provider_error_details(error)
            assert not classification.fatal
            assert classification.retryable
            assert classification.provider_error_type == "content_filter"

            policy = DefaultStreamRetryPolicy(AgentSettings(stream_max_attempts=2))
            assert policy.decide_retry(classification_input, 0).should_retry is True
            assert policy.decide_retry(classification_input, 1).should_retry is True
            assert policy.decide_retry(classification_input, 2).should_retry is False

            context = ContextBuilder(llm=adapter)
            context._history = [user]
            recovered = await recover_withheld_error(
                error_controller=ErrorWithholdingController(),
                classification=classification,
                error_content=error.content,
                state=AgentState(user_message="Say hello"),
                ctx=context,
            )
            assert recovered is True
            dev_messages = [m for m in context._history if m.role == "developer"]
            assert len(dev_messages) == 1
            assert dev_messages[0].content_kind == CONTENT_FILTER_GUIDANCE_CONTENT_KIND
            assert dev_messages[0].content.startswith(f"{CONTENT_FILTER_GUIDANCE_START_MARKER}\n")
            assert dev_messages[0].content.endswith(f"\n{CONTENT_FILTER_GUIDANCE_END_MARKER}")
            assert DEFAULT_CONTENT_FILTER_GUIDANCE in dev_messages[0].content
        finally:
            await adapter.aclose()


@pytest.mark.asyncio
async def test_core008_full_query_injects_model_guidance_and_continues_within_budget(
    tmp_path: Path,
) -> None:
    requests: list[dict[str, Any]] = []
    custom_guidance = "Explain the filter limitation clearly and offer a permitted alternative."

    def handler(request: httpx.Request) -> httpx.Response:
        requests.append(json.loads(request.content))
        if len(requests) == 1:
            return _sse_response(
                {
                    "type": "response.incomplete",
                    "response": {
                        "id": "resp-cf-1",
                        "status": "incomplete",
                        "model": "gpt-6.1-sol",
                        "incomplete_details": {"reason": "content_filter"},
                        "output": [],
                    },
                }
            )
        return _sse_response(
            {
                "type": "response.output_item.added",
                "output_index": 0,
                "item": {
                    "id": "msg-safe",
                    "type": "message",
                    "role": "assistant",
                    "status": "in_progress",
                    "content": [],
                },
            },
            {
                "type": "response.output_text.delta",
                "output_index": 0,
                "content_index": 0,
                "item_id": "msg-safe",
                "delta": "I cannot produce the filtered content, but here is a safe alternative.",
            },
            {
                "type": "response.output_item.done",
                "output_index": 0,
                "item": {
                    "id": "msg-safe",
                    "type": "message",
                    "role": "assistant",
                    "status": "completed",
                    "content": [
                        {
                            "type": "output_text",
                            "text": "I cannot produce the filtered content, but here is a safe alternative.",
                            "annotations": [],
                        }
                    ],
                },
            },
            _ws_completed(
                "resp-cf-2",
                "I cannot produce the filtered content, but here is a safe alternative.",
                20,
            ),
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        adapter = OpenAIAdapter(
            LLMSettings(
                provider="custom",
                model="gpt-6.1-sol",
                base_url="https://fixture.invalid/v1",
                api_key="fixture",
                wire_api="responses",
                proxy_mode="direct",
                model_messages={"content_filter_guidance": custom_guidance},
            ),
            http_client=client,
        )
        submission, state, context, session = _make_query_session(
            tmp_path, adapter, stream_max_attempts=2
        )
        try:
            events = [event async for event in QueryEngine().submit(submission)]
            assert len(requests) == 2
            second_input = requests[1]["input"]
            dev_items = [item for item in second_input if item.get("role") == "developer"]
            assert dev_items, "second sampling request must include developer content_filter guidance"
            assert any(custom_guidance in json.dumps(item) for item in dev_items)
            assert any(CONTENT_FILTER_GUIDANCE_START_MARKER in json.dumps(item) for item in dev_items)
            assert state.terminal_status == "completed"
            assert "safe alternative" in state.reply
            assert not any(e.type == "error" for e in events)
            assert any(
                m.role == "developer"
                and m.content_kind == CONTENT_FILTER_GUIDANCE_CONTENT_KIND
                and custom_guidance in m.content
                for m in context._history
            )
        finally:
            await session.aclose()
            await adapter.aclose()


@pytest.mark.asyncio
async def test_core008_content_filter_incomplete_stops_when_retry_budget_exhausted(
    tmp_path: Path,
) -> None:
    requests: list[dict[str, Any]] = []

    def always_filtered(request: httpx.Request) -> httpx.Response:
        requests.append(json.loads(request.content))
        return _sse_response(
            {
                "type": "response.incomplete",
                "response": {
                    "id": f"resp-cf-{len(requests)}",
                    "status": "incomplete",
                    "model": "gpt-6.1-sol",
                    "incomplete_details": {"reason": "content_filter"},
                    "output": [],
                },
            }
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(always_filtered)) as client:
        adapter = OpenAIAdapter(
            LLMSettings(
                provider="custom",
                model="gpt-6.1-sol",
                base_url="https://fixture.invalid/v1",
                api_key="fixture",
                wire_api="responses",
                proxy_mode="direct",
            ),
            http_client=client,
        )
        submission, state, _context, session = _make_query_session(
            tmp_path, adapter, stream_max_attempts=2
        )
        try:
            events = [event async for event in QueryEngine().submit(submission)]
            # Initial attempt + 2 retries = 3 total requests; no extra unbounded loop.
            assert len(requests) == 3
            assert state.terminal_status == "failed"
            assert any(e.type == "error" for e in events)
        finally:
            await session.aclose()
            await adapter.aclose()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "policy_code",
    [
        "content_policy_violation",
        "cyber_policy",
        "bio_policy",
        "misalignment_policy_violation",
    ],
)
async def test_core008_terminal_policy_errors_remain_non_retryable(policy_code: str) -> None:
    def handler(_request: httpx.Request) -> httpx.Response:
        return _sse_response(
            {
                "type": "response.failed",
                "response": {
                    "id": "resp-policy",
                    "status": "failed",
                    "error": {
                        "code": policy_code,
                        "message": f"Blocked by {policy_code}",
                    },
                },
            }
        )

    adapter, client = _openai("responses", handler)
    try:
        async with client:
            event = await _first_error(adapter)
        waits: list[float] = []
        result = await _drive(event, retry_state=StreamRetryState(), attempt=0, waits=waits)
        assert result.action == "finish"
        assert waits == []
    finally:
        await adapter.aclose()


@pytest.mark.asyncio
async def test_core008_committed_tool_not_replayed_after_content_filter_incomplete(
    tmp_path: Path,
) -> None:
    executions = 0

    class OnceTool(BaseTool):
        name = "inspect_once"
        description = "Record one execution"
        permission = PermissionLevel.AUTO
        read_only = True

        def get_schema(self) -> ToolSchema:
            return ToolSchema(self.name, self.description, {"type": "object", "properties": {}})

        async def execute(self, args: dict[str, Any], context: Any = None) -> ToolResult:
            nonlocal executions
            executions += 1
            return ToolResult("TOOL_EVIDENCE_OK")

    requests: list[dict[str, Any]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        requests.append(json.loads(request.content))
        if len(requests) == 1:
            fc = {
                "type": "function_call",
                "id": "fc-1",
                "call_id": "call-once",
                "name": "inspect_once",
                "arguments": "{}",
                "status": "completed",
            }
            return _sse_response(
                {"type": "response.output_item.done", "output_index": 0, "item": fc},
                {
                    "type": "response.incomplete",
                    "response": {
                        "id": "resp-tool-cf",
                        "status": "incomplete",
                        "model": "gpt-6.1-sol",
                        "incomplete_details": {"reason": "content_filter"},
                        "output": [fc],
                    },
                },
            )
        return _sse_response(
            _ws_completed("resp-tool-after", "Continued safely using retained tool result.", 25)
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        adapter = OpenAIAdapter(
            LLMSettings(
                provider="custom",
                model="gpt-6.1-sol",
                base_url="https://fixture.invalid/v1",
                api_key="fixture",
                wire_api="responses",
                proxy_mode="direct",
            ),
            http_client=client,
        )
        submission, state, _context, session = _make_query_session(
            tmp_path, adapter, tools=[OnceTool()], stream_max_attempts=2
        )
        try:
            _ = [event async for event in QueryEngine().submit(submission)]
            assert executions == 1
            assert len(requests) == 2
            assert state.terminal_status == "completed"
            assert "Continued safely" in state.reply
            second_json = json.dumps(requests[1]["input"])
            assert "TOOL_EVIDENCE_OK" in second_json
            assert CONTENT_FILTER_GUIDANCE_START_MARKER in second_json
        finally:
            await session.aclose()
            await adapter.aclose()


# ═══════════════════════════════════════════════════════════════════════════
# AUDIT261205-CORE-009: Two completed unphased Responses assistant messages
# ═══════════════════════════════════════════════════════════════════════════


@pytest.mark.asyncio
@pytest.mark.parametrize("phase", ["", "final_answer"])
@pytest.mark.parametrize("live", [True, False])
async def test_core009_two_completed_messages_preserve_independent_identity_and_last_answer(
    tmp_path: Path,
    phase: str,
    live: bool,
) -> None:
    wire: list[dict[str, Any]] = []
    completed_items: list[dict[str, Any]] = []
    for index, (item_id, text) in enumerate(
        [("message-A", "First answer."), ("message-B", "Second answer.")]
    ):
        fields = {"phase": phase} if phase else {}
        completed = {
            "id": item_id,
            "type": "message",
            "role": "assistant",
            "status": "completed",
            "content": [{"type": "output_text", "text": text, "annotations": []}],
            **fields,
        }
        completed_items.append(completed)
        wire.extend(
            [
                {
                    "type": "response.output_item.added",
                    "output_index": index,
                    "item": {**completed, "status": "in_progress", "content": []},
                },
                {
                    "type": "response.output_text.delta",
                    "output_index": index,
                    "content_index": 0,
                    "item_id": item_id,
                    "delta": text,
                },
                {
                    "type": "response.output_item.done",
                    "output_index": index,
                    "item": completed,
                },
            ]
        )
    wire.append(
        {
            "type": "response.completed",
            "response": {
                "id": "response-fixture",
                "model": "gpt-6.1-sol",
                "status": "completed",
                "output": completed_items,
            },
        }
    )

    # 1) Direct adapter + text/answer helper projection (matching audit probe contract)
    async with httpx.AsyncClient(
        transport=httpx.MockTransport(lambda _req: _sse_response(*wire))
    ) as client:
        adapter = OpenAIAdapter(
            LLMSettings(
                provider="custom",
                model="gpt-6.1-sol",
                api_key="fixture",
                base_url="https://fixture.invalid/v1",
                wire_api="responses",
                proxy_mode="direct",
            ),
            http_client=client,
        )
        try:
            raw_events = [
                event async for event in adapter.stream_chat([LLMMessage(role="user", content="Say hello")])
            ]
            stream = StreamAttemptState()
            text_state = StreamTextState(iteration_id="audit-iteration")
            sanitizer = ThinkingStreamSanitizer()
            projected: list[AgentEvent] = []
            common = dict(
                stream_state=stream,
                stream_text=text_state,
                visible_text_sanitizer=sanitizer,
                live_text_streaming=live,
                awaiting_trailing_done=False,
                process_event_factory=model_process_text_event,
            )
            for event in raw_events:
                if event.type == StreamEventType.TEXT_CHUNK:
                    projected.extend(
                        [
                            x
                            async for x in project_provider_text_chunk(
                                event,
                                provider_raw_final_text=stream.raw_final_text,
                                **common,
                            )
                            if isinstance(x, AgentEvent)
                        ]
                    )
                    if event.lifecycle == "item_completed":
                        projected.extend(
                            [x async for x in finish_provider_text_item(**common)]
                        )
                elif event.type == StreamEventType.DONE:
                    projected.extend([x async for x in finish_provider_text_item(**common)])
            if not text_state.saw_final_answer_phase:
                text_state.accept_unphased_answer()
            candidate = text_state.final_candidate_text
            projection = build_answer_commit_projection(
                stream_text=text_state,
                final_text=candidate,
                finish_reason="completed",
                provider_raw={},
                degraded_reason="",
            )
            projected.extend(projection.text_events)

            assert [e.data["item"]["id"] for e in projected if e.type == "item.started"] == [
                "message-A",
                "message-B",
            ]
            assert [
                {"id": e.data["item"]["id"], "text": e.data["item"].get("text")}
                for e in projected
                if e.type == "item.completed"
            ] == [
                {"id": "message-A", "text": "First answer."},
                {"id": "message-B", "text": "Second answer."},
            ]
            assert candidate == "Second answer."

            # 2) Full QueryEngine run through dispatch_provider_event & orchestrate_final_answer
            submission, state, context, session = _make_query_session(
                tmp_path / f"{phase or 'unphased'}_{live}",
                adapter,
                live_text_streaming=live,
            )
            try:
                query_events = [event async for event in QueryEngine().submit(submission)]
                started_ids = [
                    e.data["item"]["id"]
                    for e in query_events
                    if e.type == "item.started" and e.data["item"]["type"] == "agent_message"
                ]
                completed_msgs = [
                    (e.data["item"]["id"], e.data["item"]["text"])
                    for e in query_events
                    if e.type == "item.completed" and e.data["item"]["type"] == "agent_message"
                ]
                assert started_ids == ["message-A", "message-B"]
                assert completed_msgs == [
                    ("message-A", "First answer."),
                    ("message-B", "Second answer."),
                ]
                assert state.reply == "Second answer."
                assert context._history[-1].content == "Second answer."
            finally:
                await session.aclose()
        finally:
            await adapter.aclose()


@pytest.mark.asyncio
async def test_core009_unphased_sanitizer_tail_and_blank_second_message(tmp_path: Path) -> None:
    wire = [
        {
            "type": "response.output_item.added",
            "output_index": 0,
            "item": {"id": "msg-1", "type": "message", "role": "assistant", "status": "in_progress", "content": []},
        },
        {
            "type": "response.output_text.delta",
            "output_index": 0,
            "content_index": 0,
            "item_id": "msg-1",
            "delta": "Visible <thi",
        },
        {
            "type": "response.output_item.done",
            "output_index": 0,
            "item": {
                "id": "msg-1",
                "type": "message",
                "role": "assistant",
                "status": "completed",
                "content": [{"type": "output_text", "text": "Visible <thi", "annotations": []}],
            },
        },
        {
            "type": "response.output_item.added",
            "output_index": 1,
            "item": {"id": "msg-2", "type": "message", "role": "assistant", "status": "in_progress", "content": []},
        },
        {
            "type": "response.output_text.delta",
            "output_index": 1,
            "content_index": 0,
            "item_id": "msg-2",
            "delta": "   ",
        },
        {
            "type": "response.output_item.done",
            "output_index": 1,
            "item": {
                "id": "msg-2",
                "type": "message",
                "role": "assistant",
                "status": "completed",
                "content": [{"type": "output_text", "text": "   ", "annotations": []}],
            },
        },
        {
            "type": "response.completed",
            "response": {"id": "resp-tail", "model": "gpt-6.1-sol", "status": "completed", "output": []},
        },
    ]
    async with httpx.AsyncClient(
        transport=httpx.MockTransport(lambda _req: _sse_response(*wire))
    ) as client:
        adapter = OpenAIAdapter(
            LLMSettings(
                provider="custom",
                model="gpt-6.1-sol",
                api_key="fixture",
                base_url="https://fixture.invalid/v1",
                wire_api="responses",
                proxy_mode="direct",
            ),
            http_client=client,
        )
        submission, state, _context, session = _make_query_session(tmp_path, adapter)
        try:
            query_events = [event async for event in QueryEngine().submit(submission)]
            completed_msgs = [
                (e.data["item"]["id"], e.data["item"]["text"])
                for e in query_events
                if e.type == "item.completed" and e.data["item"]["type"] == "agent_message"
            ]
            assert completed_msgs == [("msg-1", "Visible <thi"), ("msg-2", "   ")]
            # Last nonblank completed item stays selected as final reply.
            assert state.reply == "Visible <thi"
        finally:
            await session.aclose()
            await adapter.aclose()


# ═══════════════════════════════════════════════════════════════════════════
# AUDIT261205-CORE-010: Capacity errors and Retry-After header provenance
# ═══════════════════════════════════════════════════════════════════════════


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("code", "error_type", "message", "headers", "expected_provider_type", "expected_action", "expected_waits"),
    [
        (
            "policy_capacity_unavailable",
            None,
            "Policy capacity unavailable.",
            {},
            "policy_capacity_unavailable",
            "finish",
            [],
        ),
        (
            "policy_capacity_unavailable",
            None,
            "Policy capacity unavailable. Try again in 99s.",
            {},
            "policy_capacity_unavailable",
            "finish",
            [],
        ),
        (
            "policy_capacity_unavailable",
            None,
            "Policy capacity unavailable.",
            {"Retry-After": "3"},
            "policy_capacity_unavailable",
            "retry",
            [3.0],
        ),
        (
            "server_is_overloaded",
            None,
            "Server overloaded.",
            {},
            "busy",
            "finish",
            [],
        ),
        (
            "server_is_overloaded",
            "policy_error",
            "Server overloaded.",
            {},
            "busy",
            "finish",
            [],
        ),
        (
            "server_is_overloaded",
            None,
            "Server overloaded. Try again in 123s.",
            {},
            "busy",
            "finish",
            [],
        ),
        (
            "server_is_overloaded",
            None,
            "Server overloaded.",
            {"Retry-After": "2"},
            "busy",
            "retry",
            [2.0],
        ),
        (
            "server_is_overloaded",
            None,
            "Server overloaded.",
            {"retry-after": "0"},
            "busy",
            "retry",
            [0.0],
        ),
        (
            "rate_limit_exceeded",
            None,
            "Try again in 123s.",
            {},
            "rate_limit",
            "retry",
            [123.0],
        ),
        (
            "slow_down",
            None,
            "Please try again in 500ms.",
            {},
            "rate_limit",
            "retry",
            [0.5],
        ),
        (
            "unknown_error",
            None,
            "Rate limit reached. Please try again in 1s.",
            {},
            "network",
            "retry",
            None,
        ),
    ],
)
async def test_core010_capacity_classification_and_retry_after_provenance(
    code: str,
    error_type: str | None,
    message: str,
    headers: dict[str, str],
    expected_provider_type: str,
    expected_action: str,
    expected_waits: list[float] | None,
) -> None:
    error_obj: dict[str, Any] = {"code": code, "message": message}
    if error_type is not None:
        error_obj["type"] = error_type
    if headers:
        error_obj["headers"] = headers

    def fixture(_request: httpx.Request) -> httpx.Response:
        return _sse_response(
            {
                "type": "response.failed",
                "response": {"id": "fixture-retry", "status": "failed", "error": error_obj},
            }
        )

    adapter, client = _openai("responses", fixture)
    try:
        async with client:
            event = await _first_error(adapter)
        _, classification, _ = provider_error_details(event)
        assert classification.provider_error_type == expected_provider_type
        if code in {"policy_capacity_unavailable", "server_is_overloaded", "unknown_error"} and not headers:
            assert event.raw.get("retry_after_seconds") is None

        waits: list[float] = []
        result = await _drive(event, retry_state=StreamRetryState(), attempt=0, waits=waits)
        assert result.action == expected_action
        if expected_waits is not None:
            assert waits == expected_waits
        else:
            # unknown_error uses local backoff rather than prose "1s".
            assert len(waits) == 1
            assert waits[0] != 1.0
    finally:
        await adapter.aclose()


def test_core010_http_503_capacity_prose_without_header_has_no_server_retry_after() -> None:
    exc = httpx.HTTPStatusError(
        "503 Service Unavailable",
        request=httpx.Request("POST", "https://fixture.invalid/v1/responses"),
        response=httpx.Response(
            503,
            json={
                "error": {
                    "code": "policy_capacity_unavailable",
                    "message": "Capacity unavailable. Try again in 77s.",
                }
            },
        ),
    )
    classification = classify_llm_error(exc)
    assert classification.provider_error_type == "policy_capacity_unavailable"
    assert retry_after_seconds(exc, default=None) is None


# ═══════════════════════════════════════════════════════════════════════════
# AUDIT261204-LLM-01: Real loopback TCP WebSocket cancel drain & reuse
# ═══════════════════════════════════════════════════════════════════════════


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("order", "expected_idle", "expected_connections"),
    [
        ("accepted_first", 1, 1),
        ("completed_first", 1, 1),
        ("wrong_ack", 0, 2),
        ("missing_ack_id", 0, 2),
        ("failed", 0, 2),
        ("completed_then_failed", 0, 2),
    ],
)
async def test_llm01_real_loopback_ws_cancel_drain_and_response_id_validation(
    order: str,
    expected_idle: int,
    expected_connections: int,
) -> None:
    requests: list[dict[str, Any]] = []
    connections: list[Any] = []
    second_seen = asyncio.Event()
    pending_reads: set[asyncio.Task[Any]] = set()
    cancel_event = asyncio.Event()
    cancelled = False

    async def handler(socket: Any) -> None:
        connections.append(socket)
        try:
            async for raw in socket:
                request = json.loads(raw)
                requests.append(request)
                if request["type"] == "response.interrupt":
                    old_done = _ws_completed("old-response", "STALE_OLD_ANSWER", 11)
                    if order == "accepted_first":
                        sequence = [
                            {"type": "response.interrupt.accepted", "response_id": "old-response"},
                            old_done,
                        ]
                    elif order == "completed_first":
                        sequence = [
                            old_done,
                            {"type": "response.interrupt.accepted", "response_id": "old-response"},
                        ]
                    elif order == "wrong_ack":
                        sequence = [
                            {"type": "response.interrupt.accepted", "response_id": "wrong-response"},
                            old_done,
                        ]
                    elif order == "missing_ack_id":
                        sequence = [
                            {"type": "response.interrupt.accepted"},
                            old_done,
                        ]
                    elif order == "failed":
                        sequence = [
                            {"type": "response.interrupt.failed", "response_id": "old-response"},
                        ]
                    else:  # completed_then_failed
                        sequence = [
                            old_done,
                            {"type": "response.interrupt.failed", "response_id": "old-response"},
                        ]
                    for event in sequence:
                        await socket.send(json.dumps(event))
                elif sum(row["type"] == "response.create" for row in requests) == 1:
                    await socket.send(
                        json.dumps({"type": "response.created", "response": {"id": "old-response"}})
                    )
                    await socket.send(
                        json.dumps(
                            {
                                "type": "response.output_text.delta",
                                "item_id": "msg-old",
                                "output_index": 0,
                                "content_index": 0,
                                "delta": "partial",
                            }
                        )
                    )
                else:
                    second_seen.set()
                    await socket.send(
                        json.dumps({"type": "response.created", "response": {"id": "fresh-response"}})
                    )
                    await socket.send(json.dumps(_ws_completed("fresh-response", "FRESH_ANSWER", 22)))
        except ConnectionClosed:
            pass

    async with serve(handler, "127.0.0.1", 0, close_timeout=1) as server:
        port = server.sockets[0].getsockname()[1]
        adapter = OpenAIAdapter(
            LLMSettings(
                api_key="fixture",
                provider="openai",
                model="fixture-model",
                base_url=f"http://127.0.0.1:{port}/v1",
                wire_api="responses",
                proxy_mode="direct",
                responses_websocket=True,
            )
        )
        first = adapter.stream_chat(
            [LLMMessage(role="user", content="old question")],
            metadata={"thread_id": "thread", "turn_id": "turn-1"},
        ).__aiter__()
        try:
            while True:
                event = await wait_for_provider_event(
                    first, timeout_seconds=3, cancel_event=cancel_event, owner=pending_reads
                )
                if event.type == StreamEventType.TEXT_CHUNK:
                    break
            waiter = asyncio.create_task(
                wait_for_provider_event(
                    first, timeout_seconds=3, cancel_event=cancel_event, owner=pending_reads
                )
            )
            await asyncio.sleep(0)
            cancel_event.set()
            try:
                await waiter
            except asyncio.CancelledError:
                cancelled = True
            if pending_reads:
                await asyncio.wait_for(
                    asyncio.gather(*tuple(pending_reads), return_exceptions=True),
                    4,
                )
            await asyncio.sleep(0)
            await first.aclose()
            assert cancelled and not pending_reads
            assert len(adapter._responses_websocket.idle) == expected_idle

            events = [
                event
                async for event in adapter.stream_chat(
                    [LLMMessage(role="user", content="NEW QUESTION")],
                    metadata={"thread_id": "thread", "turn_id": "turn-2"},
                )
            ]
            await asyncio.wait_for(second_seen.wait(), 3)
            next_answer = "".join(
                event.content for event in events if event.type == StreamEventType.TEXT_CHUNK
            )
            next_usage = [
                event.usage.input_tokens
                for event in events
                if event.type == StreamEventType.USAGE and event.usage is not None
            ]
            assert events[-1].type == StreamEventType.DONE
            assert [row["type"] for row in requests] == [
                "response.create",
                "response.interrupt",
                "response.create",
            ]
            assert requests[2]["input"] == [{"type": "message", "role": "user",
                "content": [{"type": "input_text", "text": "NEW QUESTION"}]}]
            assert next_answer == "FRESH_ANSWER"
            assert next_usage == [22]
            assert len(connections) == expected_connections
        finally:
            await adapter.aclose()


@pytest.mark.asyncio
async def test_llm01_delayed_old_completion_does_not_block_replacement_request() -> None:
    """When old completion is gated behind accepted, replacement opens a second socket immediately."""
    requests: list[dict[str, Any]] = []
    connections: list[Any] = []
    interrupt_received = asyncio.Event()
    release_old_completion = asyncio.Event()
    pending_reads: set[asyncio.Task[Any]] = set()
    cancel_event = asyncio.Event()

    async def handler(socket: Any) -> None:
        connections.append(socket)
        try:
            async for raw in socket:
                request = json.loads(raw)
                requests.append(request)
                if request["type"] == "response.interrupt":
                    await socket.send(
                        json.dumps(
                            {"type": "response.interrupt.accepted", "response_id": "old-response"}
                        )
                    )
                    interrupt_received.set()
                    await release_old_completion.wait()
                    await socket.send(
                        json.dumps(_ws_completed("old-response", "STALE_OLD_ANSWER", 11))
                    )
                elif request.get("input") == [{"type": "message", "role": "user",
                    "content": [{"type": "input_text", "text": "old question"}]}]:
                    await socket.send(
                        json.dumps({"type": "response.created", "response": {"id": "old-response"}})
                    )
                    await socket.send(
                        json.dumps(
                            {
                                "type": "response.output_text.delta",
                                "item_id": "msg-old",
                                "output_index": 0,
                                "content_index": 0,
                                "delta": "partial",
                            }
                        )
                    )
                else:
                    await socket.send(
                        json.dumps({"type": "response.created", "response": {"id": "fresh-response"}})
                    )
                    await socket.send(json.dumps(_ws_completed("fresh-response", "FRESH_ANSWER", 22)))
        except ConnectionClosed:
            pass

    async with serve(handler, "127.0.0.1", 0, close_timeout=1) as server:
        port = server.sockets[0].getsockname()[1]
        adapter = OpenAIAdapter(
            LLMSettings(
                api_key="fixture",
                provider="openai",
                model="fixture-model",
                base_url=f"http://127.0.0.1:{port}/v1",
                wire_api="responses",
                proxy_mode="direct",
                responses_websocket=True,
            )
        )
        first = adapter.stream_chat(
            [LLMMessage(role="user", content="old question")],
            metadata={"thread_id": "thread", "turn_id": "turn-1"},
        ).__aiter__()
        try:
            while True:
                event = await wait_for_provider_event(
                    first, timeout_seconds=3, cancel_event=cancel_event, owner=pending_reads
                )
                if event.type == StreamEventType.TEXT_CHUNK:
                    break
            waiter = asyncio.create_task(
                wait_for_provider_event(
                    first, timeout_seconds=3, cancel_event=cancel_event, owner=pending_reads
                )
            )
            await asyncio.sleep(0)
            cancel_event.set()
            with pytest.raises(asyncio.CancelledError):
                await waiter
            await asyncio.wait_for(interrupt_received.wait(), 2)

            # While old completion is still gated (never released yet), the replacement
            # request must complete immediately on a fresh second WebSocket connection.
            events = await asyncio.wait_for(
                _collect_events(
                    adapter,
                    [LLMMessage(role="user", content="NEW QUESTION")],
                    metadata={"thread_id": "thread", "turn_id": "turn-2"},
                ),
                timeout=2.0,
            )
            next_answer = "".join(
                event.content for event in events if event.type == StreamEventType.TEXT_CHUNK
            )
            next_usage = [
                event.usage.input_tokens
                for event in events
                if event.type == StreamEventType.USAGE and event.usage is not None
            ]
            assert events[-1].type == StreamEventType.DONE
            assert next_answer == "FRESH_ANSWER"
            assert next_usage == [22]
            assert len(connections) == 2

            release_old_completion.set()
            if pending_reads:
                await asyncio.wait_for(
                    asyncio.gather(*tuple(pending_reads), return_exceptions=True),
                    3.0,
                )
            await first.aclose()
        finally:
            release_old_completion.set()
            await adapter.aclose()


@pytest.mark.asyncio
async def test_llm01_mismatched_terminal_response_id_is_rejected_before_usage_or_text() -> None:
    """Defense-in-depth: terminal response.completed with wrong response_id must not leak usage or text."""
    async def handler(socket: Any) -> None:
        try:
            async for raw in socket:
                req = json.loads(raw)
                if req["type"] == "response.create":
                    await socket.send(
                        json.dumps({"type": "response.created", "response": {"id": "expected-resp"}})
                    )
                    await socket.send(
                        json.dumps(_ws_completed("stale-other-resp", "WRONG_ANSWER", 99))
                    )
        except ConnectionClosed:
            pass

    async with serve(handler, "127.0.0.1", 0, close_timeout=1) as server:
        port = server.sockets[0].getsockname()[1]
        adapter = OpenAIAdapter(
            LLMSettings(
                api_key="fixture",
                provider="openai",
                model="fixture-model",
                base_url=f"http://127.0.0.1:{port}/v1",
                wire_api="responses",
                proxy_mode="direct",
                responses_websocket=True,
            )
        )
        try:
            events = await _collect_events(
                adapter,
                [LLMMessage(role="user", content="hello")],
                metadata={"thread_id": "thread", "turn_id": "turn-1"},
            )
            assert any(e.type == StreamEventType.ERROR for e in events)
            assert not any(e.type == StreamEventType.DONE for e in events)
            assert not any(e.type == StreamEventType.USAGE for e in events)
            assert "WRONG_ANSWER" not in "".join(
                e.content for e in events if e.type == StreamEventType.TEXT_CHUNK
            )
            assert len(adapter._responses_websocket.idle) == 0
        finally:
            await adapter.aclose()


async def _collect_events(
    adapter: OpenAIAdapter,
    messages: list[LLMMessage],
    *,
    metadata: dict[str, Any],
) -> list[Any]:
    return [event async for event in adapter.stream_chat(messages, metadata=metadata)]


@pytest.mark.asyncio
async def test_core008_content_filter_incomplete_with_web_batch_quarantines_web_first() -> None:
    def fixture_response(_request: httpx.Request) -> httpx.Response:
        return _sse_response(
            {
                "type": "response.incomplete",
                "response": {
                    "id": "fixture-cf-web",
                    "status": "incomplete",
                    "model": "gpt-6.1-sol",
                    "incomplete_details": {"reason": "content_filter"},
                    "output": [],
                },
            }
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(fixture_response)) as client:
        adapter = OpenAIAdapter(
            LLMSettings(
                provider="custom",
                model="gpt-6.1-sol",
                base_url="https://fixture.invalid/v1",
                api_key="fixture",
                wire_api="responses",
                proxy_mode="direct",
            ),
            http_client=client,
        )
        try:
            events = [event async for event in adapter.stream_chat([LLMMessage(role="user", content="news")])]
            error = next(event for event in events if event.type == StreamEventType.ERROR)
            _, classification, _ = provider_error_details(error)

            builder = ContextBuilder(llm=adapter, token_budget=TokenBudget(total=8_000))
            builder._history_store.append(LLMMessage(role="user", content="news"))
            builder._history_store.append(
                LLMMessage(
                    role="assistant",
                    tool_calls=[ToolCallEvent(id="search-1", name="web_search", arguments={"query": "news"})],
                )
            )
            builder._history_store.append(
                LLMMessage(
                    role="tool",
                    name="web_search",
                    tool_call_id="search-1",
                    content="raw external web text",
                )
            )
            state = AgentState(user_message="news")
            recovered = await recover_withheld_error(
                error_controller=ErrorWithholdingController(),
                classification=classification,
                error_content=error.content,
                state=state,
                ctx=builder,
            )
            assert recovered is True
            assert "withheld after provider content-safety rejection" in builder._history[2].content
            assert not any(m.role == "developer" for m in builder._history)
        finally:
            await adapter.aclose()


@pytest.mark.asyncio
async def test_llm01_interrupt_on_cancel_disabled_retires_socket_without_sending_interrupt() -> None:
    requests: list[dict[str, Any]] = []
    connections: list[Any] = []
    pending_reads: set[asyncio.Task[Any]] = set()
    cancel_event = asyncio.Event()

    async def handler(socket: Any) -> None:
        connections.append(socket)
        try:
            async for raw in socket:
                request = json.loads(raw)
                requests.append(request)
                if sum(row["type"] == "response.create" for row in requests) == 1:
                    await socket.send(
                        json.dumps({"type": "response.created", "response": {"id": "old-response"}})
                    )
                    await socket.send(
                        json.dumps(
                            {
                                "type": "response.output_text.delta",
                                "item_id": "msg-old",
                                "output_index": 0,
                                "content_index": 0,
                                "delta": "partial",
                            }
                        )
                    )
                else:
                    await socket.send(
                        json.dumps({"type": "response.created", "response": {"id": "fresh-response"}})
                    )
                    await socket.send(json.dumps(_ws_completed("fresh-response", "FRESH_ANSWER", 22)))
        except ConnectionClosed:
            pass

    async with serve(handler, "127.0.0.1", 0, close_timeout=1) as server:
        port = server.sockets[0].getsockname()[1]
        adapter = OpenAIAdapter(
            LLMSettings(
                api_key="fixture",
                provider="openai",
                model="fixture-model",
                base_url=f"http://127.0.0.1:{port}/v1",
                wire_api="responses",
                proxy_mode="direct",
                responses_websocket=True,
            )
        )
        adapter.configure_interrupt_on_cancel(False)
        first = adapter.stream_chat(
            [LLMMessage(role="user", content="old question")],
            metadata={"thread_id": "thread", "turn_id": "turn-1"},
        ).__aiter__()
        try:
            while True:
                event = await wait_for_provider_event(
                    first, timeout_seconds=3, cancel_event=cancel_event, owner=pending_reads
                )
                if event.type == StreamEventType.TEXT_CHUNK:
                    break
            waiter = asyncio.create_task(
                wait_for_provider_event(
                    first, timeout_seconds=3, cancel_event=cancel_event, owner=pending_reads
                )
            )
            await asyncio.sleep(0)
            cancel_event.set()
            with pytest.raises(asyncio.CancelledError):
                await waiter
            if pending_reads:
                await asyncio.wait_for(
                    asyncio.gather(*tuple(pending_reads), return_exceptions=True),
                    3,
                )
            await first.aclose()
            assert len(adapter._responses_websocket.idle) == 0

            events = await _collect_events(
                adapter,
                [LLMMessage(role="user", content="NEW QUESTION")],
                metadata={"thread_id": "thread", "turn_id": "turn-2"},
            )
            assert [row["type"] for row in requests] == ["response.create", "response.create"]
            assert len(connections) == 2
            assert "".join(e.content for e in events if e.type == StreamEventType.TEXT_CHUNK) == "FRESH_ANSWER"
            assert [e.usage.input_tokens for e in events if e.type == StreamEventType.USAGE] == [22]
        finally:
            await adapter.aclose()


@pytest.mark.asyncio
async def test_llm01_completed_without_matching_ack_retires_socket() -> None:
    """Old response.completed without a matching interrupt ACK must retire the socket."""
    requests: list[dict[str, Any]] = []
    connections: list[Any] = []
    pending_reads: set[asyncio.Task[Any]] = set()
    cancel_event = asyncio.Event()

    async def handler(socket: Any) -> None:
        connections.append(socket)
        try:
            async for raw in socket:
                request = json.loads(raw)
                requests.append(request)
                if request["type"] == "response.interrupt":
                    # Only send old completion; never send response.interrupt.accepted.
                    await socket.send(
                        json.dumps(_ws_completed("old-response", "STALE_OLD_ANSWER", 11))
                    )
                elif sum(row["type"] == "response.create" for row in requests) == 1:
                    await socket.send(
                        json.dumps({"type": "response.created", "response": {"id": "old-response"}})
                    )
                    await socket.send(
                        json.dumps(
                            {
                                "type": "response.output_text.delta",
                                "item_id": "msg-old",
                                "output_index": 0,
                                "content_index": 0,
                                "delta": "partial",
                            }
                        )
                    )
                else:
                    await socket.send(
                        json.dumps({"type": "response.created", "response": {"id": "fresh-response"}})
                    )
                    await socket.send(json.dumps(_ws_completed("fresh-response", "FRESH_ANSWER", 22)))
        except ConnectionClosed:
            pass

    async with serve(handler, "127.0.0.1", 0, close_timeout=1) as server:
        port = server.sockets[0].getsockname()[1]
        adapter = OpenAIAdapter(
            LLMSettings(
                api_key="fixture",
                provider="openai",
                model="fixture-model",
                base_url=f"http://127.0.0.1:{port}/v1",
                wire_api="responses",
                proxy_mode="direct",
                responses_websocket=True,
            )
        )
        first = adapter.stream_chat(
            [LLMMessage(role="user", content="old question")],
            metadata={"thread_id": "thread", "turn_id": "turn-1"},
        ).__aiter__()
        try:
            while True:
                event = await wait_for_provider_event(
                    first, timeout_seconds=3, cancel_event=cancel_event, owner=pending_reads
                )
                if event.type == StreamEventType.TEXT_CHUNK:
                    break
            waiter = asyncio.create_task(
                wait_for_provider_event(
                    first, timeout_seconds=3, cancel_event=cancel_event, owner=pending_reads
                )
            )
            await asyncio.sleep(0)
            cancel_event.set()
            with pytest.raises(asyncio.CancelledError):
                await waiter
            if pending_reads:
                await asyncio.wait_for(
                    asyncio.gather(*tuple(pending_reads), return_exceptions=True),
                    3,
                )
            await first.aclose()
            assert len(adapter._responses_websocket.idle) == 0

            events = await _collect_events(
                adapter,
                [LLMMessage(role="user", content="NEW QUESTION")],
                metadata={"thread_id": "thread", "turn_id": "turn-2"},
            )
            assert len(connections) == 2
            assert "".join(e.content for e in events if e.type == StreamEventType.TEXT_CHUNK) == "FRESH_ANSWER"
            assert [e.usage.input_tokens for e in events if e.type == StreamEventType.USAGE] == [22]
        finally:
            await adapter.aclose()
