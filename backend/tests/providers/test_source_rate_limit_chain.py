from __future__ import annotations

import asyncio
import json
import threading
from copy import deepcopy
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from types import SimpleNamespace
from pathlib import Path

import httpx
import pytest

from backend.agent.context import ContextBuilder, clone_context_builder
from backend.config import LLMSettings
from backend.llm.base import LLMMessage, LLMTurnContext, StreamEventType, UsageInfo
from backend.llm.openai_adapter import OpenAIAdapter
from backend.llm.rate_limits import (
    accumulate_token_usage_info, add_spending_token_usage_info,
    merge_rate_limit_fields, normalize_limit_id, parse_all_rate_limits,
    parse_rate_limit_event, rate_limit_snapshot_for_api, token_usage_info_for_api,
)
from backend.tests.tools.test_committed_tool_scheduling import WorkTool, run_case
from backend.tests.responses.test_responses_websocket import endpoint, terminal


def test_source_header_families_first_value_order_and_empty_default():
    headers = httpx.Headers([
        ("x-codex-primary-used-percent", "12.5"), ("x-codex-primary-used-percent", "99"),
        ("x-codex-primary-window-minutes", "60"),
        ("x-z-other-primary-used-percent", "25"), ("x-a-other-primary-used-percent", "0"),
        ("x-a-other-primary-reset-at", "0"), ("x-empty-primary-used-percent", "0"),
        ("x-hidden-secondary-used-percent", "85"),
    ])
    rows = parse_all_rate_limits(headers)
    assert [row["limit_id"] for row in rows] == ["codex", "a_other", "z_other"]
    assert rows[0]["primary"] == {"used_percent": 12.5, "window_minutes": 60, "resets_at": None}
    assert rows[1]["primary"]["resets_at"] == 0
    [empty] = parse_all_rate_limits({})
    assert empty["limit_id"] == "codex" and all(value is None for key, value in empty.items() if key != "limit_id")
    assert normalize_limit_id(" İ-CODEX-Ä ") == "İ_codex_Ä"


@pytest.mark.parametrize("raw", [" NaN", "inf", "1e999", "1.2.3", " 12", "12 ", "١٢", ""])
def test_source_rejects_invalid_header_percentages(raw):
    assert parse_all_rate_limits({"x-codex-primary-used-percent": raw})[0]["primary"] is None


@pytest.mark.parametrize("raw,expected", [("1", True), ("TRUE", True), ("FaLsE", False), ("0", False), (" true ", None)])
def test_source_header_credits_require_both_bools(raw, expected):
    snapshot = parse_all_rate_limits({"x-codex-credits-has-credits": raw,
        "x-codex-credits-unlimited": "0", "x-codex-credits-balance": " 12.50 "})[0]
    assert snapshot["credits"] == (None if expected is None else {"has_credits": expected, "unlimited": False, "balance": "12.50"})


def test_source_ws_event_types_normalization_and_sparse_account_merge():
    event = {"type": "codex.rate_limits", "metered_limit_name": " CODEX-OTHER ",
        "limit_name": "ignored", "plan_type": "future-plan", "credits": {"has_credits": True, "unlimited": False, "balance": " 12 "},
        "rate_limits": {"primary": {"used_percent": 12.5, "window_minutes": 60, "reset_at": 0}}}
    before = deepcopy(event)
    snapshot = parse_rate_limit_event(event)
    assert snapshot["limit_id"] == "codex_other" and snapshot["plan_type"] == "unknown"
    assert snapshot["credits"]["balance"] == " 12 "
    assert event == before
    prior = {**snapshot, "individual_limit": {"limit": "100", "used": "20", "remaining_percent": 80, "resets_at": 22},
        "spend_control_reached": False, "limit_name": "old-name", "normal_model_slug": "old-model", "rate_limit_reached_type": "rate_limit_reached"}
    merged = merge_rate_limit_fields(prior, parse_rate_limit_event({"type": "codex.rate_limits"}))
    assert merged["limit_id"] == "codex" and merged["primary"] is None
    for field in ("credits", "individual_limit", "spend_control_reached", "plan_type"):
        assert merged[field] == prior[field]
    assert all(merged[field] is None for field in ("limit_name", "normal_model_slug", "rate_limit_reached_type"))
    api = rate_limit_snapshot_for_api(merged)
    assert api["individualLimit"] == {"limit": "100", "used": "20", "remainingPercent": 80, "resetsAt": 22}


