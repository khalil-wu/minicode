"""Ordinary Source compaction through real configuration and local Responses.

The window rules come from ModelInfo and session/context_window.rs. These
cases keep TokenBudget disabled; its reset tools and prompts are a separate
feature. Provider-reported samples travel over an actual local HTTP endpoint.
"""
from __future__ import annotations

import asyncio
from contextlib import aclosing
from copy import deepcopy
from dataclasses import dataclass, replace
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import threading
from types import SimpleNamespace

import pytest
import pytest_asyncio

from backend.agent.async_compaction import AsyncCompaction
from backend.agent.context import ContextBuilder
from backend.agent.loop_session import AgentLoopSessionContext
from backend.agent.model_execution import ModelExecutionSnapshot
from backend.agent.query_engine import AgentSession, QueryEngine, QuerySubmission
from backend.agent.rollout_budget import RolloutBudget
from backend.agent.run_context import RunContext
from backend.agent.state import AgentState
from backend.agent.token_budget_activation import register_context_window_tools
from backend.artifact.store import ArtifactStore
from backend.config import load_config
from backend.llm.base import LLMMessage, LLMTurnContext, StreamEventType, ToolCallEvent
from backend.llm.model_runtime import ModelRuntime, config_with_model_budget
from backend.llm.native_compaction import native_compaction_windows
from backend.llm.provider_models import ProviderModelsStorage
from backend.permissions.checker import PermissionChecker
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.services.context_budget import manage_context_budget
from backend.services.llm_adapter_factory import create_session_llm
from backend.tools.base import ToolResult
from backend.tools.read_file import ReadFileTool
from backend.tools.registry import ToolRegistry
from backend.ws.run_manager import SessionRunManager


WINDOW = 272_000
AUTO_LIMIT = 244_800
FULL_LIMIT = 258_400
MODEL = "source-window-fixture"


class ResponsesEndpoint:
    def __init__(self):
        self.requests = []
        self.input_tokens = 2_000
        self.output_tokens = 500
        self.answer = "Accepted provider answer"
        self.report_usage = True
        self.function_call = None
        self.tool_response_text = None
        self.response_status = "completed"
        self.compaction_started = threading.Event()
        self.compaction_release = threading.Event()
        self.compaction_release.set()
        endpoint = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_args):
                pass

            def do_POST(self):
                payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                compacting = any(item.get("type") == "compaction_trigger" for item in payload["input"])
                endpoint.requests.append({"path": self.path, "body": payload,
                    "turn_state": self.headers.get("x-codex-turn-state")})
                response_id = f"local-response-{len(endpoint.requests)}"
                if compacting:
                    endpoint.compaction_started.set()
                    if not endpoint.compaction_release.wait(5):
                        raise AssertionError("The test did not release its compaction request")
                    item = {"type": "compaction", "encrypted_content": "local-compact+/=="}
                    # Spending on compaction is deliberately above the normal
                    # trigger. Source never uses it as the replacement count.
                    usage = {"input_tokens": 260_000, "output_tokens": 100}
                    events = [{"type": "response.output_item.done", "output_index": 0, "item": item}]
                    output = [item]
                else:
                    if endpoint.function_call is not None:
                        item = deepcopy(endpoint.function_call)
                        events = [{"type": "response.output_item.done", "output_index": 0, "item": item}]
                        output = [item]
                        if endpoint.tool_response_text is not None:
                            message = {"type": "message", "id": f"message-{response_id}", "role": "assistant",
                                "status": "completed", "phase": "commentary",
                                "content": [{"type": "output_text", "text": endpoint.tool_response_text, "annotations": []}]}
                            output.append(message)
                            events.append({"type": "response.output_item.done", "output_index": 1, "item": message})
                    else:
                        item = {"type": "message", "id": f"message-{response_id}", "role": "assistant",
                            "status": "completed" if endpoint.response_status == "completed" else "incomplete", "phase": "final_answer",
                            "content": [{"type": "output_text", "text": endpoint.answer, "annotations": []}]}
                        events = [
                            {"type": "response.output_text.delta", "item_id": item["id"], "output_index": 0,
                                "content_index": 0, "delta": endpoint.answer},
                            {"type": "response.output_item.done", "output_index": 0, "item": item},
                        ]
                        output = [item]
                    usage = {"input_tokens": endpoint.input_tokens, "output_tokens": endpoint.output_tokens}
                status = "completed" if compacting else endpoint.response_status
                response = {"id": response_id, "status": status, "model": payload["model"], "output": output}
                if compacting or endpoint.report_usage:
                    response["usage"] = usage
                if status == "incomplete":
                    response["incomplete_details"] = {"reason": "max_output_tokens"}
                elif status == "failed":
                    response["error"] = {"code": "server_error", "message": "Actual local provider failure after partial output"}
                events.append({"type": f"response.{status}", "response": response})
                body = "".join("data: " + json.dumps(event, ensure_ascii=False) + "\n\n" for event in events).encode()
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Content-Length", str(len(body)))
                self.send_header("x-codex-turn-state", "background-route" if compacting else "foreground-route")
                self.end_headers()
                self.wfile.write(body)

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.daemon_threads = True
        self.thread = threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
        self.thread.start()
        self.base_url = f"http://127.0.0.1:{self.server.server_port}/v1"

    def close(self):
        self.compaction_release.set()
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(5)
        assert not self.thread.is_alive()

    def compaction_requests(self):
        return [request for request in self.requests
            if any(item.get("type") == "compaction_trigger" for item in request["body"]["input"])]


