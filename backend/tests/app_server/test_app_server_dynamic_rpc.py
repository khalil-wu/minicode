"""Real desktop Dynamic RPC and Responses replay from Codex 097a2c3a and 37103d7f."""
from __future__ import annotations

import asyncio
import json
import os
from pathlib import Path
import sys
from uuid import UUID

import pytest

from backend.tests.support.guardian_http_fixture import http_endpoint, send_sse
from backend.tests.app_server.test_app_server_dynamic_result_formats import ARGUMENTS, FROZEN_NATIVE_RESULTS, INVALID, SPEC
from backend.tests.app_server.test_app_server_message_phase import _isolate_settings_env, _write_phase_settings
from backend.tests.app_server.test_app_server_provider_permission_tool_chain import (
    _permission_server, _permission_socket, _provider_final, _provider_function_call,
)


@pytest.mark.asyncio
@pytest.mark.parametrize("experimental", [False, True])
async def test_thread_start_decodes_dynamic_tools_before_checking_client_capabilities(tmp_path, monkeypatch, experimental):
    from backend.app_server.service import AppServerService
    from backend.conversations.repository import ConversationRepository
    from backend.tests.app_server.test_app_server_prompt_and_shell_lifecycle import _PromptCapturingLLM, _RpcHarness

    _isolate_settings_env(monkeypatch, tmp_path)
    repo = ConversationRepository(tmp_path / "store")
    service = AppServerService(repository=repo, default_workspace=tmp_path, llm_factory=lambda _: _PromptCapturingLLM([]))
    rpc = _RpcHarness(service)
    try:
        await rpc.rpc(1, "initialize", {"clientInfo": {"name": "fixture", "version": "1"},
            "capabilities": {"experimentalApi": experimental}})
        await rpc.rpc(2, "initialized", {})
        function = {"type": "function", **SPEC}
        namespace = {"type": "namespace", "name": "fixtures", "description": "Examples", "tools": [function]}
        mixed = "dynamic tools must use either canonical or legacy format consistently"
        for index, (catalog, expected) in enumerate((
            ("bad", 'invalid type: string "bad", expected a sequence'),
            ([None], "invalid type: null, expected struct LegacyDynamicToolSpec"),
            ([[]], "invalid length 0, expected struct LegacyDynamicToolSpec with 6 elements"),
            ([SPEC, function], mixed), ([{**namespace, "tools": [SPEC]}], mixed),
            ([{**function, "namespace": None}], mixed), ([{**namespace, "tools": [None]}], mixed),
            ([{"type": "other"}], "unknown variant `other`, expected `function` or `namespace`"),
            ([{"type": 1}], "invalid type: number, expected variant identifier"),
            ([{}], "missing field `name`"), ([{"type": "function", "name": "x"}], "missing field `description`"),
            ([{"name": "x", "description": ""}], "missing field `inputSchema`"),
            ([{**SPEC, "namespace": 7}], "invalid type: number, expected a string"),
            ([{**function, "name": 7}], "invalid type: integer `7`, expected a string"),
            ([{**function, "deferLoading": None}], "invalid type: null, expected a boolean"),
            ([{**SPEC, "deferLoading": False, "exposeToContext": 1}], "invalid type: number, expected a boolean"),
            ([{"type": "namespace", "name": "x", "description": ""}], "missing field `tools`"),
            ([{**namespace, "tools": "bad"}], 'invalid type: string "bad", expected a sequence'),
            ([{**namespace, "tools": [namespace]}], "unknown variant `namespace`, expected `function`"),
        ), 3):
            reply = await rpc.rpc_raw(index, "thread/start", {"historyMode": "legacy", "dynamicTools": catalog})
            assert reply["error"] == {"code": -32600, "message": "Invalid request: " + expected}, catalog
        if not experimental:
            for index, catalog in enumerate(([], [function], [namespace], [SPEC], [{**function, "name": "mcp"}],
                    [{**function, "inputSchema": 1}], [function, function]), 30):
                reply = await rpc.rpc_raw(index, "thread/start", {"dynamicTools": catalog})
                assert reply["error"] == {"code": -32600,
                    "message": "thread/start.dynamicTools requires experimentalApi capability"}
            reply = await rpc.rpc_raw(40, "thread/start", {"historyMode": "legacy", "dynamicTools": [function]})
            assert reply["error"]["message"] == "thread/start.historyMode requires experimentalApi capability"
        assert not repo.list_conversations() and not (await rpc.rpc(41, "thread/loaded/list", {}))["data"]
        assert not any(e.get("method") == "thread/started" for e in rpc.transport.all_messages)
        tid = (await rpc.rpc(42, "thread/start", {"dynamicTools": None}))["thread"]["id"]
        assert "app_server_dynamic_tools" not in repo.get_conversation(tid).context_snapshot
        if experimental:
            assert (await rpc.rpc(43, "thread/start", {"dynamicTools": []}))["thread"]["id"] != tid
            saved = (await rpc.rpc(44, "thread/start", {"dynamicTools": [
                {**SPEC, "namespace": "fixtures", "namespaceDescription": "ignored", "exposeToContext": False},
                {**SPEC, "namespace": None, "deferLoading": False, "exposeToContext": False},
                ["fixtures", "later", "", {}, None, None],
            ]}))["thread"]["id"]
            assert repo.get_conversation(saved).context_snapshot["app_server_dynamic_tools"] == [
                {**SPEC, "namespace": "fixtures", "namespaceDescription": "", "deferLoading": True},
                {"name": "later", "description": "", "inputSchema": {}, "namespace": "fixtures", "namespaceDescription": ""},
                SPEC,
            ]
            saved = (await rpc.rpc(45, "thread/start", {"dynamicTools": [{**function, "expose_to_context": False}]}))["thread"]["id"]
            assert repo.get_conversation(saved).context_snapshot["app_server_dynamic_tools"] == [SPEC]
    finally:
        await rpc.close()
        await service.shutdown()


@pytest.mark.asyncio
async def test_invalid_dynamic_specs_do_not_create_a_thread_or_contact_the_provider(tmp_path, monkeypatch):
    from backend.app_server.service import AppServerService
    from backend.conversations.repository import ConversationRepository
    from backend.tests.app_server.test_app_server_prompt_and_shell_lifecycle import _RpcHarness
    from backend.tests.app_server.test_app_server_responses_metadata import _responses_socket

    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    repo = ConversationRepository(tmp_path / "store")
    function = {"type": "function", **SPEC}
    namespace = {"type": "namespace", "name": "fixtures", "description": "Examples", "tools": [function]}
    prefix = f"dynamic tool input schema is not supported for {SPEC['name']}: "
    async with _responses_socket(settings, workspace) as bodies:
        service = AppServerService(repository=repo, default_workspace=workspace)
        rpc = _RpcHarness(service)
        try:
            early = await rpc.rpc_raw(0, "thread/start", {"dynamicTools": [function]})
            assert early["error"] == {"code": -32600, "message": "Not initialized"}
            await rpc.init()
            for index, (catalog, expected) in enumerate((
                ([{**function, "name": " "}], "dynamic tool name must not be empty"),
                ([{**function, "name": "\tX\né⛳"}], r"dynamic tool name has leading/trailing whitespace: \tX\n\u{e9}\u{26f3}"),
                ([{**function, "name": "mcp__test"}], "dynamic tool name is reserved: mcp__test"),
                ([{**function, "name": "bad id"}], "dynamic tool name must match ^[a-zA-Z0-9_-]+$ to match Responses API: bad id"),
                ([{**function, "deferLoading": True}], f"deferred dynamic tool must include a namespace: {SPEC['name']}"),
                ([{**SPEC, "namespace": ""}], "dynamic tool namespace must not be empty"),
                ([{**namespace, "tools": []}], "dynamic tool namespace must contain at least one tool: fixtures"),
                ([{**namespace, "name": "web"}], "dynamic tool namespace collides with a reserved Responses API namespace: web"),
                ([{**namespace, "name": "web", "description": "x" * 1025}],
                 "dynamic tool namespace description must be at most 1024 characters"),
                ([function, function], f"duplicate dynamic tool name: {SPEC['name']}"),
                ([namespace, namespace], "duplicate dynamic tool namespace: fixtures"),
                ([{**namespace, "tools": [function, function]}], f"duplicate dynamic tool name in namespace fixtures: {SPEC['name']}"),
                ([{**function, "inputSchema": None}], prefix + "invalid type: null, expected struct JsonSchema"),
                ([{**function, "inputSchema": 123}], prefix + "invalid type: number, expected struct JsonSchema"),
                ([{**function, "inputSchema": {"type": "null"}}], prefix + "tool input schema must not be a singleton null type"),
                ([{**SPEC, "inputSchema": {"properties": "private_schema_text"}}], prefix + "invalid type: string, expected a map"),
                ([{**namespace, "tools": [{**function, "inputSchema": {"required": [5]}}]}],
                 prefix + "invalid type: number, expected a string"),
            ), 2):
                reply = await rpc.rpc_raw(index, "thread/start", {"cwd": str(workspace), "modelProvider": "phase_fixture",
                    "dynamicTools": catalog})
                assert reply["error"] == {"code": -32600, "message": expected}, catalog
            assert not repo.list_conversations() and not (await rpc.rpc(30, "thread/loaded/list", {}))["data"]
            assert not any(e.get("method") == "thread/started" for e in rpc.transport.all_messages)
            assert "private_schema_text" not in str(rpc.transport.all_messages)
        finally:
            await rpc.close()
            await service.shutdown()
        assert not bodies