@pytest.mark.parametrize("patch", [
    {"rate_limits": []}, {"rate_limits": {"primary": {"used_percent": True}}},
    {"rate_limits": {"primary": {"used_percent": 2, "window_minutes": 1.0}}},
    {"rate_limits": {"primary": {"used_percent": 2, "reset_at": 2**63}}},
    {"credits": {"has_credits": True}}, {"credits": {"has_credits": 1, "unlimited": False}},
    {"plan_type": 1}, {"metered_limit_name": False},
])
def test_source_ignores_invalid_ws_rate_event(patch):
    assert parse_rate_limit_event({"type": "codex.rate_limits", **patch}) is None


@pytest.mark.parametrize("percentage,expected", [(12.5, 13), (-12.5, -13), (1e100, 2**31-1), (-1e100, -(2**31))])
def test_source_api_rounds_away_from_zero_and_saturates(percentage, expected):
    snapshot = parse_rate_limit_event({"type": "codex.rate_limits", "rate_limits": {"primary": {"used_percent": percentage}}})
    assert rate_limit_snapshot_for_api(snapshot)["primary"]["usedPercent"] == expected


class RateEndpoint:
    def __init__(self, *, root=None, responses=None, extra_headers=None):
        self.requests = []
        self.root = Path(root) if root is not None else None
        if self.root is not None:
            self.root.mkdir(parents=True)
        owner = self
        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_args): pass
            def do_POST(self):
                raw = self.rfile.read(int(self.headers["Content-Length"]))
                index = len(owner.requests)
                owner.requests.append(json.loads(raw))
                events = (responses[min(index, len(responses) - 1)] if responses is not None else
                    [{"type": "codex.rate_limits", "rate_limits": {"primary": {"used_percent": 99}}}, terminal("source-rate-response")])
                body = "".join("data: " + json.dumps(event) + "\n\n" for event in events).encode()
                if owner.root is not None:
                    (owner.root / f"request-{index}.json").write_bytes(raw)
                    (owner.root / f"request-{index}.headers").write_text(self.headers.as_string())
                    (owner.root / f"response-{index}.sse").write_bytes(body)
                self.send_response(200); self.send_header("Content-Type", "text/event-stream")
                self.send_header("x-codex-primary-used-percent", "12.5")
                self.send_header("x-codex-primary-window-minutes", "60")
                for key, value in (extra_headers or {}).items():
                    self.send_header(key, value)
                self.send_header("Content-Length", str(len(body)))
                if owner.root is not None:
                    (owner.root / f"response-{index}.headers").write_bytes(b"".join(self._headers_buffer))
                self.end_headers(); self.wfile.write(body)
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
    def __enter__(self): self.thread.start(); return self
    def __exit__(self, *_args): self.server.shutdown(); self.server.server_close(); self.thread.join()
    @property
    def url(self): return f"http://127.0.0.1:{self.server.server_port}/v1"


def test_real_http_header_event_reaches_query_settlement_once(tmp_path, monkeypatch):
    monkeypatch.setenv("MINICODE_STATE_ROOT", str(tmp_path / "state"))
    async def scenario(server):
        adapter = OpenAIAdapter(LLMSettings(api_key="fixture", provider="openai", model="fixture-model",
            base_url=server.url, wire_api="responses", proxy_mode="direct", responses_websocket=False))
        try:
            events = [event async for event in adapter.stream_chat([LLMMessage(role="user", content="actual request")])]
            assert events[0].type == StreamEventType.RATE_LIMITS
            rates = [event.rate_limits for event in events if event.type == StreamEventType.RATE_LIMITS]
            assert len(rates) == 1 and rates[0]["primary"]["used_percent"] == 12.5
            state, _, projected = await run_case(tmp_path, adapter, [])
            assert state.terminal_status == "completed"
            counts = [event for event in projected if event.type in {"context_usage", "token_count"}]
            assert len(counts) == 1
            assert counts[0].data["rate_limits"]["primary"]["used_percent"] == 12.5
            assert counts[0].type == "token_count"
            assert counts[0].data["info"]["last_token_usage"]["total_tokens"] == 15
            assert len(server.requests) == 2
        finally: await adapter.aclose()
    with RateEndpoint() as server: asyncio.run(scenario(server))


