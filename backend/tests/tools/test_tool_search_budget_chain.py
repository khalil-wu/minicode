from __future__ import annotations

import asyncio
from copy import deepcopy
import json

import pytest

from backend.agent import tool_result_persistence as persistence
from backend.agent.context import ContextBuilder
from backend.agent.state import AgentState
from backend.agent.tool_execution import store_result
from backend.artifact.store import ArtifactStore
from backend.config import LLMSettings, TokenBudget
from backend.llm.base import ToolCallEvent, StreamEventType
from backend.llm.openai_adapter import OpenAIAdapter
from backend.llm.responses_input import _responses_function_call_input_item, _responses_function_call_output_item
from backend.mcp.client import MCPToolDef
from backend.mcp.manager import MCPServerConfig, MCPServerManager
from backend.mcp.registry import MCPToolProxy
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.tools.base import ToolResult
from backend.tools.registry import ToolRegistry
from backend.tools.tool_search import ToolSearchTool
from backend.tools.toolsets import ToolsetPolicy


async def search_history(tmp_path, monkeypatch, *, freeze_prefix=False, count=6):
    monkeypatch.setattr(persistence, 'TOOL_RESULT_DATA_DIR', tmp_path / 'results')
    workspace = tmp_path / 'workspace'
    workspace.mkdir()
    registry = ToolRegistry()
    # This fixture exercises history limits after a large schema has been
    # admitted. The source ordinary MCP default is 5,000 bytes; explicitly
    # configure the server's 40,000-byte projection threshold for this case.
    manager = MCPServerManager(tmp_path / 'mcp-config.json', workspace_root=workspace, runtime_configs=())
    await manager.register_config(MCPServerConfig('budget-fixture', command='unused-history-fixture',
        tool_input_schema_max_bytes=40_000))
    tool = MCPToolProxy('budget-fixture', MCPToolDef('inspect_budget', 'Inspect budget records',
        input_schema={'type': 'object', 'properties': {'record': {'type': 'string', 'description': 's' * 37_000}},
                      'required': ['record'], 'additionalProperties': False}, annotations={'readOnlyHint': True}),
        None, manager=manager)
    assert tool.model_schema().mcp_input_schema_max_bytes == 40_000
    registry.register(tool)
    search = ToolSearchTool(registry)
    registry.register(search)
    state = AgentState(user_message='inspect records', conversation_id='budget-owner')
    builder = ContextBuilder(token_budget=TokenBudget(total=100_000, response_reserve=0), workspace_root=workspace)
    ctx = ToolExecutionContext(permission=PermissionContext(mode='bypass', conversation_id='budget-owner', workspace_root=workspace),
        conversation_id='budget-owner', workspace_root=workspace, tool_registry=registry,
        artifact_store=ArtifactStore(storage_dir=tmp_path / 'artifacts'),
        metadata={'_agent_state': state, '_toolset_policy': ToolsetPolicy(supports_search_tool=True)})
    builder.append_user(state.user_message)
    expected, originals = [], []
    for index in range(count):
        call = ToolCallEvent(id=f'search-{index}', name='tool_search', arguments={'query': 'inspect budget', 'limit': 1}, native_type='tool_search_call')
        builder.append_assistant_tool_calls([call])
        result = await search.execute(call.arguments, context=ctx)
        assert not result.is_error and 37_000 < len(result.content) < 40_000
        expected.append(deepcopy(result.tool_search_output))
        store_result(call, result, builder, state, tool_ctx=ctx, tool_registry=registry)
        originals.append(builder.export_snapshot()['history'][-1]['content'])
        if freeze_prefix and index == 4:
            # Model a sent prefix without appending a new runtime user boundary.
            builder._history_frozen_count = len(builder._history)
    return builder, state, expected, originals, tool.name


@pytest.mark.asyncio
@pytest.mark.parametrize('freeze_prefix', [False, True])
async def test_six_native_search_results_keep_schemas_and_pairing_after_budget_and_disk_reload(tmp_path, monkeypatch, freeze_prefix):
    builder, state, expected, originals, name = await search_history(tmp_path, monkeypatch, freeze_prefix=freeze_prefix)
    assert sum(map(len, originals[:5])) < 200_000 < sum(map(len, originals))
    assert state.loaded_deferred_tools == {name}
    snapshot = builder.export_snapshot()
    snapshot_path = tmp_path / 'cold-snapshot.json'
    snapshot_path.write_text(json.dumps(snapshot), encoding='utf-8')
    cold = ContextBuilder(token_budget=TokenBudget(total=100_000, response_reserve=0), workspace_root=tmp_path / 'workspace')
    cold.load_snapshot(json.loads(snapshot_path.read_text(encoding='utf-8')))
    for current in (builder, cold):
        results = [item for item in current._history if item.role == 'tool']
        calls = [call for item in current._history for call in item.tool_calls or []]
        assert len(results) == len(calls) == 6
        assert [item.content for item in results] == originals
        for index, (call, message) in enumerate(zip(calls, results)):
            assert _responses_function_call_input_item(call)['type'] == 'tool_search_call'
            assert _responses_function_call_output_item(message) == {'type': 'tool_search_output',
                'call_id': call.id, 'execution': 'client', 'status': 'completed', 'tools': expected[index]}
    assert not (tmp_path / 'results').exists()