@pytest.mark.asyncio
@pytest.mark.parametrize("model", ["gpt-5.4", "gpt-5.5"])
async def test_dynamic_schema_projection_preserves_saved_catalog_across_prewarm_and_restart(tmp_path, monkeypatch, model):
    from backend.conversations.repository import ConversationRepository
    from backend.tests.app_server.test_app_server_message_phase import _desktop_socket
    from backend.tests.app_server.test_app_server_responses_metadata import _responses_socket
    from backend.tests.app_server.test_app_server_websocket_retry import _run_turn

    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace, store = tmp_path / "workspace", tmp_path / "store"
    workspace.mkdir()
    raw = {"properties": {"kind": {"const": "ok"}, "state": True, "count": {"minimum": 5},
        "choice": {"description": "ignored"}, "tag": {"$ref": "#/$defs/tag"}}, "required": ["kind"],
        "additionalProperties": False, "$defs": {"tag": {"type": "string", "format": "date"}, "unused": {"type": "array"}}}
    expected = {"type": "object", "properties": {"kind": {"type": "string", "enum": ["ok"]},
        "state": {"type": "string"}, "count": {"type": "number"}, "choice": {}, "tag": {"$ref": "#/$defs/tag"}},
        "required": ["kind"], "additionalProperties": False, "$defs": {"tag": {"type": "string"}}}
    big = {"type": "object", "description": "x" * 6000,
        "properties": {"status": {"type": "string", "description": "old"}}}

    def function(name, schema):
        return {"type": "function", "name": name, "description": "Example", "inputSchema": schema}

    catalog = [function("audit_empty", {}), function("audit_bool", False), function("audit_big", big),
        {"type": "namespace", "name": "audit_sample", "description": " Demo ", "tools": [
            function("read", raw), {**function("slow", raw), "deferLoading": True},
        ]}]
    async with _responses_socket(settings, workspace) as bodies:
        async with _desktop_socket(workspace, store) as (rpc, receive, _):
            tid = (await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture", model=model,
                             dynamicTools=catalog))["thread"]["id"]
            assert (await _run_turn(rpc, receive, tid))["status"] == "completed"
        async with _desktop_socket(workspace, store) as (rpc, receive, _):
            assert (await rpc("thread/resume", threadId=tid))["thread"]["id"] == tid
            assert (await _run_turn(rpc, receive, tid, "After restart."))["status"] == "completed"
    assert [b.get("generate") is False for b in bodies] == [True, False, True, False]
    for body in bodies:
        tools = {tool["name"]: tool for tool in body["tools"] if tool.get("name", "").startswith("audit_")}
        assert tools["audit_empty"]["parameters"] == {}
        assert tools["audit_bool"]["parameters"] == {"type": "string"}
        assert tools["audit_big"]["parameters"] == {"type": "object", "properties": {"status": {"type": "string"}}}
        assert tools["audit_sample"] == {"type": "namespace", "name": "audit_sample", "description": " Demo ",
            "tools": [{"type": "function", "name": "read", "description": "Example", "strict": False, "parameters": expected}]}
    snapshot = ConversationRepository(store).get_conversation(tid).context_snapshot["app_server_dynamic_tools"]
    assert [t["inputSchema"] for t in snapshot] == [{}, False, big, raw, raw]
    assert snapshot[-1]["deferLoading"] is True and snapshot[-1]["namespaceDescription"] == " Demo "


def _provider_tool_item(index, item):
    response = {"id": f"resp{index}", "status": "completed", "output": [item],
                "usage": {"input_tokens": 52, "output_tokens": 10, "total_tokens": 62}}
    return [
        {"type": "response.created", "response": {**response, "status": "in_progress", "output": []}},
        {"type": "response.output_item.added", "output_index": 0, "item": {**item, "status": "in_progress"}},
        {"type": "response.output_item.done", "output_index": 0, "item": item},
        {"type": "response.completed", "response": response},
    ]


async def _cold_resume_dynamic_thread(settings, workspace, store, tid, expected_items):
    # Restart the app server without live thread, tool or provider caches.
    process = await asyncio.create_subprocess_exec(
        sys.executable, "-B", "-c",
        "import asyncio, json, sys; from pathlib import Path; "
        "from backend.tests.app_server.test_app_server_dynamic_rpc import _resume_dynamic_thread; "
        "asyncio.run(_resume_dynamic_thread(Path(sys.argv[1]), Path(sys.argv[2]), "
        "sys.argv[3], json.loads(sys.argv[4])))",
        str(workspace), str(store), tid, json.dumps(expected_items), cwd=Path(__file__).resolve().parents[3],
        env={**os.environ, "MINICODE_STATE_ROOT": str(settings.parent)},
    )
    try:
        assert await asyncio.wait_for(process.wait(), timeout=30) == 0
    finally:
        if process.returncode is None:
            process.kill()
            await process.wait()


async def _resume_dynamic_thread(workspace, store, tid, expected_items=None):
    async with _permission_socket(workspace, store) as (rpc, receive, _, _):
        resumed = await rpc("thread/resume", threadId=tid)
        if expected_items is not None:
            assert [item for turn in resumed["thread"]["turns"] for item in turn["items"]
                    if item.get("type") in {"dynamicToolCall", "sleep"}] == expected_items
        await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": "Continue."}])
        while (end := await receive()).get("method") != "turn/completed":
            assert end.get("method") != "item/tool/call"
        assert end["params"]["turn"]["status"] == "completed"