def test_real_ws_events_validate_and_continue_to_completion(tmp_path, monkeypatch):
    monkeypatch.setenv("MINICODE_STATE_ROOT", str(tmp_path / "state"))
    async def scenario():
        async def respond(socket, request, index):
            for event in [
                {"type": "codex.rate_limits", "credits": {"has_credits": True}},
                {"type": "codex.rate_limits", "plan_type": "pro", "credits": {"has_credits": True, "unlimited": False, "balance": "2.5"}, "rate_limits": {"primary": {"used_percent": 12.5}}},
                {"type": "codex.rate_limits", "metered_limit_name": "codex-other", "rate_limits": {"secondary": {"used_percent": 40}}},
                terminal(str(index)),
            ]: await socket.send(json.dumps(event))
        async with endpoint(respond, handle_warmup=True) as (adapter, requests, _connections):
            state, _, events = await run_case(tmp_path, adapter, [])
            assert state.terminal_status == "completed" and len(requests) == 1
            [count] = [event for event in events if event.type == "token_count"]
            snapshot = count.data["rate_limits"]
            assert snapshot["limit_id"] == "codex_other" and snapshot["primary"] is None
            assert snapshot["secondary"]["used_percent"] == 40
            assert snapshot["credits"]["balance"] == "2.5" and snapshot["plan_type"] == "pro"
    asyncio.run(scenario())


def test_rate_state_clone_and_immediate_compact_token_count_are_independent():
    builder = ContextBuilder(conversation_id="source-owner")
    builder.record_actual_usage(UsageInfo(input_tokens=10, output_tokens=5, cache_read_input_tokens=3))
    builder.record_rate_limits(parse_rate_limit_event({"type": "codex.rate_limits", "plan_type": "pro"}))
    copied = clone_context_builder(builder)
    copied.record_rate_limits(parse_rate_limit_event({"type": "codex.rate_limits", "credits": {"has_credits": False, "unlimited": False}}))
    assert builder._latest_rate_limits["credits"] is None
    events = []
    async def emit(kind, data): events.append((kind, deepcopy(data)))
    builder._tool_execution_context = SimpleNamespace(emit_event=emit)
    asyncio.run(builder.emit_rate_limits())
    [(kind, data)] = events
    assert kind == "token_count" and data["conversation_id"] == "source-owner"
    assert data["info"]["last_token_usage"]["cached_input_tokens"] == 3
    assert token_usage_info_for_api(data["info"])["total"]["totalTokens"] == 15
    builder._tool_execution_context = None
    restored = ContextBuilder(conversation_id="source-owner")
    restored.load_snapshot(builder.export_snapshot())
    restored.record_actual_usage(UsageInfo(input_tokens=20, output_tokens=1))
    assert restored._token_count_info["total_token_usage"]["total_tokens"] == 36
    assert restored._latest_rate_limits is None


def test_real_http_query_reaches_native_account_notification(tmp_path, monkeypatch):
    from backend.app_server.service import AppServerService
    from backend.conversations.repository import ConversationRepository
    from backend.tests.app_server.test_app_server_prompt_and_shell_lifecycle import _RpcHarness, _isolate_settings_env

    settings_file = _isolate_settings_env(monkeypatch, tmp_path)
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    with RateEndpoint() as receiver:
        settings_file.write_text(json.dumps({"agent": {"code_mode_only": False, "max_iterations": 2},
            "features": {"memories": False, "hooks": False}, "llm": {"provider": "custom", "custom": {
                "api_key": "fixture", "model": "fixture-model", "base_url": receiver.url,
                "wire_api": "responses", "responses_websocket": False, "proxy_mode": "direct"}}}))
        async def scenario():
            service = AppServerService(repository=ConversationRepository(tmp_path / "repo"), default_workspace=workspace)
            rpc = _RpcHarness(service)
            try:
                await rpc.init()
                started = await rpc.rpc(2, "thread/start", {"cwd": str(workspace), "approvalPolicy": "never", "sandbox": "danger-full-access"})
                owner = started["thread"]["id"]
                before = len(rpc.transport.all_messages)
                await rpc.rpc(3, "turn/start", {"threadId": owner, "input": [{"type": "text", "text": "actual native turn"}]})
                completed = await rpc.wait_for_notification("turn/completed", after_index=before)
                assert completed["params"]["turn"]["status"] == "completed"
                messages = rpc.transport.all_messages[before:]
                rates = [message["params"] for message in messages if message.get("method") == "account/rateLimits/updated"]
                usage = [message["params"] for message in messages if message.get("method") == "thread/tokenUsage/updated"]
                assert len(rates) == len(usage) == 1
                assert rates[0]["rateLimits"]["primary"] == {"usedPercent": 13, "windowDurationMins": 60, "resetsAt": None}
                assert usage[0]["threadId"] == owner and usage[0]["tokenUsage"]["last"]["totalTokens"] == 15
                assert len(receiver.requests) == 1
            finally:
                await rpc.close()
                await service.shutdown()
        asyncio.run(scenario())