@dataclass
class BoundaryCase:
    config: object
    runtime: ModelRuntime
    execution: ModelExecutionSnapshot
    builder: ContextBuilder
    endpoint: ResponsesEndpoint
    workspace: Path
    adapters: list
    owner: AsyncCompaction
    run: RunContext
    tool_context: ToolExecutionContext
    state: AgentState
    rollout: RolloutBudget
    metadata: dict

    def select_model(self, model_id):
        selected = replace(self.config, llm=replace(self.config.llm, model=model_id))
        selected = config_with_model_budget(selected, model_runtime=self.runtime,
            provider="custom", model=model_id)
        adapter = create_session_llm(selected, model_id, provider_override="custom", model_runtime=self.runtime)
        self.adapters.append(adapter)
        execution = ModelExecutionSnapshot(config=selected, llm=adapter, provider="custom", model=model_id,
            model_runtime=self.runtime, model_info=self.runtime.get_model("custom", model_id))
        self.tool_context.model_execution = execution
        self.tool_context.llm = adapter
        self.run.model_execution = execution
        self.run.active_model_execution = execution
        self.builder.bind_budget(selected.token_budget)
        self.builder.bind_llm(adapter)
        self.execution = self.builder.bind_context_window_model(execution)
        self.config = self.execution.config
        self.builder._async_compaction_execution = self.execution
        return adapter


@pytest_asyncio.fixture
async def case_factory(tmp_path, monkeypatch):
    host = tmp_path / "host"
    host.mkdir()
    settings_file = host / "settings.json"
    monkeypatch.setattr("backend.config_helpers.STATE_ROOT", host)
    monkeypatch.setattr("backend.config_helpers.SETTINGS_FILE", settings_file)
    monkeypatch.setenv("MINICODE_SYSTEM_CONFIG_FILE", str(host / "system.toml"))
    monkeypatch.setenv("MINICODE_REQUIREMENTS_FILE", str(host / "requirements.toml"))
    monkeypatch.setenv("MINICODE_MANAGED_SETTINGS_DIR", str(host / "managed"))
    monkeypatch.delenv("MINICODE_PROFILE", raising=False)
    endpoint = ResponsesEndpoint()
    cases = []

    def create(*, options=None, model_options=None, async_enabled=False):
        workspace = tmp_path / f"workspace-{len(cases)}"
        workspace.mkdir()
        # Give the fixture its own project boundary when pytest's temporary
        # directory is inside a checkout with real project instructions.
        (workspace / ".git").mkdir()
        raw = {"llm": {"provider": "custom", "custom": {"model": MODEL,
            "models": [MODEL], "api_key": "local-fixture-key", "base_url": endpoint.base_url,
            "wire_api": "responses", "proxy_mode": "direct"}},
            "features": {"token_budget": False, "async_compaction": {"enabled": async_enabled,
                "model_async_compact_threshold_percent": 65}},
            "model_providers": {"custom": {"name": "Source compaction fixture",
                "capabilities": {"remote_compaction": "v2"}}},
            "agent": {"code_mode_only": False, "stream_max_attempts": 0,
                "stream_connection_retries_enabled": False}, **(options or {})}
        settings_file.write_text(json.dumps(raw), encoding="utf-8")
        models_file = workspace / "models.json"
        models = [{"id": MODEL, "context_window": WINDOW, "max_context_window": WINDOW,
            "native_compaction": True, "input": ["text"], **(model_options or {})},
            {"id": "source-small-fixture", "context_window": 100_000, "max_context_window": 100_000,
                "native_compaction": True, "input": ["text"]},
            {"id": "source-large-fixture", "context_window": 1_000_000, "max_context_window": 1_000_000,
                "native_compaction": True, "input": ["text"]}]
        models_file.write_text(json.dumps({"providers": {"custom": {"api": "openai-responses",
            "base_url": endpoint.base_url, "api_key": "local-fixture-key", "models": models}}}), encoding="utf-8")
        config = load_config(cwd=workspace)
        runtime = ModelRuntime(settings_snapshot=config.config_layer_stack.effective_config(), models_path=models_file,
            models_store=ProviderModelsStorage(workspace / "models-store.json"), cwd=workspace)
        assert runtime.get_error() is None
        config = config_with_model_budget(config, model_runtime=runtime, provider="custom", model=MODEL)
        adapter = create_session_llm(config, MODEL, provider_override="custom", model_runtime=runtime)
        execution = ModelExecutionSnapshot(config=config, llm=adapter, provider="custom", model=MODEL,
            model_runtime=runtime, model_info=runtime.get_model("custom", MODEL))
        builder = ContextBuilder(llm=adapter, token_budget=config.token_budget, agent_settings=config.agent,
            workspace_root=workspace, conversation_id="boundary-conversation")
        execution = builder.bind_context_window_model(execution, startup=True)
        owner = AsyncCompaction()
        turn = LLMTurnContext(cost_session_id="boundary-session")
        run = RunContext(model_execution=execution, active_model_execution=execution,
            llm_turn_context=turn, user_shell={"name": "zsh", "path": "/bin/zsh"})
        metadata = {"session_id": "boundary-session", "thread_id": "boundary-conversation", "turn_id": "boundary-turn"}
        context = ToolExecutionContext(permission=PermissionContext(mode="bypass"), llm=adapter,
            model_execution=execution, run_context=run, workspace_root=workspace, metadata=metadata)
        builder.bind_tool_context(context)
        builder.bind_llm_turn_context(turn)
        builder._async_compaction = owner
        builder._async_compaction_execution = execution
        result = BoundaryCase(execution.config, runtime, execution, builder, endpoint, workspace, [adapter], owner,
            run, context, AgentState(user_message="", workspace_root=workspace), RolloutBudget(), metadata)
        cases.append(result)
        return result

    try:
        yield create
    finally:
        endpoint.compaction_release.set()
        for case in cases:
            await case.owner.aclose()
            for adapter in case.adapters:
                await adapter.aclose()
            case.runtime.retire()
        await asyncio.to_thread(endpoint.close)