@pytest.mark.asyncio
@pytest.mark.parametrize("invoke_id, interrupt", [("invoke1", False), ("search1", False), ("search1", True)])
async def test_dynamic_search_indexes_parameter_text_and_keeps_result_deferred_across_restart(
    tmp_path, monkeypatch, invoke_id, interrupt,
):
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace, store = tmp_path / "workspace", tmp_path / "store"
    workspace.mkdir()
    schema = {"properties": {"term": {"type": "string", "description": "zebraline"}}}
    catalog = [{"type": "namespace", "name": "sample", "description": " Demo ", "tools": [
        {"type": "function", "name": "slow", "description": "Query records", "inputSchema": schema, "deferLoading": True},
    ]}, {"type": "function", "name": "sample__slow", "description": "Independent function", "inputSchema": {}}]

    async def respond(request, _, writer):
        if request.index == 1:
            frames = _provider_tool_item(1, {"type": "tool_search_call", "id": "ts1", "call_id": "search1",
                "execution": "client", "status": "completed", "arguments": {"query": "zebraline", "limit": 1}})
        elif request.index == 2:
            frames = _provider_tool_item(2, {"type": "function_call", "id": "fn1", "call_id": invoke_id,
                "status": "completed", "namespace": "sample", "name": "slow", "arguments": "{}"})
        else:
            frames = _provider_final(f"resp{request.index}", "Done.")
        await send_sse(writer, frames)

    async with http_endpoint(respond) as endpoint:
        _write_phase_settings(settings, workspace, endpoint)
        async with _permission_socket(workspace, store) as (rpc, receive, answer, events):
            tid = (await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture", model="gpt-5.5",
                             dynamicTools=catalog))["thread"]["id"]
            turn = (await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": "Find the tool."}]))["turn"]
            while (call := await receive()).get("method") != "item/tool/call":
                assert call.get("method") != "turn/completed"
            assert (call["params"]["namespace"], call["params"]["tool"]) == ("sample", "slow")
            cancelled = None
            if interrupt:
                await rpc("turn/interrupt", threadId=tid, turnId=turn["id"])
            else:
                await answer(call, {"success": True, "contentItems": [{"type": "inputText", "text": "Received."}]})
            while not (ends := [event for event in events if event.get("method") == "turn/completed"]):
                await receive()
            [end] = ends
            assert end["params"]["turn"]["status"] == ("interrupted" if interrupt else "completed")
            if interrupt:
                [cancelled] = [event["params"]["item"] for event in events if event.get("method") == "item/completed"
                               and event["params"]["item"]["type"] == "dynamicToolCall"]
                assert cancelled["id"] == invoke_id and cancelled["status"] == "failed"
                await answer(call, {"success": True, "contentItems": [{"type": "inputText", "text": "LATE_RESULT"}]})
                # Round-trip the same socket before shutdown so the late reply reaches the server.
                assert tid in (await rpc("thread/loaded/list"))["data"]
                assert "LATE_RESULT" not in json.dumps(events)
        if invoke_id == "search1":
            await _cold_resume_dynamic_thread(settings, workspace, store, tid, [cancelled] if interrupt else None)
        else:
            await _resume_dynamic_thread(workspace, store, tid)
    assert len(endpoint.requests) == (3 if interrupt else 4)
    for request in endpoint.requests:
        body = request.body
        assert any(t["type"] == "tool_search" for t in body["tools"])
        assert all(t.get("name") != "sample" for t in body["tools"])
        assert any(t.get("name") == "sample__slow" for t in body["tools"])
        if request.index > 1:
            [discovery] = [item for item in body["input"] if item.get("type") == "tool_search_output"]
            assert discovery["call_id"] == "search1"
            assert discovery["tools"] == [{"type": "namespace", "name": "sample", "description": " Demo ", "tools": [
                {"type": "function", "name": "slow", "description": "Query records", "strict": False,
                 "parameters": {"type": "object", **schema}, "defer_loading": True}]}]
        if request.index > 2:
            assert [item["type"] for item in body["input"] if item.get("call_id") in {"search1", invoke_id}] == [
                "tool_search_call", "tool_search_output", "function_call", "function_call_output",
            ]
            [result] = [i for i in body["input"] if i.get("type") == "function_call_output" and i["call_id"] == invoke_id]
            if interrupt:
                assert result["output"] == "dynamic tool call was cancelled before receiving a response"
                assert "LATE_RESULT" not in json.dumps(body["input"])
            else:
                assert "Received." in str(result["output"])


@pytest.mark.asyncio
@pytest.mark.parametrize("reverse", [False, True])
async def test_dynamic_names_preserve_each_namespace_split_through_execution_and_replay(tmp_path, monkeypatch, reverse):
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace, store = tmp_path / "workspace", tmp_path / "store"
    workspace.mkdir()
    names = [(None, "sample__group__read"), ("sample", "group__read"), ("sample__group", "read")]
    catalog = []
    for namespace, name in names:
        function = {"type": "function", "name": name, "description": name, "inputSchema": {}}
        catalog.append({"type": "namespace", "name": namespace, "description": " Demo ", "tools": [function]}
                       if namespace else function)
    if reverse:
        catalog.reverse()

    async def respond(request, _, writer):
        if request.index <= len(names):
            namespace, name = names[request.index - 1]
            frames = _provider_tool_item(request.index, {"type": "function_call", "id": f"fn{request.index}",
                "call_id": f"call{request.index}", "status": "completed", "name": name, "arguments": "{}",
                **({"namespace": namespace} if namespace else {})})
        else:
            frames = _provider_final(f"resp{request.index}", "Done.")
        await send_sse(writer, frames)

    async with http_endpoint(respond) as endpoint:
        _write_phase_settings(settings, workspace, endpoint)
        config = json.loads(settings.read_text())
        config["agent"]["max_iterations"] = 4
        settings.write_text(json.dumps(config))
        async with _permission_socket(workspace, store) as (rpc, receive, answer, events):
            tid = (await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture", model="gpt-5.5",
                             dynamicTools=catalog))["thread"]["id"]
            await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": "Call all three tools."}])
            for namespace, name in names:
                while (call := await receive()).get("method") != "item/tool/call":
                    assert call.get("method") != "turn/completed"
                assert (call["params"].get("namespace"), call["params"]["tool"]) == (namespace, name)
                await answer(call, {"success": True, "contentItems": [{"type": "inputText", "text": f"handled {name}"}]})
            while (end := await receive()).get("method") != "turn/completed":
                pass
            assert end["params"]["turn"]["status"] == "completed"
            for method in ("item/started", "item/completed"):
                items = [e["params"]["item"] for e in events if e.get("method") == method
                         and e["params"]["item"]["type"] == "dynamicToolCall"]
                assert [(i.get("namespace"), i["tool"]) for i in items] == names
        async with _permission_socket(workspace, store) as (rpc, receive, _, _):
            [turn] = (await rpc("thread/resume", threadId=tid))["thread"]["turns"]
            assert [i for i in turn["items"] if i["type"] == "dynamicToolCall"] == items
            await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": "Continue."}])
            while (end := await receive()).get("method") != "turn/completed":
                pass
            assert end["params"]["turn"]["status"] == "completed"
    assert len(endpoint.requests) == 5
    for request in endpoint.requests:
        tools = {tool["name"]: tool for tool in request.body["tools"] if tool.get("name", "").startswith("sample")}
        assert set(tools) == {"sample__group__read", "sample", "sample__group"}
        assert tools["sample__group__read"]["type"] == "function"
        assert tools["sample"]["tools"][0]["name"] == "group__read"
        assert tools["sample__group"]["tools"][0]["name"] == "read"
        inputs = request.body["input"]
        assert [(i.get("namespace"), i["name"]) for i in inputs if i.get("type") == "function_call"] == names[:request.index - 1]
        outputs = [i["output"] for i in inputs if i.get("type") == "function_call_output"]
        for (_, name), output in zip(names[:request.index - 1], outputs, strict=True):
            assert f"handled {name}" in str(output)