def _response(response_id, *, usage=None, output=None, text="Actual source answer"):
    event = terminal(response_id, output=output, text=text)
    event["response"]["usage"] = usage
    return event


def _reported(input_tokens=20, output_tokens=7):
    return {"input_tokens": input_tokens, "output_tokens": output_tokens,
        "input_tokens_details": {"cached_tokens": 3, "cache_write_tokens": 2},
        "output_tokens_details": {"reasoning_tokens": 4}}


def _adapter(server, *, context_window=100_000):
    return OpenAIAdapter(LLMSettings(api_key="fixture", provider="openai", model="fixture-model",
        base_url=server.url, wire_api="responses", proxy_mode="direct", responses_websocket=False,
        context_window=context_window, context_window_source="declared-fixture", context_window_verified=bool(context_window)))


@pytest.mark.parametrize("value", ["false", "0", ""])
def test_real_http_reasoning_header_presence_overrides_model_default(tmp_path, monkeypatch, value):
    monkeypatch.setenv("MINICODE_STATE_ROOT", str(tmp_path / "state"))
    async def scenario(server):
        adapter = _adapter(server)
        try:
            state, builder, events = await run_case(tmp_path, adapter, [])
            assert state.terminal_status == "completed"
            [count] = [event for event in events if event.type == "token_count"]
            assert count.data["info"]["last_usage_includes_reasoning"] is True
            assert not builder.default_usage_includes_reasoning()
            assert count.data["info"]["model_context_window"] == 95_000
            assert count.data["info"]["last_token_usage"] == {
                "input_tokens": 20, "cached_input_tokens": 3, "cache_write_input_tokens": 2,
                "output_tokens": 7, "reasoning_output_tokens": 4, "total_tokens": 27}
            (tmp_path / "wire" / "snapshot.json").write_text(json.dumps(builder.export_snapshot()))
        finally:
            await adapter.aclose()
    with RateEndpoint(root=tmp_path / "wire", responses=[[_response("presence", usage=_reported())]],
            extra_headers={"x-reasoning-included": value}) as server:
        asyncio.run(scenario(server))


def test_real_websocket_handshake_reasoning_marker_is_replayed_on_reuse(tmp_path):
    async def scenario():
        def handshake(socket, request, response):
            response.headers["x-reasoning-included"] = "false"
            (tmp_path / "websocket-handshake.json").write_text(json.dumps(dict(response.headers)))
            return response
        async def respond(socket, request, index):
            await socket.send(json.dumps(_response(str(index), usage=_reported(), text="answer")))
        async with endpoint(respond, process_response=handshake) as (adapter, requests, connections):
            messages = [LLMMessage(role="user", content="first")]
            for index in range(2):
                emitted = [event async for event in adapter.stream_chat(messages, metadata={"thread_id": "same-owner", "turn_id": "same-turn"})]
                markers = [event for event in emitted if event.type == StreamEventType.SERVER_REASONING_INCLUDED]
                assert len(markers) == 1 and markers[0].includes_reasoning is True
                assert emitted[-1].type == StreamEventType.DONE
                messages += [LLMMessage(role="assistant", content="answer"), LLMMessage(role="user", content="next")]
            assert len(connections) == 1 and len(requests) == 2
            assert requests[1]["previous_response_id"] == "1"
            (tmp_path / "websocket-requests.json").write_text(json.dumps(requests))
    asyncio.run(scenario())


@pytest.mark.parametrize("has_previous", [False, True])
def test_real_completed_without_usage_emits_token_count_and_retains_cold_info(tmp_path, has_previous):
    async def scenario(server):
        adapter = _adapter(server)
        try:
            builder = ContextBuilder(llm=adapter, conversation_id="usage-none-owner")
            if has_previous:
                builder.record_actual_usage(UsageInfo(input_tokens=11, output_tokens=4,
                    cache_read_input_tokens=2, cache_creation_input_tokens=1, reasoning_output_tokens=3), includes_reasoning=True)
            prior = deepcopy(builder._token_count_info)
            snapshot = builder.export_snapshot()
            restored = ContextBuilder(llm=adapter, conversation_id="usage-none-owner")
            restored.load_snapshot(snapshot)
            received = []
            async def emit(kind, data): received.append((kind, deepcopy(data)))
            restored._tool_execution_context = SimpleNamespace(emit_event=emit)
            assert await restored._compaction_chat([LLMMessage(role="user", content="summarize")]) == "actual summary"
            counts = [data for kind, data in received if kind == "token_count"]
            assert len(counts) == 2  # header phase, then Completed even with usage=None
            assert all(count["info"] == prior for count in counts)
            assert restored._token_count_info == prior
            restored._tool_execution_context = None
            (tmp_path / "wire" / "snapshot.json").write_text(json.dumps(restored.export_snapshot()))
        finally:
            await adapter.aclose()
    item = {"type": "message", "id": "summary", "status": "completed", "role": "assistant",
        "content": [{"type": "output_text", "text": "actual summary", "annotations": []}]}
    with RateEndpoint(root=tmp_path / "wire", responses=[[{"type": "response.output_item.done", "item": item},
            _response("no-usage", output=[item])]]) as server:
        asyncio.run(scenario(server))