@pytest.mark.asyncio
async def test_native_search_schemas_and_plain_text_have_separate_history_budgets(tmp_path, monkeypatch):
    builder, _, expected, originals, _ = await search_history(tmp_path, monkeypatch, count=5)
    assert sum(map(len, originals)) < 200_000
    assert [m.tool_search_output for m in builder._history if m.role == 'tool'] == expected
    call = ToolCallEvent(id='plain-failure', name='fixture', arguments={})
    builder.append_assistant_tool_calls([call])
    builder.append_tool_result(call.id, call.name, ToolResult(content='ordinary-text' * 3_500))
    assert 'ordinary-text' in builder._history[-1].content
    assert 'chars truncated' in builder._history[-1].content
    assert builder._history[-1].tool_search_output is None


def test_ordinary_text_uses_the_model_history_budget_without_externalizing(tmp_path, monkeypatch):
    monkeypatch.setattr(persistence, 'TOOL_RESULT_DATA_DIR', tmp_path / 'results')
    builder = ContextBuilder(token_budget=TokenBudget(total=100_000, response_reserve=0), workspace_root=tmp_path)
    builder.append_user('inspect')
    call = ToolCallEvent(id='plain-budget', name='fixture', arguments={})
    builder.append_assistant_tool_calls([call])
    content = 'FULL_RESULT_SENTINEL\n' * 1_000
    builder.append_tool_result(call.id, call.name, ToolResult(content=content), conversation_id='budget-owner', workspace_root=tmp_path)
    live = builder._history[-1].content
    assert 'FULL_RESULT_SENTINEL' in live and 'chars truncated' in live
    assert '<persisted-output>' not in live
    assert not (tmp_path / 'results').exists()


@pytest.mark.asyncio
async def test_real_responses_http_preserves_six_native_search_outputs_after_cold_reload(tmp_path, monkeypatch):
    builder, _, expected, _, _ = await search_history(tmp_path, monkeypatch)
    snapshot = tmp_path / 'wire-snapshot.json'
    snapshot.write_text(json.dumps(builder.export_snapshot()))
    cold = ContextBuilder(token_budget=TokenBudget(total=100_000, response_reserve=0))
    cold.load_snapshot(json.loads(snapshot.read_text()))
    requests, errors, writers = [], [], set()

    async def receive(reader, writer):
        writers.add(writer)
        try:
            headers = await reader.readuntil(b'\r\n\r\n')
            length = next(int(line.split(b':', 1)[1]) for line in headers.split(b'\r\n') if line.lower().startswith(b'content-length:'))
            raw = await reader.readexactly(length)
            index = len(requests)
            (tmp_path / f'request-{index}.headers').write_bytes(headers)
            (tmp_path / f'request-{index}.body').write_bytes(raw)
            requests.append(json.loads(raw))
            item = {'type': 'message', 'id': f'message-{index}', 'role': 'assistant', 'phase': 'final_answer',
                'content': [{'type': 'output_text', 'text': 'Fixture accepted.', 'annotations': []}]}
            event = {'type': 'response.completed', 'response': {'id': f'response-{index}', 'status': 'completed',
                'output': [item], 'output_text': 'Fixture accepted.', 'usage': {'input_tokens': 100, 'output_tokens': 2}}}
            payload = ('data: ' + json.dumps(event) + '\n\n').encode()
            writer.write(b'HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\nContent-Length: ' + str(len(payload)).encode() + b'\r\n\r\n' + payload)
            await writer.drain()
        except Exception as exc: errors.append(repr(exc))
        finally:
            writer.close()
            await writer.wait_closed()
            writers.discard(writer)

    server = await asyncio.start_server(receive, '127.0.0.1', 0)
    port = server.sockets[0].getsockname()[1]
    settings = LLMSettings(api_key='local-fixture', model='local-fixture', wire_api='responses',
        base_url=f'http://127.0.0.1:{port}/v1', responses_websocket=False, supports_search_tool=True, max_tokens=128)
    adapter = OpenAIAdapter(settings)
    try:
        for current in (builder, cold):
            events = [event async for event in adapter.stream_chat(current._history)]
            assert any(event.type == StreamEventType.DONE for event in events)
        assert not errors and len(requests) == 2
        for request in requests:
            calls = [item for item in request['input'] if item.get('type') == 'tool_search_call']
            outputs = [item for item in request['input'] if item.get('type') == 'tool_search_output']
            assert len(calls) == len(outputs) == 6
            assert not [item for item in request['input'] if item.get('type') == 'function_call_output']
            for index, (call, output) in enumerate(zip(calls, outputs)):
                assert output == {'type': 'tool_search_output', 'call_id': call['call_id'],
                    'execution': 'client', 'status': 'completed', 'tools': expected[index]}
    finally:
        await adapter.aclose()
        server.close()
        await server.wait_closed()
        for writer in list(writers):
            writer.close()
            await writer.wait_closed()