@pytest.mark.asyncio
async def test_missing_top_level_name_does_not_call_the_namespaced_tool_or_emit_a_dynamic_item(tmp_path, monkeypatch):
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace, store = tmp_path / "workspace", tmp_path / "store"
    workspace.mkdir()
    catalog = [{**SPEC, "name": "read", "namespace": "sample"},
               {**SPEC, "name": "shell_command"}, {**SPEC, "name": "exec_command"}]

    async def respond(request, _, writer):
        if request.index == 1:
            frames = _provider_function_call("resp1", "fn1", "call1", "sample__read", {})
        else:
            frames = _provider_final("resp2", "Done.")
        await send_sse(writer, frames)

    async with http_endpoint(respond) as endpoint:
        _write_phase_settings(settings, workspace, endpoint)
        async with _permission_socket(workspace, store) as (rpc, receive, _, events):
            tid = (await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture", model="gpt-5.5",
                             dynamicTools=catalog))["thread"]["id"]
            await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": "Try the missing tool."}])
            while (end := await receive()).get("method") != "turn/completed":
                assert end.get("method") != "item/tool/call"
            assert end["params"]["turn"]["status"] == "completed"
            assert not any(e.get("params", {}).get("item", {}).get("type") == "dynamicToolCall" for e in events)
        async with _permission_socket(workspace, store) as (rpc, _, _, _):
            [turn] = (await rpc("thread/resume", threadId=tid))["thread"]["turns"]
            assert not any(i["type"] == "dynamicToolCall" for i in turn["items"])
    first, final = [r.body for r in endpoint.requests]
    assert any(t.get("name") == "sample" for t in first["tools"])
    assert not any(t.get("name") in {"shell_command", "exec_command"} and t["description"] == SPEC["description"]
                   for t in first["tools"])
    [result] = [i for i in final["input"] if i.get("type") == "function_call_output"]
    assert result["output"] == "unsupported call: sample__read"


@pytest.mark.asyncio
@pytest.mark.parametrize("top,leaf,builtin", [
    (True, False, False), (True, True, False), (True, False, True), (True, True, True), (False, False, True),
])
async def test_builtin_and_dynamic_clock_calls_dispatch_by_native_pair(tmp_path, monkeypatch, top, leaf, builtin):
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace, store = tmp_path / "workspace", tmp_path / "store"
    workspace.mkdir()
    catalog = []
    if top:
        catalog.append({"name": "clock__sleep", "description": "Top-level sleep", "inputSchema": {}})
    if leaf:
        catalog.append({"namespace": "clock", "name": "sleep", "description": "External sleep", "inputSchema": {}})
    names = [(None, "clock__sleep"), ("clock", "sleep")]
    expected = ([names[0]] if top else []) + ([names[1]] if leaf and not builtin else [])

    async def respond(request, _, writer):
        if request.index <= len(names):
            namespace, name = names[request.index - 1]
            frames = _provider_tool_item(request.index, {"type": "function_call", "id": f"fn{request.index}",
                "status": "completed", "call_id": f"call{request.index}", "name": name,
                "arguments": '{"duration_ms":1}' if namespace else "{}", **({"namespace": namespace} if namespace else {})})
        else:
            frames = _provider_final(f"resp{request.index}", "Done.")
        await send_sse(writer, frames)

    async with http_endpoint(respond) as endpoint:
        _write_phase_settings(settings, workspace, endpoint)
        config = json.loads(settings.read_text())
        if builtin:
            config["features"]["sleep_tool"] = {"mode": "always_on"}
        settings.write_text(json.dumps(config))
        async with _permission_socket(workspace, store) as (rpc, receive, answer, events):
            tid = (await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture", model="gpt-5.5",
                             dynamicTools=catalog))["thread"]["id"]
            await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": "Call both names."}])
            handled = []
            while (e := await receive()).get("method") != "turn/completed":
                if e.get("method") == "item/tool/call":
                    handled.append((e["params"].get("namespace"), e["params"]["tool"]))
                    await answer(e, {"success": True, "contentItems": [{"type": "inputText", "text": "handled"}]})
            assert e["params"]["turn"]["status"] == "completed"
            assert handled == expected
            for method in ("item/started", "item/completed"):
                items = [e["params"]["item"] for e in events if e.get("method") == method
                         and e["params"]["item"]["id"] in {"call1", "call2"}]
                assert [i["type"] for i in items] == ["dynamicToolCall"] * len(expected) + (["sleep"] if builtin else [])
                assert [(i.get("namespace"), i["tool"]) for i in items if i["type"] == "dynamicToolCall"] == expected
        async with _permission_socket(workspace, store) as (rpc, receive, _, _):
            [turn] = (await rpc("thread/resume", threadId=tid))["thread"]["turns"]
            assert [i for i in turn["items"] if i["id"] in {"call1", "call2"}] == items
            await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": "Continue."}])
            while (end := await receive()).get("method") != "turn/completed":
                pass
            assert end["params"]["turn"]["status"] == "completed"
    assert len(endpoint.requests) == 4
    for request in endpoint.requests:
        tools = request.body["tools"]
        assert [t["description"] for t in tools if t.get("name") == "clock__sleep"] == (["Top-level sleep"] if top else [])
        sleeps = [fn for t in tools if t.get("name") == "clock" for fn in t["tools"] if fn["name"] == "sleep"]
        assert len(sleeps) == int(builtin or leaf)
        if sleeps:
            assert sleeps[0]["description"].startswith("Pause execution" if builtin else "External sleep")
        if request.index >= 3:
            inputs = request.body["input"]
            assert [(i.get("namespace"), i["name"]) for i in inputs if i.get("type") == "function_call"] == names
            first, second = [i["output"] for i in inputs if i.get("type") == "function_call_output"]
            assert first == ("handled" if top else "unsupported call: clock__sleep")
            if builtin:
                assert second.endswith(" seconds\nSleep completed.")
            else:
                assert second == ("handled" if leaf else "unsupported call: clocksleep")


@pytest.mark.asyncio
@pytest.mark.parametrize("durations", [
    pytest.param((None, 1), id="dynamic-sleep"),
    pytest.param((1, None), id="sleep-dynamic"),
    pytest.param((1, 2), id="sleep-sleep"),
])
@pytest.mark.parametrize("same_turn", [False, True])
async def test_reused_clock_call_id_survives_cold_resume(tmp_path, monkeypatch, durations, same_turn):
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace, store = tmp_path / "workspace", tmp_path / "store"
    workspace.mkdir()
    calls = [
        {"name": "clock__sleep", "arguments": "{}"} if duration is None else
        {"namespace": "clock", "name": "sleep", "arguments": json.dumps({"duration_ms": duration})}
        for duration in durations
    ]
    requests = {1: calls[0], 2 if same_turn else 3: calls[1]}

    async def respond(request, _, writer):
        if request.index in requests:
            frames = _provider_tool_item(request.index, {"type": "function_call", "id": f"fn{request.index}",
                "status": "completed", "call_id": "shared", **requests[request.index]})
        else:
            frames = _provider_final(f"resp{request.index}", "Done.")
        await send_sse(writer, frames)

    async with http_endpoint(respond) as endpoint:
        _write_phase_settings(settings, workspace, endpoint)
        config = json.loads(settings.read_text())
        config["features"]["sleep_tool"] = {"mode": "always_on"}
        settings.write_text(json.dumps(config))
        async with _permission_socket(workspace, store) as (rpc, receive, answer, events):
            catalog = [{"name": "clock__sleep", "description": "Top-level sleep", "inputSchema": {}}]
            tid = (await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture", model="gpt-5.5",
                             dynamicTools=catalog))["thread"]["id"]
            for prompt in (["Call both names."] if same_turn else [call["name"] for call in calls]):
                await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": prompt}])
                while (e := await receive()).get("method") != "turn/completed":
                    if e.get("method") == "item/tool/call":
                        assert e["params"]["tool"] == "clock__sleep"
                        assert same_turn or prompt == "clock__sleep"
                        await answer(e, {"success": True, "contentItems": [{"type": "inputText", "text": "handled"}]})
                assert e["params"]["turn"]["status"] == "completed"
            items = [e["params"]["item"] for e in events if e.get("method") == "item/completed"
                     and e["params"]["item"]["id"] == "shared"]
            assert sum(e.get("method") == "item/tool/call" for e in events) == durations.count(None)
            assert [i["type"] for i in items] == ["sleep" if "namespace" in c else "dynamicToolCall" for c in calls]
            starts = [e["params"]["item"] for e in events if e.get("method") == "item/started"
                      and e["params"]["item"]["id"] == "shared"]
            assert [(i["type"], i["startedAtMs"]) for i in starts] == [(i["type"], i["startedAtMs"]) for i in items]
            for lifecycle in (starts, items):
                assert [i["durationMs"] for i in lifecycle if i["type"] == "sleep"] == [
                    duration for duration in durations if duration is not None
                ]
            assert items[1]["startedAtMs"] >= items[0]["completedAtMs"]
            # thread_history.rs:1903–1928,1954–1963 upserts the latest payload in
            # the original position, retaining the first recorded lifecycle times.
            expected = [{**items[1], "startedAtMs": items[0]["startedAtMs"],
                         "completedAtMs": items[0]["completedAtMs"]}] if same_turn else items
            listed = (await rpc("thread/items/list", threadId=tid))["data"]
            shared = [row for row in listed if row["item"]["id"] == "shared"]
            assert [row["item"] for row in shared] == expected
            assert [(row["startedAtMs"], row["completedAtMs"]) for row in shared] == [
                (item["startedAtMs"], item["completedAtMs"]) for item in expected
            ]
        await _cold_resume_dynamic_thread(settings, workspace, store, tid, expected)
    assert len(endpoint.requests) == (4 if same_turn else 5)
    for request in endpoint.requests[-2:]:
        replay = [i for i in request.body["input"] if i.get("call_id") == "shared"]
        assert [i["type"] for i in replay] == ["function_call", "function_call_output"] * 2
        assert [(i.get("namespace"), i["name"]) for i in replay[::2]] == [
            (call.get("namespace"), call["name"]) for call in calls
        ]
        assert [json.loads(i["arguments"]) for i in replay[::2]] == [json.loads(call["arguments"]) for call in calls]
        for duration, result in zip(durations, replay[1::2], strict=True):
            if duration is None:
                assert result["output"] == "handled"
            else:
                assert result["output"].endswith(" seconds\nSleep completed.")