@pytest.mark.parametrize("terminal_type", ["response.incomplete", "response.failed"])
def test_real_compact_failed_usage_is_spending_only_and_next_success_counts_once(tmp_path, terminal_type):
    from backend.llm.cost_tracker import CostTracker
    async def scenario(server):
        adapter = _adapter(server)
        adapter._stream_max_retries = 0
        tracker = CostTracker.get_instance()
        tracker.remove_session("compact-spending")
        try:
            builder = ContextBuilder(llm=adapter, conversation_id="compact-spending")
            builder.bind_llm_turn_context(LLMTurnContext(cost_session_id="compact-spending"))
            builder.record_actual_usage(UsageInfo(input_tokens=10, output_tokens=5), includes_reasoning=True)
            prior = deepcopy(builder._token_count_info)
            emitted = []
            async def emit(kind, data): emitted.append((kind, deepcopy(data)))
            builder._tool_execution_context = SimpleNamespace(emit_event=emit, model_execution=None)
            with pytest.raises(RuntimeError):
                await builder._compaction_chat([LLMMessage(role="user", content="first compact")])
            after_failure = deepcopy(builder._token_count_info)
            assert after_failure["last_token_usage"] == prior["last_token_usage"]
            assert after_failure["last_usage_includes_reasoning"] is True
            assert after_failure["total_token_usage"]["total_tokens"] == 42
            assert after_failure["total_token_usage"]["cache_write_input_tokens"] == 2
            assert await builder._compaction_chat([LLMMessage(role="user", content="second compact")]) == "new summary"
            info = builder._token_count_info
            assert info["total_token_usage"]["total_tokens"] == 84
            assert info["last_token_usage"]["total_tokens"] == 42
            assert info["last_usage_includes_reasoning"] is False
            counts = [data for kind, data in emitted if kind == "token_count"]
            assert [count["info"]["total_token_usage"]["total_tokens"] for count in counts] == [15, 42, 42, 84]
            costs = tracker.get_summary(session_id="compact-spending")
            assert costs["priced_requests"] + costs["unpriced_requests"] == 2
            assert costs["input_tokens"] == 50 and costs["output_tokens"] == 19
            (tmp_path / "wire" / "counts.json").write_text(json.dumps(counts))
        finally:
            await adapter.aclose()
    failed = {"type": terminal_type, "response": {"id": "failed", "status": "incomplete" if terminal_type.endswith("incomplete") else "failed",
        "usage": _reported(), "error": {"code": "invalid_request_error", "message": "fixture failed"}, "output": []}}
    item = {"type": "message", "id": "summary", "status": "completed", "role": "assistant",
        "content": [{"type": "output_text", "text": "new summary", "annotations": []}]}
    with RateEndpoint(root=tmp_path / "wire", responses=[[failed], [{"type": "response.output_item.done", "item": item},
            _response("success", usage=_reported(30, 12), output=[item])]]) as server:
        asyncio.run(scenario(server))