def completed_message_items(events):
    return [item for event in events
        if event.type == StreamEventType.TEXT_CHUNK and event.lifecycle == "item_completed"
        for item in event.provider_items]


async def accepted_sample(case, input_tokens, output_tokens, *, answer="Accepted provider answer", usage=True):
    endpoint, builder, adapter = case.endpoint, case.builder, case.execution.llm
    endpoint.input_tokens, endpoint.output_tokens = input_tokens, output_tokens
    endpoint.answer, endpoint.report_usage = answer, usage
    endpoint.function_call = None
    endpoint.tool_response_text = None
    endpoint.response_status = "completed"
    builder._history_store.append(LLMMessage("user", "Keep the actual task constraints.", is_user_input=True, input_origin="user"))
    messages = list(builder._history)
    builder.begin_provider_request(messages, [])
    events = [event async for event in adapter.stream_chat(messages, tools=[], metadata=case.metadata)]
    assert not [event for event in events if event.type == StreamEventType.ERROR]
    done = next(event for event in events if event.type == StreamEventType.DONE)
    parsed_answer = "".join(event.content for event in events if event.type == StreamEventType.TEXT_CHUNK)
    assert parsed_answer == answer
    message_items = completed_message_items(events)
    assert len(message_items) == 1 and message_items[0]["content"][0]["text"] == parsed_answer
    builder.append_assistant(parsed_answer, phase=done.phase, provider_items=message_items,
        answer_source="model_final")
    builder.record_actual_usage(done.usage if usage else None, provider_raw=done.raw)
    return done


async def budget_events(case):
    return [event async for event in manage_context_budget(case.builder, case.state, case.config.token_budget, [])]


def launch_background(case, phase="post_turn"):
    case.owner.maybe_start(case.builder, case.state, execution=case.execution, tools=[], metadata=case.metadata,
        run_context=case.run, rollout_budget=case.rollout, phase=phase)


@pytest.mark.asyncio
async def test_normal_configuration_keeps_experimental_feature_off_and_source_limits(case_factory):
    case = case_factory()
    await accepted_sample(case, 2_000, 500)
    registry = ToolRegistry()
    register_context_window_tools(registry, case.builder._context_window_config)
    assert not case.config.feature_flags.enabled("token_budget")
    assert not case.builder.token_budget_enabled
    assert registry.get_tool("new_context") is None and registry.get_tool("get_context_remaining") is None
    status = case.builder.context_window_status()
    assert status["auto_compact_scope_limit"] == AUTO_LIMIT
    assert status["full_context_window_limit"] == FULL_LIMIT
    assert status["active_context_tokens"] == 2_500
    assert status["tokens_left"] == AUTO_LIMIT - 2_500
    assert case.config.token_budget.total == WINDOW and case.config.token_budget.response_reserve is None
    assert not case.builder.new_context_window_requested


@pytest.mark.asyncio
@pytest.mark.parametrize("offset", [-1, 0, 1])
async def test_ordinary_trigger_uses_accepted_input_plus_output_and_inclusive_source_limit(case_factory, offset):
    case = case_factory()
    await accepted_sample(case, AUTO_LIMIT - 500 + offset, 500)
    status = case.builder.context_window_status()
    assert status["active_context_tokens"] == AUTO_LIMIT + offset
    assert status["token_limit_reached"] is (offset >= 0)
    assert case.builder.needs_compaction(case.state, tool_schemas=[]) is (offset >= 0)
    assert status["tokens_left"] == max(0, -offset)
    before = deepcopy(case.builder.export_snapshot()["history"])
    events = await budget_events(case)
    assert len(case.endpoint.compaction_requests()) == int(offset >= 0)
    assert sum(event.type == "context_compacted" for event in events) == int(offset >= 0)
    if offset < 0:
        assert case.builder.export_snapshot()["history"] == before