@pytest.mark.asyncio
@pytest.mark.parametrize("duration", [1, 0])
async def test_builtin_sleep_owns_its_item_and_restores_the_requested_duration(tmp_path, monkeypatch, duration):
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace, store = tmp_path / "workspace", tmp_path / "store"
    workspace.mkdir()

    async def respond(request, _, writer):
        if request.index == 1:
            frames = _provider_tool_item(1, {"type": "function_call", "id": "fn1", "call_id": "call1",
                "status": "completed", "namespace": "clock", "name": "sleep",
                "arguments": json.dumps({"duration_ms": duration})})
        else:
            frames = _provider_final("resp2", "Done.")
        await send_sse(writer, frames)

    async with http_endpoint(respond) as endpoint:
        _write_phase_settings(settings, workspace, endpoint)
        config = json.loads(settings.read_text())
        config["features"]["sleep_tool"] = {"mode": "always_on"}
        settings.write_text(json.dumps(config))
        async with _permission_socket(workspace, store) as (rpc, receive, _, events):
            tid = (await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture", model="gpt-5.5"))["thread"]["id"]
            await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": "Sleep briefly."}])
            while (end := await receive()).get("method") != "turn/completed":
                assert end.get("method") != "item/tool/call"
            assert end["params"]["turn"]["status"] == "completed"
            lifecycle = [e for e in events if e.get("method") in {"item/started", "item/completed"}
                         and e["params"]["item"]["id"] == "call1"]
            if duration:
                assert [e["method"] for e in lifecycle] == ["item/started", "item/completed"]
                start, completion = (e["params"] for e in lifecycle)
                assert start["item"] == {"type": "sleep", "id": "call1", "durationMs": duration,
                    "startedAtMs": start["startedAtMs"], "completedAtMs": None}
                assert completion["item"] == {**start["item"], "completedAtMs": completion["completedAtMs"]}
                assert completion["completedAtMs"] >= start["startedAtMs"] > 0
                assert completion["contentTokenCount"] is None
            else:
                assert lifecycle == []
        async with _permission_socket(workspace, store) as (rpc, _, _, _):
            [turn] = (await rpc("thread/resume", threadId=tid))["thread"]["turns"]
            assert [i for i in turn["items"] if i["id"] == "call1"] == ([completion["item"]] if duration else [])
            listed = (await rpc("thread/items/list", threadId=tid))["data"]
            if duration:
                [entry] = [row for row in listed if row["item"]["id"] == "call1"]
                assert entry["item"] == completion["item"]
                assert entry["startedAtMs"] == start["startedAtMs"]
                assert entry["completedAtMs"] == completion["completedAtMs"]

    first, final = (req.body for req in endpoint.requests)
    [clock] = [t for t in first["tools"] if t.get("name") == "clock"]
    [sleep] = [t for t in clock["tools"] if t["name"] == "sleep"]
    assert sleep["description"] == ("Pause execution for a specified duration. The sleep ends early when new input "
                                    "arrives for the active turn. Returns the elapsed wall-clock time.")
    assert sleep["parameters"]["properties"]["duration_ms"] == {"type": "number",
        "description": "How long to sleep in milliseconds. Must be between 1 and 43200000."}
    [result] = [i for i in final["input"] if i.get("type") == "function_call_output"]
    if duration:
        assert result["output"].endswith(" seconds\nSleep completed.")
    else:
        assert "duration_ms" in result["output"]


@pytest.mark.asyncio
async def test_unrenderable_historical_schema_is_skipped_without_rewriting_the_snapshot(tmp_path, monkeypatch):
    from backend.conversations.repository import ConversationRepository
    from backend.tests.app_server.test_app_server_message_phase import _desktop_socket
    from backend.tests.app_server.test_app_server_responses_metadata import _responses_socket
    from backend.tests.app_server.test_app_server_websocket_retry import _run_turn

    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace, store = tmp_path / "workspace", tmp_path / "store"
    workspace.mkdir()
    catalog = [{**SPEC, "name": "unrenderable", "inputSchema": {"type": "null"}}, SPEC]
    async with _responses_socket(settings, workspace) as bodies:
        async with _desktop_socket(workspace, store) as (rpc, receive, _):
            tid = (await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture"))["thread"]["id"]
            assert (await _run_turn(rpc, receive, tid))["status"] == "completed"
        repository = ConversationRepository(store)
        repository.update_thread_overrides(tid, app_server_dynamic_tools=catalog)
        async with _desktop_socket(workspace, store) as (rpc, receive, _):
            assert (await rpc("thread/resume", threadId=tid))["thread"]["id"] == tid
            assert (await _run_turn(rpc, receive, tid, "After restart."))["status"] == "completed"
        assert [b.get("generate") is False for b in bodies] == [True, False, True, False]
        for body in bodies[2:]:
            names = [tool.get("name") for tool in body["tools"]]
            assert names.count(SPEC["name"]) == 1 and "unrenderable" not in names
        assert repository.get_conversation(tid).context_snapshot["app_server_dynamic_tools"] == catalog


@pytest.mark.asyncio
async def test_rejoined_clients_share_one_dynamic_response_and_one_durable_output(tmp_path, monkeypatch):
    # Desktop 26.1218.51550: the standalone WebSocket listener keeps one
    # pending server request across subscribers, even after the sender left.
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace, store = tmp_path / "workspace", tmp_path / "store"
    workspace.mkdir()

    async def respond(request, _, writer):
        frames = (_provider_function_call("resp1", "fc1", "one_call", SPEC["name"], ARGUMENTS)
                  if request.index == 1 else _provider_final(f"resp{request.index}", "Done."))
        usage = frames[-1]["response"]["usage"]
        usage["total_tokens"] = usage["input_tokens"] + usage["output_tokens"]
        await send_sse(writer, frames)

    async def rejoin(peer):
        rpc, receive, _, events = peer
        [live] = (await rpc("thread/resume", threadId=tid))["thread"]["turns"]
        assert [i for i in live["items"] if i["type"] == "dynamicToolCall"] == [started]
        assert not any(e.get("method") == "item/tool/call" for e in events)
        while (request := await receive()).get("method") != "item/tool/call":
            assert request.get("method") != "turn/completed"
        assert request == original

    async with http_endpoint(respond) as endpoint:
        _write_phase_settings(settings, workspace, endpoint)
        async with _permission_server(workspace, store) as connect_client:
            async with connect_client() as (rpc, receive, _, events):
                tid = (await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture",
                                 dynamicTools=[SPEC]))["thread"]["id"]
                await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": "Call once."}])
                while (original := await receive()).get("method") != "item/tool/call":
                    assert original.get("method") != "turn/completed"
                assert original["params"]["arguments"] == ARGUMENTS
                [started] = [e["params"]["item"] for e in events if e.get("method") == "item/started"
                             and e["params"]["item"]["type"] == "dynamicToolCall"]
            async with connect_client() as first, connect_client() as second:
                await rejoin(first)
                await rejoin(second)
                _, receive, answer, events = first
                await answer(original, {"success": True, "contentItems": [{"type": "inputText", "text": "ACK-1"}]})
                while (end := await receive()).get("method") != "turn/completed":
                    pass
                assert end["params"]["turn"]["status"] == "completed"
                [completed] = [e["params"]["item"] for e in events if e.get("method") == "item/completed"
                               and e["params"]["item"]["type"] == "dynamicToolCall"]
                assert completed["id"] == started["id"] == "one_call"
                assert completed["contentItems"] == [{"type": "inputText", "text": "ACK-1"}]
                _, _, late_answer, _ = second
                await late_answer(original, {"success": True, "contentItems": [{"type": "inputText", "text": "STALE-2"}]})
                for rpc, _, _, events in (second, first):
                    [saved] = (await rpc("thread/resume", threadId=tid))["thread"]["turns"]
                    assert [i for i in saved["items"] if i["type"] == "dynamicToolCall"] == [completed]
                    await rpc("thread/read", threadId=tid)
                    assert [e for e in events if e.get("method") == "item/tool/call"] == [original]
                    assert not any(e.get("method") == "item/started" and e["params"]["item"]["type"] == "dynamicToolCall"
                                   for e in events)
                    assert [e["params"]["item"] for e in events if e.get("method") == "item/completed"
                            and e["params"]["item"]["type"] == "dynamicToolCall"] == [completed]
        await _cold_resume_dynamic_thread(settings, workspace, store, tid, [completed])
    assert len(endpoint.requests) == 3
    for request in endpoint.requests[1:]:
        [call, result] = [i for i in request.body["input"] if i.get("call_id") == "one_call"]
        assert call["type"] == "function_call"
        assert result["type"] == "function_call_output" and result["output"] == "ACK-1"


@pytest.mark.asyncio
async def test_rejoining_during_a_tool_call_keeps_the_live_and_durable_catalog(tmp_path, monkeypatch):
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace, store = tmp_path / "workspace", tmp_path / "store"
    workspace.mkdir()

    async def respond(request, _, writer):
        frames = (_provider_function_call("resp1", "fc_echo", "call_echo", SPEC["name"], ARGUMENTS)
                  if request.index == 1 else _provider_final(f"resp{request.index}", "Done."))
        await send_sse(writer, frames)

    async with http_endpoint(respond) as endpoint:
        _write_phase_settings(settings, workspace, endpoint)
        async with _permission_socket(workspace, store) as (rpc, receive, answer, events):
            tid = (await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture",
                             dynamicTools=[SPEC]))["thread"]["id"]
            await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": "Call the tool."}])
            while (call := await receive()).get("method") != "item/tool/call":
                assert call.get("method") != "turn/completed"
            assert call["params"]["tool"] == SPEC["name"]
            mark = len(events)
            await rpc("thread/resume", threadId=tid, dynamicTools=[])
            # The original request and the replay share one reply. Neither
            # admission nor reading the stored thread should dispatch a tool.
            assert not any(e.get("method") == "item/tool/call" for e in events[mark:])
            await rpc("thread/read", threadId=tid)
            assert [e for e in events[mark:] if e.get("method") == "item/tool/call"] == [call]
            await answer(call, {"success": True, "contentItems": [{"type": "inputText", "text": "Received."}]})
            while (end := await receive()).get("method") != "turn/completed":
                pass
            assert end["params"]["turn"]["status"] == "completed"
            [completed] = [e["params"]["item"] for e in events if e.get("method") == "item/completed"
                           and e["params"]["item"]["type"] == "dynamicToolCall"]
            assert completed["success"] and completed["tool"] == SPEC["name"]
        async with _permission_socket(workspace, store) as (rpc, receive, _, events):
            [saved] = (await rpc("thread/resume", threadId=tid))["thread"]["turns"]
            assert [item for item in saved["items"] if item["type"] == "dynamicToolCall"] == [completed]
            await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": "Continue."}])
            while (end := await receive()).get("method") != "turn/completed":
                pass
            assert end["params"]["turn"]["status"] == "completed"
            assert not any(e.get("method") == "item/tool/call" for e in events)
    initial, live, restored = [r.body for r in endpoint.requests]
    assert any(t.get("name") == SPEC["name"] for t in initial["tools"])
    assert initial["tools"] == live["tools"] == restored["tools"]
    for request in (live, restored):
        [output] = [item for item in request["input"] if item.get("type") == "function_call_output"]
        assert output["call_id"] == "call_echo" and output["output"] == "Received."


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["resume", "fork", "supplied"])
async def test_only_thread_start_accepts_a_dynamic_catalog(tmp_path, monkeypatch, operation):
    from backend.conversations.repository import ConversationRepository
    from backend.tests.app_server.test_app_server_message_phase import _desktop_socket
    from backend.tests.app_server.test_app_server_websocket_retry import _run_turn

    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace, store = tmp_path / "workspace", tmp_path / "store"
    workspace.mkdir()
    override = {**SPEC, "name": "foreign_echo"}

    async def respond(request, _, writer):
        await send_sse(writer, _provider_final(f"resp{request.index}", "Done."))

    async with http_endpoint(respond) as endpoint:
        _write_phase_settings(settings, workspace, endpoint)
        async with _desktop_socket(workspace, store) as (rpc, receive, _):
            source = (await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture",
                                dynamicTools=[{**SPEC, "type": "function"}]))["thread"]["id"]
            assert (await _run_turn(rpc, receive, source))["status"] == "completed"
        async with _desktop_socket(workspace, store) as (rpc, receive, _):
            method, options = "thread/resume", {"threadId": source}
            if operation == "fork":
                method = "thread/fork"
            elif operation == "supplied":
                options = {"threadId": "", "history": [{"type": "message", "role": "user",
                           "content": [{"type": "input_text", "text": "Supplied."}]}],
                           "cwd": str(workspace), "modelProvider": "phase_fixture"}
            target = (await rpc(method, **options, dynamicTools=[override]))["thread"]["id"]
            assert (source == target) == (operation == "resume")
            assert (await _run_turn(rpc, receive, target))["status"] == "completed"
        async with _desktop_socket(workspace, store) as (rpc, receive, _):
            assert (await rpc("thread/resume", threadId=target, dynamicTools="unknown"))["thread"]["id"] == target
            assert (await _run_turn(rpc, receive, target, "Reopen."))["status"] == "completed"

    initial, first, reopened = [r.body for r in endpoint.requests]
    assert any(t.get("name") == SPEC["name"] for t in initial["tools"])
    for body in (first, reopened):
        names = [t.get("name") for t in body["tools"]]
        assert override["name"] not in names and names.count(SPEC["name"]) == int(operation != "supplied")
    repository = ConversationRepository(store)
    assert repository.get_conversation(source).context_snapshot["app_server_dynamic_tools"] == [SPEC]
    assert repository.get_conversation(target).context_snapshot.get("app_server_dynamic_tools", []) == (
        [] if operation == "supplied" else [SPEC])