@pytest.mark.parametrize("cancel", [False, True])
def test_real_http_count_waits_for_slow_tool_and_survives_cancellation(tmp_path, monkeypatch, cancel):
    monkeypatch.setenv("MINICODE_STATE_ROOT", str(tmp_path / "state"))
    async def scenario(server):
        sampled = asyncio.Event()
        original = ContextBuilder.record_actual_usage
        def record(builder, *args, **kwargs):
            value = original(builder, *args, **kwargs)
            sampled.set()
            return value
        monkeypatch.setattr(ContextBuilder, "record_actual_usage", record)
        release, cancel_event = asyncio.Event(), asyncio.Event()
        tool = WorkTool("inspect", release=release)
        observed = []
        adapter = _adapter(server)
        try:
            running = asyncio.create_task(run_case(tmp_path, adapter, [tool], observe=observed.append, cancel_event=cancel_event))
            await asyncio.wait_for(tool.started.wait(), 3)
            await asyncio.wait_for(sampled.wait(), 3)
            assert not tool.finished.is_set()
            assert not any(event.type == "token_count" for event in observed)
            if cancel:
                cancel_event.set()
                running.cancel()
            else:
                release.set()
            state, builder, events = await running
            assert tool.finished.is_set()
            counts = [event for event in events if event.type == "token_count"]
            assert len(counts) == (1 if cancel else 2)
            assert counts[0].data["info"]["total_token_usage"]["total_tokens"] == 27
            assert builder._token_count_info["total_token_usage"]["total_tokens"] == (27 if cancel else 69)
            if not cancel:
                assert state.terminal_status == "completed"
                assert next(index for index, event in enumerate(events) if event.type == "tool_result") < events.index(counts[0])
            (tmp_path / "wire" / "event-order.json").write_text(json.dumps([event.type for event in events]))
        finally:
            release.set()
            await adapter.aclose()
    call = {"type": "function_call", "id": "fc", "call_id": "slow-tool", "name": "inspect", "arguments": "{}", "status": "completed"}
    with RateEndpoint(root=tmp_path / "wire", responses=[[
            {"type": "response.output_item.done", "output_index": 0, "item": call},
            _response("tool-response", usage=_reported(), output=[call])],
            [_response("final-response", usage=_reported(30, 12))]]) as server:
        asyncio.run(scenario(server))


@pytest.mark.parametrize("includes_reasoning", [None, False, True])
def test_cold_usage_window_adds_only_pre_instruction_encrypted_reasoning(tmp_path, includes_reasoning):
    builder = ContextBuilder(conversation_id="reasoning-estimate")
    builder.append_user("first instruction")
    builder._history[-1].is_user_input = True
    builder.append_assistant("old output", provider_items=[{"type": "reasoning", "encrypted_content": "A" * 1200}])
    builder.append_user("second instruction")
    builder._history[-1].is_user_input = True
    builder.begin_provider_request(builder._history, [])
    builder.append_assistant("current output", provider_items=[{"type": "reasoning", "encrypted_content": "B" * 1600}])
    builder.record_actual_usage(UsageInfo(input_tokens=20, output_tokens=10), includes_reasoning=False)
    if includes_reasoning is None:
        builder._token_count_info.pop("last_usage_includes_reasoning")
    else:
        builder._token_count_info["last_usage_includes_reasoning"] = includes_reasoning
    builder.append_assistant("usage-less tail", provider_items=[{"type": "reasoning", "encrypted_content": "C" * 2000}])
    snapshot = builder.export_snapshot()
    (tmp_path / "snapshot.json").write_text(json.dumps(snapshot))
    restored = ContextBuilder(conversation_id="reasoning-estimate")
    restored.load_snapshot(snapshot)
    # Old encrypted reasoning: ceil((1200*3/4 - 650)/4)=63. Current reasoning
    # is reported; the last unreported item is counted only in the tail.
    expected = 30 + restored._window_item_tokens(restored._history[-1]) + (0 if includes_reasoning is True else 63)
    assert restored.context_window_status()["active_context_tokens"] == expected
    assert restored.token_count_event().data["info"]["last_token_usage"]["total_tokens"] == 30


@pytest.mark.parametrize("field", ["x-codex-credits-balance", "x-codex-limit-name"])
def test_source_opaque_header_strings_are_not_decoded_as_unicode(field):
    snapshot = parse_all_rate_limits({"x-codex-credits-has-credits": "1", "x-codex-credits-unlimited": "0", field: "opaque-\u00e9"})[0]
    assert snapshot["credits"]["balance"] is None
    assert snapshot["limit_name"] is None


def test_source_spending_only_and_unknown_new_window_preserve_prior_sampling_snapshot():
    initial = accumulate_token_usage_info(None, {"input_tokens": 20, "cache_write_input_tokens": 2,
        "output_tokens": 7, "reasoning_output_tokens": 4, "total_tokens": 27}, 95_000, includes_reasoning=True)
    before = deepcopy(initial)
    spending = add_spending_token_usage_info(initial, {"input_tokens": 10, "cache_write_input_tokens": 3,
        "output_tokens": 5, "reasoning_output_tokens": 2, "total_tokens": 15}, None)
    assert initial == before
    assert spending["last_token_usage"] == before["last_token_usage"]
    assert spending["last_usage_includes_reasoning"] is True
    assert spending["model_context_window"] == 95_000
    sampled = accumulate_token_usage_info(spending, {"input_tokens": 8, "output_tokens": 4, "total_tokens": 12}, None)
    assert sampled["model_context_window"] == 95_000
    assert sampled["total_token_usage"]["total_tokens"] == 54
    assert sampled["total_token_usage"]["cache_write_input_tokens"] == 5
    assert sampled["last_usage_includes_reasoning"] is False