@pytest.mark.asyncio
@pytest.mark.parametrize("options,model_options,auto_limit,full_limit", [
    ({"model_auto_compact_token_limit": 200_000}, {}, 200_000, FULL_LIMIT),
    ({"model_auto_compact_token_limit": 270_000}, {}, AUTO_LIMIT, FULL_LIMIT),
    ({}, {"auto_compact_token_limit": 210_000}, 210_000, FULL_LIMIT),
    ({}, {"auto_compact_token_limit": 280_000}, AUTO_LIMIT, FULL_LIMIT),
    ({"model_auto_compact_token_limit": 220_000}, {"auto_compact_token_limit": 210_000}, 220_000, FULL_LIMIT),
    ({"model_context_window": 1_000_000}, {}, AUTO_LIMIT, FULL_LIMIT),
    ({"model_context_window": 200_000}, {}, 180_000, 190_000),
    ({}, {"context_window": 200_000, "max_context_window": 150_000}, 180_000, 190_000),
    ({"model_context_window": 200_000}, {"max_context_window": 150_000}, 135_000, 142_500),
    ({}, {"effective_context_window_percent": 80}, AUTO_LIMIT, 217_600),
])
async def test_limits_follow_real_config_catalog_and_model_override_chain(case_factory, options, model_options, auto_limit, full_limit):
    case = case_factory(options=options, model_options=model_options)
    await accepted_sample(case, 1_000, 250)
    status = case.builder.context_window_status()
    assert status["auto_compact_scope_limit"] == auto_limit
    assert status["full_context_window_limit"] == full_limit
    assert not case.builder.token_budget_enabled
    assert case.execution.model_info == case.runtime.get_model("custom", MODEL)


@pytest.mark.asyncio
@pytest.mark.parametrize("offset", [-1, 0, 1])
async def test_full_cap_remains_independent_of_large_body_after_prefix_limit(case_factory, offset):
    case = case_factory(options={"model_auto_compact_token_limit_scope": "body_after_prefix",
        "model_auto_compact_token_limit": 1_000_000})
    await accepted_sample(case, FULL_LIMIT - 1_000 + offset, 1_000)
    status = case.builder.context_window_status()
    assert status["auto_compact_scope_tokens"] == 1_000
    assert status["auto_compact_scope_limit"] == 1_000_000
    assert status["full_context_window_limit"] == FULL_LIMIT
    assert status["token_limit_reached"] is (offset >= 0)
    assert status["tokens_left"] == max(0, -offset)
    assert not case.builder.token_budget_enabled


@pytest.mark.asyncio
@pytest.mark.parametrize("offset", [-1, 0, 1])
async def test_ordinary_body_scope_tracks_growth_after_the_first_real_input(case_factory, offset):
    case = case_factory(options={"model_auto_compact_token_limit_scope": "body_after_prefix",
        "model_auto_compact_token_limit": 50_000})
    await accepted_sample(case, 150_000, 1_000)
    await accepted_sample(case, 199_500 + offset, 500)
    status = case.builder.context_window_status()
    assert status["active_context_tokens"] == 200_000 + offset
    assert status["auto_compact_scope_tokens"] == 50_000 + offset
    assert status["token_limit_reached"] is (offset >= 0)
    assert status["tokens_left"] == max(0, -offset)
    assert not case.builder.token_budget_enabled


@pytest.mark.asyncio
@pytest.mark.parametrize("offset", [-1, 0, 1])
async def test_model_owned_full_cap_can_trigger_before_the_total_scope_limit(case_factory, offset):
    case = case_factory(model_options={"effective_context_window_percent": 80})
    await accepted_sample(case, 217_100 + offset, 500)
    status = case.builder.context_window_status()
    assert status["auto_compact_scope_limit"] == AUTO_LIMIT
    assert status["full_context_window_limit"] == 217_600
    assert status["token_limit_reached"] is (offset >= 0)
    assert case.builder.needs_compaction(case.state, tool_schemas=[]) is (offset >= 0)
    assert status["tokens_left"] == max(0, -offset)


@pytest.mark.asyncio
@pytest.mark.parametrize("options,model_options,auto_limit,full_limit", [
    ({"model_context_window": 24_000, "model_auto_compact_token_limit": 18_000}, {}, 18_000, 22_800),
    ({"model_context_window": 24_000}, {"effective_context_window_percent": 80}, 21_600, 19_200),
])
async def test_restoration_follows_real_lower_auto_limit_and_model_owned_full_cap(
    case_factory, options, model_options, auto_limit, full_limit,
):
    case = case_factory(options=options, model_options=model_options)
    builder, state = case.builder, case.state
    state.tool_runtime_guidance = "Tool usage guidance. " * 500
    source = "print('source line')\n" * 2500
    files = []
    for index in range(4):
        path = case.workspace / f"source{index}.py"
        path.write_text(source, encoding="utf-8")
        state.record_tool_call("read_file", {"file_path": path.name}, "ok")
        files.append(path)
    builder.append_user("Compaction checkpoint: repair the bug without changing the public API.")
    schemas = [{"type": "function", "function": {"name": "large_schema", "description": "schema " * 4500,
        "parameters": {"type": "object", "properties": {}}}}]
    before = builder.get_budget_snapshot(state, tool_schemas=schemas)
    before_status = builder.context_window_status(state, tool_schemas=schemas)
    assert before_status["auto_compact_scope_limit"] == auto_limit
    assert before_status["full_context_window_limit"] == full_limit
    assert not before_status["token_limit_reached"]
    history = deepcopy(builder.export_snapshot()["history"])
    builder._restore_recent_files_after_compaction(state)
    restored = [note for note in builder.export_snapshot()["persistent_notes"]
        if note["kind"] == "post_compaction_restore"]
    assert restored and "print('source line')" in restored[0]["content"]
    after = builder.get_budget_snapshot(state, tool_schemas=schemas)
    after_status = builder.context_window_status(state, tool_schemas=schemas)
    assert before["used"] < after["used"] < min(auto_limit, full_limit)
    assert after_status["tokens_left"] > 0
    assert not builder.needs_compaction(state, tool_schemas=schemas)
    assert builder.export_snapshot()["history"] == history
    assert all(path.read_text(encoding="utf-8") == source for path in files)
    assert not builder.token_budget_enabled