@pytest.mark.asyncio
@pytest.mark.parametrize("reply,text", [
    *FROZEN_NATIVE_RESULTS,
    pytest.param("rpc-error", "dynamic tool request failed", id="rpc-error"),
    pytest.param(None, INVALID, id="null-reply"),
    pytest.param({"success": True, "errorMessage": "private"}, INVALID, id="invalid-structured"),
    pytest.param({"success": True, "contentItems": None}, INVALID, id="null-items"),
    pytest.param({"success": True, "contentItems": [{"type": "unknown"}]}, INVALID, id="unknown-item"),
    pytest.param({"success": True, "contentItems": [{"type": "inputText", "text": 123}]}, INVALID, id="number"),
    pytest.param({"success": True, "contentItems": [{"type": "inputImage", "imageUrl": "HtTPs://example.invalid/"}]},
                 "remote image URLs are not supported; use an inline data URL instead", id="remote-image"),
    pytest.param({"success": True, "contentItems": [{"type": "inputAudio", "audioUrl": "file:///invalid"}]},
                 "audio URLs must use an inline data URL", id="non-inline-audio"),
])
async def test_desktop_dynamic_request_and_result_follow_native_contract(tmp_path, monkeypatch, reply, text):
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    store = tmp_path / "store"

    async def respond(request, _, writer):
        frames = (_provider_function_call("resp1", "fc_echo", "call_echo", SPEC["name"], ARGUMENTS)
                  if request.index == 1 else _provider_final(f"resp{request.index}", "Done."))
        await send_sse(writer, frames)

    async with http_endpoint(respond) as endpoint:
        _write_phase_settings(settings, workspace, endpoint)
        async with _permission_socket(workspace, store) as (rpc, receive, answer, events):
            tid = (await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture",
                             dynamicTools=[SPEC]))["thread"]["id"]
            turn = (await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": "Call the tool."}]))["turn"]
            while (entry := await receive()).get("method") != "turn/completed":
                if entry.get("method") == "item/tool/call":
                    if reply == "rpc-error":
                        await answer(entry, error={"code": -32603, "message": "private failure"})
                    else:
                        await answer(entry, reply)
            assert entry["params"]["turn"]["status"] == "completed"
            [call] = [e for e in events if e.get("method") == "item/tool/call"]
            assert call["id"] == 0
            assert call["params"] == {"threadId": tid, "turnId": turn["id"], "callId": "call_echo", "namespace": None,
                                      "tool": SPEC["name"], "arguments": ARGUMENTS, "supportedResultFormat": "structuredContent"}
            assert not any(e.get("method") == "serverRequest/resolved" for e in events)
            [start, finish] = [e for e in events if e.get("params", {}).get("item", {}).get("type") == "dynamicToolCall"]
            assert events.index(start) < events.index(call) < events.index(finish)
            assert finish["params"]["contentTokenCount"] is None
            item = finish["params"]["item"]
            assert "aggregatedOutput" not in item
            assert item["contentItems"] == [{"type": "inputText", "text": text}]
            success = isinstance(reply, dict) and reply.get("success") is True and (
                "structuredContent" in reply or reply.get("contentItems") == [{"type": "inputText", "text": text}])
            assert item["success"] is success and item["status"] == ("completed" if success else "failed")
            assert len(endpoint.requests) == 2
            [output] = [i for i in endpoint.requests[-1].body["input"] if i.get("type") == "function_call_output"]
            assert output["call_id"] == "call_echo" and output["output"] == text and output["id"].startswith("fco_")
            assert "private failure" not in json.dumps(events)
        async with _permission_socket(workspace, store) as (rpc, receive, _, events):
            [stored] = (await rpc("thread/resume", threadId=tid))["thread"]["turns"]
            assert [i for i in stored["items"] if i["type"] == "dynamicToolCall"] == [item]
            await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": "Read the result."}])
            while (entry := await receive()).get("method") != "turn/completed":
                pass
            assert entry["params"]["turn"]["status"] == "completed"
            assert not any(e.get("method") == "item/tool/call" for e in events)
            assert len(endpoint.requests) == 3
            assert [i for i in endpoint.requests[-1].body["input"] if i.get("type") == "function_call_output"] == [output]


@pytest.mark.asyncio
async def test_pending_sleep_is_visible_only_on_running_resume(tmp_path, monkeypatch):
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace, store = tmp_path / "workspace", tmp_path / "store"
    workspace.mkdir()

    async def respond(request, _, writer):
        assert request.index == 1
        await send_sse(writer, _provider_tool_item(1, {
            "type": "function_call", "id": "fn1", "call_id": "pending", "status": "completed",
            "namespace": "clock", "name": "sleep", "arguments": json.dumps({"duration_ms": 30000}),
        }))

    async with http_endpoint(respond) as endpoint:
        _write_phase_settings(settings, workspace, endpoint)
        config = json.loads(settings.read_text())
        config["features"]["sleep_tool"] = {"mode": "always_on"}
        settings.write_text(json.dumps(config))
        async with _permission_socket(workspace, store) as (rpc, receive, _, events):
            tid = (await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture", model="gpt-5.5"))["thread"]["id"]
            turn = (await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": "Sleep."}]))["turn"]
            while (event := await receive()).get("params", {}).get("item", {}).get("type") != "sleep":
                assert event.get("method") != "turn/completed"
            assert event["method"] == "item/started"
            started = event["params"]["item"]
            [stored] = (await rpc("thread/read", threadId=tid, includeTurns=True))["thread"]["turns"]
            assert not any(i["id"] == "pending" for i in stored["items"])
            live = await rpc("thread/resume", threadId=tid, initialTurnsPage={"itemsView": "full"})
            [active] = live["thread"]["turns"]
            assert [i for i in active["items"] if i["id"] == "pending"] == [started]
            assert live["initialTurnsPage"]["data"] == [active]
            await rpc("turn/interrupt", threadId=tid, turnId=turn["id"])
            while not any(e.get("method") == "turn/completed" for e in events):
                await receive()
        async with _permission_socket(workspace, store) as (rpc, _, _, _):
            [closed] = (await rpc("thread/resume", threadId=tid))["thread"]["turns"]
            assert closed["status"] == "interrupted"
            assert not any(i["id"] == "pending" for i in closed["items"])


@pytest.mark.asyncio
async def test_live_dynamic_starts_keep_previous_history_until_completion(tmp_path, monkeypatch):
    # Desktop 26.1218.51550, rollout/src/policy.rs:133–215. A dynamic
    # request is visible on the wire before it has any durable thread item.
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace, store = tmp_path / "workspace", tmp_path / "store"
    workspace.mkdir()

    async def respond(request, _, writer):
        index = request.index
        frames = (_provider_function_call(f"resp{index}", f"fc{index}", "shared", SPEC["name"],
                                          {"input": f"request-{index}"})
                  if index <= 2 else _provider_final(f"resp{index}", "Done."))
        await send_sse(writer, frames)

    async with http_endpoint(respond) as endpoint:
        _write_phase_settings(settings, workspace, endpoint)
        async with _permission_socket(workspace, store) as (rpc, receive, answer, events):
            tid = (await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture",
                             dynamicTools=[SPEC]))["thread"]["id"]
            turn = (await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": "Call twice."}]))["turn"]
            for index in (1, 2):
                while (entry := await receive()).get("method") != "item/tool/call":
                    assert entry.get("method") != "turn/completed"
                assert entry["params"]["arguments"] == {"input": f"request-{index}"}
                starts = [e["params"]["item"] for e in events if e.get("method") == "item/started"
                          and e["params"]["item"]["id"] == "shared"]
                assert len(starts) == index and starts[-1]["arguments"] == entry["params"]["arguments"]
                finished = [e["params"]["item"] for e in events if e.get("method") == "item/completed"
                            and e["params"]["item"]["id"] == "shared"]
                assert len(finished) == index - 1
                [active] = (await rpc("thread/read", threadId=tid, includeTurns=True))["thread"]["turns"]
                assert active["status"] == "inProgress"
                assert [item for item in active["items"] if item["id"] == "shared"] == finished
                listed = (await rpc("thread/items/list", threadId=tid))["data"]
                assert [row["item"] for row in listed if row["item"]["id"] == "shared"] == finished
                timeline = (await rpc("thread/timeline/list", threadId=tid))["data"]
                exact = (await rpc("thread/items/read", threadId=tid, turnId=turn["id"], itemIds=["shared"]))["data"]
                for rows in (timeline, exact):
                    assert [r["item"] for r in rows if r.get("item", {}).get("id") == "shared"] == finished
                [page] = (await rpc("thread/turns/list", threadId=tid, itemsView="full"))["data"]
                assert page == active
                # Reconnecting clients also receive the current pending request.
                resumed = await rpc("thread/resume", threadId=tid, initialTurnsPage={"itemsView": "full"})
                [live] = resumed["thread"]["turns"]
                assert resumed["initialTurnsPage"]["data"] == [live]
                assert [item for item in live["items"] if item["id"] == "shared"] == starts[-1:]
                # A second dispatch of the same call ID has a new RPC ID.
                # Drain the replay before reading the next invocation.
                assert entry["id"] == index - 1
                while (replayed := await receive()).get("method") != "item/tool/call":
                    assert replayed.get("method") != "turn/completed"
                assert replayed == entry
                if index == 1:
                    await answer(replayed, {"success": True, "contentItems": [{"type": "inputText", "text": "first"}]})
            await rpc("turn/interrupt", threadId=tid, turnId=turn["id"])
            while not any(e.get("method") == "turn/completed" for e in events):
                await receive()
            [first, last] = [e["params"]["item"] for e in events if e.get("method") == "item/completed"
                             and e["params"]["item"]["id"] == "shared"]
            assert first["success"] and last["status"] == "failed" and not last["success"]
            assert last["startedAtMs"] == starts[-1]["startedAtMs"] >= first["completedAtMs"]
            assert last["arguments"] == {"input": "request-2"}
            restored = {**last, "startedAtMs": first["startedAtMs"], "completedAtMs": first["completedAtMs"]}
        await _cold_resume_dynamic_thread(settings, workspace, store, tid, [restored])
    assert len(endpoint.requests) == 3
    replay = [item for item in endpoint.requests[-1].body["input"] if item.get("call_id") == "shared"]
    assert [i["type"] for i in replay] == ["function_call", "function_call_output"] * 2
    assert [i["output"] for i in replay[1::2]] == ["first", "dynamic tool call was cancelled before receiving a response"]


@pytest.mark.asyncio
@pytest.mark.parametrize("scenario", ["waiting", "disconnected", "sibling", "later_sibling"])
async def test_interrupted_dynamic_request_retains_cancellation_and_ignores_late_result(tmp_path, monkeypatch, scenario):
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace, store = tmp_path / "workspace", tmp_path / "store"
    workspace.mkdir()
    reason = "dynamic tool call was cancelled before receiving a response"
    with_sibling = scenario in {"sibling", "later_sibling"}

    async def respond(request, _, writer):
        if request.index == 1:
            frames = _provider_function_call("resp1", "fc_echo", "call_echo", SPEC["name"], ARGUMENTS)
            if scenario == "disconnected":
                frames.pop()
            if with_sibling:
                sibling = _provider_function_call("resp1", "fc_sibling", "call_sibling", SPEC["name"], {"input": "sibling"})
                first, second = (sibling, frames) if scenario == "sibling" else (frames, sibling)
                frames[-1]["response"]["output"] = [first[-2]["item"], second[-2]["item"]]
                frames[1:-1] = first[1:-1] + [{**e, "output_index": 1} for e in second[1:-1]]
                frames = [{**e, "sequence_number": i} for i, e in enumerate(frames)]
        else:
            frames = _provider_final(f"resp{request.index}", "Ready.")
        await send_sse(writer, frames)

    async with http_endpoint(respond) as endpoint:
        _write_phase_settings(settings, workspace, endpoint)
        async with _permission_socket(workspace, store) as (rpc, receive, answer, events):
            tid = (await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture",
                             dynamicTools=[SPEC]))["thread"]["id"]
            turn = (await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": "Start a call."}]))["turn"]
            call = None
            sibling_done = not with_sibling
            while not call or not sibling_done:
                entry = await receive()
                if entry.get("method") == "item/tool/call":
                    if entry["params"]["callId"] == "call_sibling":
                        await answer(entry, {"success": True, "contentItems": [{"type": "inputText", "text": "OK"}]})
                    else:
                        call = entry
                elif entry.get("method") == "item/completed" and entry["params"]["item"]["id"] == "call_sibling":
                    sibling_done = True
            original_calls = [e for e in events if e.get("method") == "item/tool/call"]
            assert len(original_calls) == 1 + int(with_sibling)
            if with_sibling:
                [active] = (await rpc("thread/resume", threadId=tid))["thread"]["turns"]
                ordered = [(i["id"], i["status"]) for i in active["items"] if i["type"] == "dynamicToolCall"]
                expected = [("call_sibling", "completed"), ("call_echo", "inProgress")]
                assert ordered == (expected if scenario == "sibling" else expected[::-1])
            await rpc("turn/interrupt", threadId=tid, turnId=turn["id"])
            while not (ends := [event for event in events if event.get("method") == "turn/completed"]):
                await receive()
            [end] = ends
            assert end["params"]["turn"]["status"] == "interrupted"
            [closed] = [event for event in events if event.get("method") == "item/completed"
                        and event["params"]["item"]["id"] == "call_echo"]
            tool = closed["params"]["item"]
            assert events.index(closed) < events.index(end)
            assert tool["status"] == "failed" and tool["success"] is False and tool["contentItems"] == []
            assert len(endpoint.requests) == 1
            await answer(call, {"success": True, "contentItems": [{"type": "inputText", "text": "LATE_RESULT"}]})
            await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": "Continue."}])
            while (end := await receive()).get("method") != "turn/completed":
                pass
            assert end["params"]["turn"]["status"] == "completed"
            # Only the unresolved request replays on resume. No new request or
            # sibling replay is allowed on interrupt, a late reply or the next turn.
            expected_calls = original_calls + ([call] if with_sibling else [])
            assert [e for e in events if e.get("method") == "item/tool/call"] == expected_calls
            assert "LATE_RESULT" not in json.dumps(events)
        async with _permission_socket(workspace, store) as (rpc, receive, _, events):
            resumed = await rpc("thread/resume", threadId=tid)
            assert [i for t in resumed["thread"]["turns"] for i in t["items"] if i["id"] == "call_echo"] == [tool]
            await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": "After restart."}])
            while (end := await receive()).get("method") != "turn/completed":
                pass
            assert end["params"]["turn"]["status"] == "completed"
            assert not any(event.get("method") == "item/tool/call" for event in events)
        assert len(endpoint.requests) == 3
        ids = []
        for request in endpoint.requests[1:]:
            items = request.body["input"]
            assert "LATE_RESULT" not in json.dumps(items)
            [call, output] = [item for item in items if item.get("call_id") == "call_echo"]
            assert call["type"] == "function_call" and output["type"] == "function_call_output"
            assert output["output"] == reason
            assert output["id"].startswith("fco_") and UUID(output["id"][4:]).version == 7
            if with_sibling:
                outputs = [item for item in items if item.get("type") == "function_call_output"]
                assert [item["call_id"] for item in outputs] == [item["call_id"] for item in items if item.get("type") == "function_call"]
                assert outputs[0 if scenario == "sibling" else 1]["output"] == "OK"
            [marker] = [item for item in items if "<turn_aborted>" in str(item)]
            assert items.index(call) < items.index(output) < items.index(marker)
            assert marker["id"].startswith("msg_") and UUID(marker["id"][4:]).version == 7
            ids.append((output["id"], marker["id"]))
        assert ids[0] == ids[1]