@pytest.mark.parametrize("model_default_includes_reasoning", [False, True])
def test_real_native_rpc_cold_resume_retains_six_fields_and_usage_none_is_not_billed(tmp_path, monkeypatch, model_default_includes_reasoning):
    from backend.app_server.service import AppServerService
    from backend.conversations.repository import ConversationRepository
    from backend.llm.model_runtime import ModelRuntime
    from backend.tests.app_server.test_app_server_prompt_and_shell_lifecycle import _RpcHarness, _isolate_settings_env
    settings_file = _isolate_settings_env(monkeypatch, tmp_path)
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    async def scenario(receiver):
        settings_file.write_text(json.dumps({"agent": {"code_mode_only": False, "max_iterations": 2},
            "features": {"memories": False, "hooks": False}, "llm": {"provider": "custom", "custom": {
                "api_key": "fixture", "model": "fixture-model", "base_url": receiver.url,
                "wire_api": "responses", "responses_websocket": False, "proxy_mode": "direct",
                "context_window": 100_000, "context_window_source": "declared-fixture", "context_window_verified": True,
                "model_metadata": {"fixture-model": {"context_window": 100_000,
                    "effective_context_window_percent": 95}}}}}))
        repo_root = tmp_path / "repo"
        owner = None
        all_usage = []
        for index, expected_total in enumerate((27, 27, 69)):
            repository = ConversationRepository(repo_root)
            model_runtime = ModelRuntime(provider_configs={"custom": {"api": "openai-responses", "api_key": "fixture",
                "base_url": receiver.url, "models": [{"id": "fixture-model", "context_window": 100_000,
                    "effective_context_window_percent": 95, "use_responses_lite": model_default_includes_reasoning}]}},
                cwd=workspace)
            assert model_runtime.get_model("custom", "fixture-model").extra["use_responses_lite"] is model_default_includes_reasoning
            service = AppServerService(repository=repository, default_workspace=workspace, model_runtime=model_runtime)
            rpc = _RpcHarness(service)
            try:
                await rpc.init()
                if owner is None:
                    started = await rpc.rpc(2, "thread/start", {"cwd": str(workspace), "approvalPolicy": "never", "sandbox": "danger-full-access"})
                    owner = started["thread"]["id"]
                else:
                    resumed = await rpc.rpc(2, "thread/resume", {"threadId": owner})
                    replay = await rpc.wait_for_notification("thread/tokenUsage/updated")
                    assert replay["params"] == {"threadId": owner, "turnId": resumed["thread"]["turns"][-1]["id"],
                                                 "tokenUsage": all_usage[-1]}
                    assert not any(m.get("method") == "account/rateLimits/updated" for m in rpc.transport.all_messages)
                before = len(rpc.transport.all_messages)
                await rpc.rpc(3, "turn/start", {"threadId": owner, "input": [{"type": "text", "text": f"cold turn {index}"}]})
                completed = await rpc.wait_for_notification("turn/completed", after_index=before)
                assert completed["params"]["turn"]["status"] == "completed"
                messages = rpc.transport.all_messages[before:]
                usage = [message["params"]["tokenUsage"] for message in messages if message.get("method") == "thread/tokenUsage/updated"]
                rates = [message for message in messages if message.get("method") == "account/rateLimits/updated"]
                assert len(usage) == len(rates) == 1
                current = usage[0]
                assert current["total"]["totalTokens"] == expected_total
                assert current["last"]["totalTokens"] == (27 if index < 2 else 42)
                assert current["total"]["cacheWriteInputTokens"] == (2 if index < 2 else 4)
                assert current["total"]["cachedInputTokens"] == (3 if index < 2 else 6)
                assert current["total"]["reasoningOutputTokens"] == (4 if index < 2 else 8)
                assert set(current["last"]) == {"inputTokens", "cachedInputTokens", "cacheWriteInputTokens", "outputTokens", "reasoningOutputTokens", "totalTokens"}
                assert current["modelContextWindow"] == 95_000
                snapshot = repository.get_conversation(owner).context_snapshot
                assert snapshot["token_usage_info"]["total_token_usage"]["total_tokens"] == expected_total
                assert snapshot["token_usage_info"]["last_usage_includes_reasoning"] is True
                (tmp_path / "wire" / f"snapshot-{index}.json").write_text(json.dumps(snapshot))
                all_usage.append(current)
            finally:
                await rpc.close()
                await service.shutdown()
        assert len(receiver.requests) == 3
        (tmp_path / "wire" / "native-notifications.json").write_text(json.dumps(all_usage))
    with RateEndpoint(root=tmp_path / "wire", responses=[[_response("first", usage=_reported())],
            [_response("usage-none")], [_response("third", usage=_reported(30, 12))]],
            extra_headers={} if model_default_includes_reasoning else {"x-reasoning-included": "false"}) as receiver:
        asyncio.run(scenario(receiver))