@pytest.mark.asyncio
async def test_real_unreported_user_tool_call_result_and_agent_items_add_to_last_sample(case_factory):
    case = case_factory()
    await accepted_sample(case, 100_000, 500)
    builder = case.builder
    text = "中文 tail"
    builder.append_user(text)
    arguments = '{"file_path":"a.py"}'
    call = {"type": "function_call", "id": "native-tail-call", "call_id": "tail-read",
        "name": "read_file", "namespace": "functions", "arguments": arguments}
    builder.append_assistant_tool_calls([ToolCallEvent("tail-read", "read_file", {"file_path": "a.py"})], provider_items=[call])
    result = "Verified π"
    builder.append_tool_result("tail-read", "read_file", ToolResult(result, native_tool_output=result))
    author, recipient, content = "/root/worker", "/root", "Actual agent evidence 中文"
    item = {"type": "agent_message", "id": "agent-tail", "author": author, "recipient": recipient,
        "content": [{"type": "input_text", "text": content}]}
    builder.append_agent_input_messages([{"content": content, "provider_items": [item]}])
    source_bytes = [len(text.encode()), len(("read_file" + "functions" + arguments).encode()),
        len(("tail-read" + result).encode()), len((author + recipient + content).encode())]
    expected = 100_500 + sum((size + 3) // 4 for size in source_bytes)
    assert builder.context_window_status()["active_context_tokens"] == expected
    before = deepcopy(builder.export_snapshot()["history"])
    assert builder.context_window_status()["active_context_tokens"] == expected
    assert builder.export_snapshot()["history"] == before


@pytest.mark.asyncio
async def test_production_usage_settlement_before_final_append_counts_the_output_once(case_factory):
    case = case_factory()
    builder, endpoint = case.builder, case.endpoint
    endpoint.input_tokens, endpoint.output_tokens = 100_000, 500
    endpoint.answer = "Accepted final output 中文"
    builder.append_user("Complete the actual request.")
    messages = list(builder._history)
    builder.begin_provider_request(messages, [])
    events = [event async for event in case.execution.llm.stream_chat(messages, tools=[], metadata=case.metadata)]
    assert not [event for event in events if event.type == StreamEventType.ERROR]
    done = next(event for event in events if event.type == StreamEventType.DONE)
    builder.record_actual_usage(done.usage, provider_raw=done.raw)
    assert builder.context_window_status()["active_context_tokens"] == 100_500
    parsed_answer = "".join(event.content for event in events if event.type == StreamEventType.TEXT_CHUNK)
    assert parsed_answer == endpoint.answer
    builder.append_assistant(parsed_answer, phase=done.phase, provider_items=completed_message_items(events),
        answer_source="model_final")
    assert builder.context_window_status()["active_context_tokens"] == 100_500
    tail = "A real later user input 中文"
    builder.append_user(tail)
    assert builder.context_window_status()["active_context_tokens"] == 100_500 + (len(tail.encode()) + 3) // 4


@pytest.mark.asyncio
@pytest.mark.parametrize("buffered_text", [None, "Same response commentary 中文"])
async def test_prefetched_real_file_result_before_usage_stays_outside_the_accepted_model_boundary(case_factory, buffered_text):
    case = case_factory()
    await accepted_sample(case, 75_000, 500)
    builder, endpoint = case.builder, case.endpoint
    file_content = "Actual prefetched file evidence 中文\n"
    file_path = case.workspace / "prefetched.txt"
    file_path.write_text(file_content, encoding="utf-8")
    artifacts = ArtifactStore(storage_dir=case.workspace / "prefetch-artifacts")
    registry = ToolRegistry()
    registry.register(ReadFileTool(artifacts))
    schemas = registry.get_schemas()
    endpoint.input_tokens, endpoint.output_tokens = 100_000, 500
    endpoint.function_call = {"type": "function_call", "id": "prefetch-native-call", "call_id": "prefetch-read",
        "name": "read_file", "namespace": "functions", "arguments": json.dumps({"file_path": "prefetched.txt"})}
    endpoint.tool_response_text = buffered_text
    builder.append_user("Read prefetched.txt and retain its actual contents.")
    messages = list(builder._history)
    builder.begin_provider_request(messages, schemas)
    done, result, history_message, committed_calls = None, None, None, 0
    response_events = []
    try:
        async with aclosing(case.execution.llm.stream_chat(messages, tools=schemas, metadata=case.metadata)) as stream:
            async for event in stream:
                assert event.type != StreamEventType.ERROR, event.content
                response_events.append(event)
                if event.type == StreamEventType.TOOL_CALL and event.tool_calls_committed:
                    assert committed_calls == 0 and len(event.tool_calls) == 1
                    call = event.tool_calls[0]
                    assert (call.id, call.name, call.arguments) == ("prefetch-read", "read_file", {"file_path": "prefetched.txt"})
                    history_message = builder.append_assistant_tool_calls(event.tool_calls, provider_items=event.provider_items)
                    result = await registry.execute(call.name, call.arguments, context=case.tool_context)
                    assert not result.is_error and file_content.rstrip() in result.content
                    builder.append_tool_result(call.id, call.name, result)
                    committed_calls += 1
                elif event.type == StreamEventType.DONE:
                    done = event
        assert done is not None and result is not None and history_message is not None and committed_calls == 1
        assert done.usage.total_tokens == 100_500
        parsed_text = "".join(event.content for event in response_events if event.type == StreamEventType.TEXT_CHUNK)
        assert parsed_text == (buffered_text or "")
        # Source counts the native call identity and result body together,
        # excluding the local XML and all JSON transport framing.
        result_bytes = len(("prefetch-read" + result.to_context_string()).encode())
        builder.record_actual_usage(done.usage, provider_raw=done.raw)
        # StreamingToolExecution.project updates its existing canonical model
        # message after settlement; it never appends a second assistant here.
        # This endpoint emits its native function call before its commentary.
        builder.append_assistant_tool_calls([], content=parsed_text, phase=done.phase or "commentary",
            provider_items=[*done.provider_items, *completed_message_items(response_events)], message=history_message)
        builder.settle_streamed_tool_message(history_message)
        expected = 100_500 + (result_bytes + 3) // 4
        assert builder.context_window_status()["active_context_tokens"] == expected
        tail = "Later user input after the prefetch 中文"
        builder.append_user(tail)
        author, recipient, agent_text = "/root/reader", "/root", "Actual agent tail evidence 中文"
        agent_item = {"type": "agent_message", "author": author, "recipient": recipient,
            "content": [{"type": "input_text", "text": agent_text}]}
        builder.append_agent_input_messages([{"content": agent_text, "provider_items": [agent_item]}])
        expected += (len(tail.encode()) + 3) // 4 + (len((author + recipient + agent_text).encode()) + 3) // 4
        assert builder.context_window_status()["active_context_tokens"] == expected
        await accepted_sample(case, 10_000, 250)
        assert builder.context_window_status()["active_context_tokens"] == 10_250
        assert not builder.token_budget_enabled
    finally:
        artifacts.shutdown()


@pytest.mark.asyncio
async def test_real_max_output_partial_with_usage_is_covered_after_recovery_commits_it(case_factory):
    case = case_factory()
    await accepted_sample(case, 100_000, 500)
    builder, endpoint = case.builder, case.endpoint
    endpoint.input_tokens, endpoint.output_tokens = 110_000, 1_000
    endpoint.answer = "Actual max-output partial 中文"
    endpoint.response_status = "incomplete"
    builder.append_user("Continue the accepted work.")
    messages = list(builder._history)
    builder.begin_provider_request(messages, [])
    events = [event async for event in case.execution.llm.stream_chat(messages, tools=[], metadata=case.metadata)]
    assert not [event for event in events if event.type == StreamEventType.ERROR]
    done = next(event for event in events if event.type == StreamEventType.DONE)
    partial = "".join(event.content for event in events if event.type == StreamEventType.TEXT_CHUNK)
    assert partial == endpoint.answer and done.finish_reason == "max_output_tokens"
    builder.record_actual_usage(done.usage, provider_raw=done.raw)
    # recover_max_output commits this canonical output after accepted usage,
    # with answer_source=partial, before adding its continuation user input.
    builder.append_assistant(partial, phase=done.phase, provider_items=completed_message_items(events), answer_source="partial")
    assert builder.context_window_status()["active_context_tokens"] == 111_000
    continuation = "Actual next continuation input 中文"
    builder.append_user(continuation)
    assert builder.context_window_status()["active_context_tokens"] == 111_000 + (len(continuation.encode()) + 3) // 4


@pytest.mark.asyncio
async def test_real_failed_response_without_usage_keeps_partial_output_and_later_input_unreported(case_factory):
    case = case_factory()
    await accepted_sample(case, 100_000, 500)
    builder, endpoint = case.builder, case.endpoint
    endpoint.answer = "Actual failed partial output 中文"
    endpoint.report_usage = False
    endpoint.response_status = "failed"
    request = "Continue the accepted work after a real failure."
    builder.append_user(request)
    messages = list(builder._history)
    builder.begin_provider_request(messages, [])
    events = [event async for event in case.execution.llm.stream_chat(messages, tools=[], metadata=case.metadata)]
    errors = [event for event in events if event.type == StreamEventType.ERROR]
    assert len(errors) == 1 and "Actual local provider failure" in errors[0].content
    assert not [event for event in events if event.type == StreamEventType.DONE]
    partial = "".join(event.content for event in events if event.type == StreamEventType.TEXT_CHUNK)
    assert partial == endpoint.answer
    provider_items = completed_message_items(events)
    assert builder.record_actual_usage(None) is None
    builder.append_assistant(partial, phase="final_answer", provider_items=provider_items, answer_source="partial")
    expected = 100_500 + (len(request.encode()) + 3) // 4 + (len(partial.encode()) + 3) // 4
    assert builder.context_window_status()["active_context_tokens"] == expected
    tail = "Actual later user input 中文"
    builder.append_user(tail)
    assert builder.context_window_status()["active_context_tokens"] == expected + (len(tail.encode()) + 3) // 4


@pytest.mark.asyncio
async def test_completed_response_without_usage_keeps_its_items_in_the_real_tail(case_factory):
    case = case_factory()
    await accepted_sample(case, 100_000, 500)
    await accepted_sample(case, 0, 0, answer="Unreported completed answer 中文", usage=False)
    user_bytes = len("Keep the actual task constraints.".encode())
    answer_bytes = len("Unreported completed answer 中文".encode())
    assert case.builder.context_window_status()["active_context_tokens"] == 100_500 + (user_bytes + 3) // 4 + (answer_bytes + 3) // 4


@pytest.mark.asyncio
@pytest.mark.parametrize("partial", [False, True])
async def test_cold_full_and_partial_restore_keep_measured_baseline_and_tail_once(case_factory, partial):
    case = case_factory()
    await accepted_sample(case, 120_000, 500)
    case.builder.append_user("Accepted later input 中文")
    case.builder.append_developer_context("Retained developer instruction")
    expected = case.builder.context_window_status()
    snapshot = case.builder.export_snapshot()
    saved = case.workspace / "context.json"
    saved.write_text(json.dumps(snapshot, ensure_ascii=False), encoding="utf-8")
    original_bytes = saved.read_bytes()
    restored = case_factory()
    loaded = json.loads(saved.read_text(encoding="utf-8"))
    if partial:
        pending = restored.builder.load_snapshot_partial(loaded, recent_history_count=2)
        assert pending
        restored.builder.prepend_history_messages(ContextBuilder._deserialize_normalized_history(pending))
    else:
        restored.builder.load_snapshot(loaded)
    restored.builder.bind_context_window_model(restored.execution, startup=True)
    assert restored.builder.context_window_status() == expected
    assert restored.builder.export_snapshot()["history"] == snapshot["history"]
    assert saved.read_bytes() == original_bytes
    assert not restored.builder.token_budget_enabled


@pytest.mark.asyncio
@pytest.mark.parametrize("model,auto_limit,full_limit,due", [
    ("source-small-fixture", 90_000, 95_000, True),
    ("source-large-fixture", 900_000, 950_000, False),
])
async def test_model_switch_updates_limits_without_losing_the_accepted_history_count(case_factory, model, auto_limit, full_limit, due):
    case = case_factory()
    await accepted_sample(case, 100_000, 500)
    original = deepcopy(case.builder.export_snapshot()["history"])
    case.select_model(model)
    status = case.builder.context_window_status()
    assert status["active_context_tokens"] == 100_500
    assert (status["auto_compact_scope_limit"], status["full_context_window_limit"]) == (auto_limit, full_limit)
    assert status["token_limit_reached"] is due
    assert case.builder.export_snapshot()["history"] == original
    assert case.config.llm.model == case.execution.llm._settings.model == model
    assert not case.builder.token_budget_enabled


@pytest.mark.asyncio
async def test_successful_remote_compaction_recomputes_replacement_before_next_real_sample(case_factory):
    case = case_factory()
    await accepted_sample(case, AUTO_LIMIT - 500, 500)
    assert case.builder.needs_compaction(case.state, tool_schemas=[])
    events = await budget_events(case)
    assert sum(event.type == "context_compacted" for event in events) == 1
    assert len(case.endpoint.compaction_requests()) == 1
    assert native_compaction_windows(case.builder._history[0])[0]["output"][-1]["encrypted_content"] == "local-compact+/=="
    replacement = case.builder.context_window_status()
    assert 0 < replacement["active_context_tokens"] < AUTO_LIMIT
    assert not replacement["token_limit_reached"]
    retained = "Actual input after replacement 中文"
    case.builder.append_user(retained)
    assert case.builder.context_window_status()["active_context_tokens"] == replacement["active_context_tokens"] + (len(retained.encode()) + 3) // 4
    assert not case.builder.needs_compaction(case.state, tool_schemas=[])
    assert not [event for event in await budget_events(case) if event.type == "context_compacted"]
    assert len(case.endpoint.compaction_requests()) == 1
    await accepted_sample(case, 3_000, 250)
    assert case.builder.context_window_status()["active_context_tokens"] == 3_250
    assert not case.builder.token_budget_enabled


@pytest.mark.asyncio
@pytest.mark.parametrize("tokens,started", [(176_799, False), (176_800, True), (244_799, True), (244_800, False)])
async def test_async_early_threshold_uses_raw_window_and_stops_at_exact_foreground_boundary(case_factory, tokens, started):
    case = case_factory(async_enabled=True)
    await accepted_sample(case, tokens - 500, 500)
    before = deepcopy(case.builder.export_snapshot()["history"])
    foreground_routes = dict(case.execution.llm._responses_turn_states)
    case.endpoint.compaction_release.clear()
    launch_background(case)
    assert (case.owner.current is not None) is started
    if started:
        assert await asyncio.to_thread(case.endpoint.compaction_started.wait, 5)
        assert len(case.owner.pending_tasks()) == 1
        assert case.endpoint.compaction_requests()[0]["turn_state"] == "foreground-route"
        case.endpoint.compaction_release.set()
        await asyncio.gather(*case.owner.pending_tasks())
        assert case.rollout.tokens_used() == 260_100
        assert case.execution.llm.has_compaction_route(case.metadata)
        assert case.execution.llm._responses_turn_states == foreground_routes
    assert case.builder.export_snapshot()["history"] == before
    assert case.run.model_execution is case.execution
    assert case.tool_context.model_execution is case.execution
    assert len(case.endpoint.compaction_requests()) == int(started)


@pytest.mark.asyncio
@pytest.mark.parametrize("tokens,started", [(129_999, False), (130_000, True), (180_000, False)])
async def test_async_threshold_follows_configured_resolved_window_before_applying_the_usable_share(case_factory, tokens, started):
    case = case_factory(options={"model_context_window": 200_000}, async_enabled=True)
    await accepted_sample(case, tokens - 500, 500)
    case.endpoint.compaction_release.clear()
    launch_background(case)
    assert (case.owner.current is not None) is started
    if started:
        assert await asyncio.to_thread(case.endpoint.compaction_started.wait, 5)
        case.endpoint.compaction_release.set()
        await asyncio.gather(*case.owner.pending_tasks())
    assert len(case.endpoint.compaction_requests()) == int(started)


@pytest.mark.asyncio
async def test_early_async_request_does_not_publish_a_foreground_run(case_factory):
    case = case_factory(async_enabled=True)
    await accepted_sample(case, 176_300, 500)
    session = SimpleNamespace(session_id="", conversation_repo=SimpleNamespace(_base_dir=case.workspace / "conversations"))
    manager = SessionRunManager(session)
    fence = None
    try:
        case.run.retain_background_model = lambda task: manager.retain_background_model_task("boundary-conversation", task)
        case.endpoint.compaction_release.clear()
        launch_background(case)
        assert await asyncio.to_thread(case.endpoint.compaction_started.wait, 5)
        assert not manager.run_tasks
        fence = manager.lifecycle_release_fence("boundary-conversation")
        assert fence is not None and not fence.done()
        case.endpoint.compaction_release.set()
        await asyncio.gather(*case.owner.pending_tasks())
        await fence
        assert not manager.run_tasks
    finally:
        case.endpoint.compaction_release.set()
        await manager.shutdown_notification_wakes()
        await manager.close_background_models("boundary-conversation")
        if fence is not None:
            await fence
        manager.close_durable_queue()


@pytest.mark.asyncio
@pytest.mark.parametrize("boundary", ["exact-limit", "token-budget-disabled-at-step", "async-ready"])
async def test_actual_query_compacts_before_admission_and_keeps_experimental_tools_off(case_factory, boundary):
    pending_change = boundary == "token-budget-disabled-at-step"
    background = boundary == "async-ready"
    case = case_factory(options={"features": {"token_budget": True}} if pending_change else None,
                        async_enabled=background)
    await accepted_sample(case, 176_300 if background else AUTO_LIMIT - 500, 500)
    if background:
        launch_background(case)
        await asyncio.gather(*case.owner.pending_tasks())
        assert case.owner.ready(case.builder, case.execution)
    case.endpoint.input_tokens, case.endpoint.output_tokens = 3_000, 250
    artifacts = ArtifactStore(storage_dir=case.workspace / "artifacts")
    registry = ToolRegistry()
    checker = PermissionChecker(case.config.permissions, case.workspace)
    session = AgentSession(llm=case.execution.llm, tool_registry=registry, artifact_store=artifacts,
        permission_checker=checker, agent_settings=case.config.agent, token_budget=case.config.token_budget,
        context_builder=case.builder, async_compaction=case.owner)
    owner = RunContext(model_execution=case.execution, user_shell={"name": "zsh", "path": "/bin/zsh"})
    if pending_change:
        updated = case_factory().config

        async def apply_pending_change():
            assert case.builder.token_budget_enabled
            owner.model_execution = replace(case.execution, config=updated)
            owner.apply_pending_turn_settings = None

        owner.apply_pending_turn_settings = apply_pending_change
    state = AgentState(user_message="Continue the accepted task", workspace_root=case.workspace,
        conversation_id="boundary-conversation")
    try:
        async with aclosing(QueryEngine().submit(QuerySubmission(user_message=state.user_message, session=session,
            state=state, runtime=AgentLoopSessionContext(session_id="boundary-session", workspace_root=case.workspace,
                permission_context=PermissionContext(mode="bypass"), run_context=owner)))) as stream:
            events = [event async for event in stream]
        assert state.terminal_status == "completed"
        assert sum(event.type == "context_compacted" for event in events) == 1
        assert len(case.endpoint.compaction_requests()) == 1
        [compact] = case.endpoint.compaction_requests()
        assert state.user_message not in str(compact["body"]["input"])
        assert str(case.endpoint.requests[-1]["body"]["input"]).count(state.user_message) == 1
        assert case.owner.current is None
        assert registry.get_tool("new_context") is None and registry.get_tool("get_context_remaining") is None
        assert case.builder.context_window_status()["active_context_tokens"] == 3_250
        assert not case.builder.token_budget_enabled
    finally:
        await session.aclose()
        artifacts.shutdown()