def test_real_completed_without_any_usage_has_no_native_synthetic_count(tmp_path, monkeypatch):
    from backend.app_server.service import AppServerService
    from backend.conversations.repository import ConversationRepository
    from backend.tests.app_server.test_app_server_prompt_and_shell_lifecycle import _RpcHarness, _isolate_settings_env
    settings_file = _isolate_settings_env(monkeypatch, tmp_path)
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    async def scenario(receiver):
        settings_file.write_text(json.dumps({"agent": {"code_mode_only": False, "max_iterations": 2},
            "features": {"memories": False, "hooks": False}, "llm": {"provider": "custom", "custom": {
                "api_key": "fixture", "model": "fixture-model", "base_url": receiver.url,
                "wire_api": "responses", "responses_websocket": False, "proxy_mode": "direct"}}}))
        service = AppServerService(repository=ConversationRepository(tmp_path / "repo"), default_workspace=workspace)
        rpc = _RpcHarness(service)
        try:
            await rpc.init()
            started = await rpc.rpc(2, "thread/start", {"cwd": str(workspace), "approvalPolicy": "never", "sandbox": "danger-full-access"})
            before = len(rpc.transport.all_messages)
            await rpc.rpc(3, "turn/start", {"threadId": started["thread"]["id"], "input": [{"type": "text", "text": "usage-less initial turn"}]})
            completed = await rpc.wait_for_notification("turn/completed", after_index=before)
            assert completed["params"]["turn"]["status"] == "completed"
            messages = rpc.transport.all_messages[before:]
            assert not any(message.get("method") == "thread/tokenUsage/updated" for message in messages)
            assert sum(message.get("method") == "account/rateLimits/updated" for message in messages) == 1
        finally:
            await rpc.close()
            await service.shutdown()
    with RateEndpoint(root=tmp_path / "wire", responses=[[_response("initial-none")]]) as receiver:
        asyncio.run(scenario(receiver))


def test_real_main_incomplete_done_keeps_prior_sample_and_adds_spending_once(tmp_path, monkeypatch):
    monkeypatch.setenv("MINICODE_STATE_ROOT", str(tmp_path / "state"))
    async def scenario(server):
        adapter = _adapter(server)
        try:
            _state, builder, events = await run_case(tmp_path, adapter, [WorkTool("inspect")])
            counts = [event.data["info"] for event in events if event.type == "token_count"]
            assert len(counts) >= 2
            assert counts[0]["last_token_usage"]["total_tokens"] == 27
            assert counts[1]["last_token_usage"] == counts[0]["last_token_usage"]
            assert counts[1]["last_usage_includes_reasoning"] == counts[0]["last_usage_includes_reasoning"]
            assert counts[1]["model_context_window"] == counts[0]["model_context_window"]
            assert counts[1]["total_token_usage"]["total_tokens"] == 69
            assert builder._token_count_info["total_token_usage"]["total_tokens"] == sum(
                27 if index == 0 else 42 for index in range(len(server.requests)))
            (tmp_path / "wire" / "counts.json").write_text(json.dumps(counts))
        finally:
            await adapter.aclose()
    call = {"type": "function_call", "id": "fc", "call_id": "first-tool", "name": "inspect", "arguments": "{}", "status": "completed"}
    incomplete = _response("incomplete", usage=_reported(30, 12), text="partial output")
    incomplete["type"] = "response.incomplete"
    incomplete["response"].update({"status": "incomplete", "incomplete_details": {"reason": "max_output_tokens"}})
    with RateEndpoint(root=tmp_path / "wire", responses=[[
            {"type": "response.output_item.done", "output_index": 0, "item": call},
            _response("prior", usage=_reported(), output=[call])], [incomplete],
            [_response("final", usage=_reported(30, 12))]]) as server:
        asyncio.run(scenario(server))
