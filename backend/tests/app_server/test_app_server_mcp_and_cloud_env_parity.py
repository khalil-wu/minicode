from __future__ import annotations

import asyncio
from dataclasses import dataclass, field
import json
from pathlib import Path
from typing import Any

import pytest

from backend.app_server.protocol import INTERNAL_ERROR, INVALID_PARAMS, JsonRpcError, JsonRpcSession
from backend.app_server.service import AppServerService
from backend.app_server.turn_bridge import build_v2_tool_item
from backend.conversations.repository import ConversationRepository
from backend.llm.base import (
    LLMAdapter,
    LLMMessage,
    StreamEvent,
    StreamEventType,
    ToolCallEvent,
    UsageInfo,
)
from backend.mcp.client import MCPCallResult, MCPToolDef
from backend.mcp.manager import MCPServerConfig, MCPServerManager, MCPServerState, ServerStatus
from backend.skills.cloud_catalog import SkillAuthority, SkillCatalog, SkillCatalogEntry


class _RecordingTransport:
    def __init__(self) -> None:
        self.notifications: list[tuple[str, dict[str, Any]]] = []

    async def read_message(self) -> str | None:
        return None

    async def write_message(self, message: str) -> None:
        payload = json.loads(message)
        method = payload.get("method")
        if isinstance(method, str) and "id" not in payload:
            self.notifications.append((method, dict(payload.get("params") or {})))

    async def close(self) -> None:
        pass


class _RecordingSession(JsonRpcSession):
    def __init__(self) -> None:
        self._transport = _RecordingTransport()
        super().__init__(self._transport)

    @property
    def notifications(self) -> list[tuple[str, dict[str, Any]]]:
        return self._transport.notifications


async def _wait_for_turn_completed(session: _RecordingSession, turn_id: str, timeout: float = 15.0) -> dict[str, Any]:
    loop = asyncio.get_running_loop()
    deadline = loop.time() + timeout
    while loop.time() < deadline:
        for method, params in list(session.notifications):
            if method == "turn/completed" and (params.get("turn") or {}).get("id") == turn_id:
                return params
        await asyncio.sleep(0.02)
    raise AssertionError(f"Timed out waiting for turn/completed for {turn_id}")


@dataclass
class _Step:
    content: str = ""
    tool_calls: list[ToolCallEvent] = field(default_factory=list)


class _ScriptedLLM(LLMAdapter):
    def __init__(self, steps: list[_Step]) -> None:
        self._steps = list(steps)
        self.calls: list[list[LLMMessage]] = []
        self.seen_tool_names: list[list[str]] = []
        self.model = "gpt-5.4"

    @property
    def provider_name(self) -> str:
        return "test"

    async def stream_chat(
        self,
        messages: list[LLMMessage],
        tools: list[dict[str, Any]] | None = None,
        temperature: float = 0.0,
        max_tokens: int | None = None,
        reasoning_effort: str | None = None,
        **kwargs: Any,
    ):
        self.calls.append(list(messages))
        names: list[str] = []
        for tool in tools or []:
            if isinstance(tool, dict):
                fn = tool.get("function")
                if isinstance(fn, dict) and isinstance(fn.get("name"), str):
                    names.append(fn["name"])
                elif isinstance(tool.get("name"), str):
                    names.append(tool["name"])
        self.seen_tool_names.append(names)
        step = self._steps.pop(0) if self._steps else _Step(content="done")
        if step.content:
            yield StreamEvent(type=StreamEventType.TEXT_CHUNK, content=step.content)
        if step.tool_calls:
            yield StreamEvent(type=StreamEventType.TOOL_CALL, tool_calls=step.tool_calls)
        yield StreamEvent(
            type=StreamEventType.DONE,
            usage=UsageInfo(input_tokens=10, output_tokens=5),
        )

    async def simple_chat(self, messages: list[LLMMessage], **kwargs: Any) -> str:
        self.calls.append(list(messages))
        return "ok"

    def count_tokens(self, text: str) -> int:
        return max(1, len(text) // 4)

    def get_model_info(self) -> dict[str, Any]:
        return {"model": self.model, "context_window": 128000, "max_output_tokens": 4096}


class _StubMCPClient:
    connected = True
    is_http_recovering = False
    instructions = None
    server_capabilities = None
    server_info = None
    protocol_version = "2025-03-26"

    def __init__(self, tools: list[MCPToolDef], call_handler) -> None:
        self._tools = tools
        self._call_handler = call_handler
        self.calls: list[tuple[str, dict[str, Any], dict[str, Any] | None]] = []

    @property
    def is_connected(self) -> bool:
        return True

    @property
    def tools(self) -> list[MCPToolDef]:
        return list(self._tools)

    async def call_tool(
        self,
        name: str,
        arguments: dict[str, Any] | None = None,
        *,
        request_meta: dict[str, Any] | None = None,
        **kwargs: Any,
    ) -> MCPCallResult:
        self.calls.append((name, dict(arguments or {}), dict(request_meta) if request_meta is not None else None))
        return await self._call_handler(name, dict(arguments or {}), request_meta)


class _StubCloudProvider:
    uses_mcp_resources = False

    def __init__(self) -> None:
        self.list_calls = 0

    async def list(self, *, include_cloud_skills: bool = True) -> SkillCatalog:
        self.list_calls += 1
        return SkillCatalog(
            entries=[
                SkillCatalogEntry(
                    package="cloud/deploy",
                    authority=SkillAuthority(kind="cloud"),
                    name="cloud-deploy",
                    description="Deploy to cloud environment",
                    main_resource="cloud://deploy/SKILL.md",
                )
            ]
        )


def _make_service(tmp_path: Path, **kwargs: Any) -> tuple[AppServerService, ConversationRepository]:
    repo = ConversationRepository(tmp_path / "conversations")
    service = AppServerService(
        repository=repo,
        default_workspace=tmp_path,
        **kwargs,
    )
    return service, repo


# ---------------------------------------------------------------------------
# 1. B-RPC-MCP-TOOL-RESULT-SERIALIZATION
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_mcp_tool_call_serializes_mcp_call_result_and_distinguishes_transport_errors(tmp_path: Path) -> None:
    async def handler(name: str, args: dict[str, Any], meta: dict[str, Any] | None) -> MCPCallResult:
        if name == "ok_structured":
            return MCPCallResult(
                content=[{"type": "text", "text": "alpha"}],
                is_error=False,
                structured_content={"count": 3},
                meta={"trace": "abc"},
                wire_result={"content": [{"type": "text", "text": "alpha"}]},
            )
        if name == "ok_minimal":
            return MCPCallResult(
                content=[{"type": "text", "text": "plain"}],
                is_error=False,
                structured_content=None,
                meta=None,
                wire_result={"content": [{"type": "text", "text": "plain"}]},
            )
        if name == "peer_error":
            return MCPCallResult(
                content=[{"type": "text", "text": "invalid query"}],
                is_error=True,
                structured_content=None,
                meta=None,
                wire_result={"content": [{"type": "text", "text": "invalid query"}], "isError": True},
            )
        return MCPCallResult(
            content=[{"type": "text", "text": "MCP transport disconnected"}],
            is_error=True,
            structured_content=None,
            meta=None,
            wire_result=None,
        )

    client = _StubMCPClient([], handler)
    cfg = MCPServerConfig(name="demo", transport="stdio", command="demo-mcp")
    mcp_manager = MCPServerManager(config_path=tmp_path / "mcp.json", workspace_root=tmp_path)
    mcp_manager._servers["demo"] = MCPServerState(
        config=cfg,
        client=client,  # type: ignore[arg-type]
        status=ServerStatus.CONNECTED,
    )
    service, _ = _make_service(tmp_path, mcp_manager=mcp_manager)
    session = _RecordingSession()

    # Success with structuredContent + _meta + forwarded request _meta
    res = await service.handle_mcp_tool_call(
        {
            "server": "demo",
            "tool": "ok_structured",
            "arguments": {"q": "hi"},
            "_meta": {"progressToken": "p1"},
        },
        session,
    )
    encoded = json.loads(json.dumps(res))
    assert encoded == {
        "content": [{"type": "text", "text": "alpha"}],
        "structuredContent": {"count": 3},
        "isError": False,
        "_meta": {"trace": "abc"},
    }
    assert client.calls[-1] == ("ok_structured", {"q": "hi"}, {"progressToken": "p1"})

    # Minimal success omits None optional fields
    minimal = await service.handle_mcp_tool_call({"server": "demo", "tool": "ok_minimal"}, session)
    assert minimal == {"content": [{"type": "text", "text": "plain"}], "isError": False}
    assert "structuredContent" not in minimal
    assert "_meta" not in minimal

    # Peer tool error returns normal JSON-RPC response with isError=True
    peer_err = await service.handle_mcp_tool_call({"server": "demo", "tool": "peer_error"}, session)
    assert peer_err == {"content": [{"type": "text", "text": "invalid query"}], "isError": True}

    # Client/transport failure (wire_result=None, is_error=True) raises JsonRpcError(INTERNAL_ERROR)
    with pytest.raises(JsonRpcError) as exc_info:
        await service.handle_mcp_tool_call({"server": "demo", "tool": "transport_fail"}, session)
    assert exc_info.value.code == INTERNAL_ERROR
    assert "MCP transport disconnected" in exc_info.value.message


# ---------------------------------------------------------------------------
# 2. H-APP-MCP-MANAGER-CONTEXT-LOST + H-PROJ-APP-MCP-02 + B-RPC-ITEM-OUTPUT-DEFERRAL
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_turn_preserves_host_mcp_tools_projects_typed_results_and_defers_plain_text_only(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def handler(name: str, args: dict[str, Any], meta: dict[str, Any] | None) -> MCPCallResult:
        if name == "plain_echo":
            return MCPCallResult(
                content=[{"type": "text", "text": "plain output from host mcp"}],
                is_error=False,
                wire_result={"content": [{"type": "text", "text": "plain output from host mcp"}]},
            )
        if name == "json_echo":
            return MCPCallResult(
                content=[{"type": "text", "text": '  {"status": "ok"}'}],
                is_error=False,
                wire_result={"content": [{"type": "text", "text": '  {"status": "ok"}'}]},
            )
        return MCPCallResult(
            content=[{"type": "text", "text": "structured"}],
            is_error=False,
            structured_content={"items": [1, 2]},
            meta={"source": "demo"},
            wire_result={
                "content": [{"type": "text", "text": "structured"}],
                "structuredContent": {"items": [1, 2]},
                "_meta": {"source": "demo"},
            },
        )

    tool_defs = [
        MCPToolDef(
            name="plain_echo",
            description="Echo plain text",
            input_schema={"type": "object", "properties": {}},
            annotations={"readOnlyHint": True},
        ),
        MCPToolDef(
            name="json_echo",
            description="Echo JSON text",
            input_schema={"type": "object", "properties": {}},
            annotations={"readOnlyHint": True},
        ),
        MCPToolDef(
            name="struct_echo",
            description="Echo structured",
            input_schema={"type": "object", "properties": {}},
            annotations={"readOnlyHint": True},
        ),
    ]
    client = _StubMCPClient(tool_defs, handler)
    cfg = MCPServerConfig(name="demo", transport="stdio", command="demo-mcp")
    mcp_manager = MCPServerManager(config_path=tmp_path / "mcp.json", workspace_root=tmp_path)
    mcp_manager._servers["demo"] = MCPServerState(
        config=cfg,
        client=client,  # type: ignore[arg-type]
        status=ServerStatus.CONNECTED,
        tools=list(tool_defs),
        raw_tools=list(tool_defs),
    )
    monkeypatch.setattr(mcp_manager, "load_config", lambda *a, **kw: [cfg])
    orig_attempt = MCPServerManager._attempt_connection

    async def _fake_attempt(self: MCPServerManager, name: str, state: MCPServerState, *args: Any, **kwargs: Any) -> Any:
        if name == "demo":
            state.client = client  # type: ignore[assignment]
            if name in self._standalone_tool_catalogs:
                self._standalone_tool_catalogs[name].initialize(list(tool_defs), None)
            state.raw_tools = list(tool_defs)
            state.tools = list(tool_defs)
            state.status = ServerStatus.CONNECTED
            catalog = self._tool_catalog(name)
            self._published_tool_catalogs[name] = (catalog, catalog.revision)
            self._lazy_servers.discard(name)
            self._dormant_servers.discard(name)
            return None
        return await orig_attempt(self, name, state, *args, **kwargs)

    monkeypatch.setattr(MCPServerManager, "_attempt_connection", _fake_attempt)

    llm = _ScriptedLLM(
        [
            _Step(
                tool_calls=[
                    ToolCallEvent(id="call-plain", name="mcp__demo__plain_echo", arguments={}),
                    ToolCallEvent(id="call-json", name="mcp__demo__json_echo", arguments={}),
                    ToolCallEvent(id="call-struct", name="mcp__demo__struct_echo", arguments={}),
                ]
            ),
            _Step(content="All MCP tools succeeded."),
        ]
    )
    service, _ = _make_service(tmp_path, mcp_manager=mcp_manager, llm_factory=lambda _cfg: llm)
    session = _RecordingSession()

    started = await service.handle_thread_start({"cwd": str(tmp_path), "approvalPolicy": "never"}, session)
    thread_id = started["thread"]["id"]

    turn_resp = await service.handle_turn_start(
        {"threadId": thread_id, "input": [{"type": "text", "text": "call demo tools"}]},
        session,
    )
    turn_id = turn_resp["turn"]["id"]
    await _wait_for_turn_completed(session, turn_id)

    # Host MCP tools survived prepare_run_environments / refresh_run_environment_capabilities
    # and were actually invoked on the connected host MCP client.
    invoked_tools = {name for name, _args, _meta in client.calls}
    assert invoked_tools == {"plain_echo", "json_echo", "struct_echo"}

    # Live item/completed events carry typed result
    completed_mcp_items = {
        params["item"]["id"]: params["item"]
        for method, params in session.notifications
        if method == "item/completed" and (params.get("item") or {}).get("type") == "mcpToolCall"
    }
    assert completed_mcp_items["call-plain"]["result"] == {
        "content": [{"type": "text", "text": "plain output from host mcp"}],
        "structuredContent": None,
        "_meta": None,
    }
    assert completed_mcp_items["call-struct"]["result"] == {
        "content": [{"type": "text", "text": "structured"}],
        "structuredContent": {"items": [1, 2]},
        "_meta": None,
    }

    # Persisted turn-scoped thread/items/list with deferOutput={"mcpToolCall": True}:
    # - plain_echo is deferred (content=[] and outputDeferred=True, aggregatedOutput=None)
    # - json_echo is NOT deferred (leading '{' after whitespace)
    # - struct_echo is NOT deferred (has structuredContent)
    deferred_list = await service.handle_thread_items_list(
        {"threadId": thread_id, "turnId": turn_id, "deferOutput": {"mcpToolCall": True}},
        session,
    )
    items_by_id = {entry["item"]["id"]: entry for entry in deferred_list["data"]}

    plain_entry = items_by_id["call-plain"]
    assert plain_entry.get("outputDeferred") is True
    assert plain_entry["item"]["result"]["content"] == []
    assert plain_entry["item"].get("aggregatedOutput") is None

    json_entry = items_by_id["call-json"]
    assert not json_entry.get("outputDeferred")
    assert json_entry["item"]["result"]["content"] == [{"type": "text", "text": '  {"status": "ok"}'}]

    struct_entry = items_by_id["call-struct"]
    assert not struct_entry.get("outputDeferred")
    assert struct_entry["item"]["result"]["structuredContent"] == {"items": [1, 2]}
    assert struct_entry["item"]["result"]["_meta"] is None

    # Hydrating without deferOutput (and via thread/read) restores full content
    hydrated_list = await service.handle_thread_items_list(
        {"threadId": thread_id, "turnId": turn_id},
        session,
    )
    hydrated_by_id = {entry["item"]["id"]: entry for entry in hydrated_list["data"]}
    assert not hydrated_by_id["call-plain"].get("outputDeferred")
    assert hydrated_by_id["call-plain"]["item"]["result"]["content"] == [
        {"type": "text", "text": "plain output from host mcp"}
    ]


def test_mcp_deferral_rejects_fenced_bom_extra_keys_and_app_ui() -> None:
    from backend.app_server.service import _defer_item_output

    def _item(content: list[dict[str, Any]], **extra: Any) -> dict[str, Any]:
        base = build_v2_tool_item(
            "c1",
            "mcp__demo__run",
            {},
            status="completed",
            output="text",
            mcp_result={"content": content},
        )
        base.update(extra)
        return base

    # Plain text -> deferred
    plain = _item([{"type": "text", "text": "hello world"}])
    assert _defer_item_output(plain, {"mcpToolCall": True}) is True
    assert plain["result"]["content"] == []
    assert "aggregatedOutput" not in plain or plain["aggregatedOutput"] is None

    # JSON / BOM+JSON / fenced code / extra keys / _meta / mcpAppResourceUri / codex_app -> NOT deferred
    meta_item = build_v2_tool_item(
        "c-meta",
        "mcp__demo__run",
        {},
        status="completed",
        output="hello",
        mcp_result={"content": [{"type": "text", "text": "hello"}], "_meta": {"trace": "x"}},
    )
    assert meta_item["result"]["_meta"] == {"trace": "x"}
    non_deferrable = [
        meta_item,
        _item([{"type": "text", "text": "﻿  [1, 2, 3]"}]),
        _item([{"type": "text", "text": "```json\n{}\n```"}]),
        _item([{"type": "text", "text": "  ~~~python\nprint(1)\n~~~"}]),
        _item([{"type": "text", "text": "hello", "extra": 1}]),
        _item([{"type": "text", "text": "hello"}], mcpAppResourceUri="ui://demo/card"),
        _item([{"type": "text", "text": "hello"}], mcpAppUi={"resourceUri": "ui://demo/card"}),
        _item([{"type": "text", "text": "hello"}], server="codex_app"),
    ]
    for item in non_deferrable:
        before_content = list(item["result"]["content"])
        assert _defer_item_output(item, {"mcpToolCall": True}) is False
        assert item["result"]["content"] == before_content


# ---------------------------------------------------------------------------
# 3. HARNESS-SKILL-CATALOG-AUTHORITIES Addendum (Local-Env Gate & thread/start environments)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_cloud_skills_gated_by_thread_local_environment_with_isolation_and_cold_resume(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    provider = _StubCloudProvider()
    llm_box: list[Any] = [_ScriptedLLM([_Step(content="local ok")])]
    service, repo = _make_service(
        tmp_path,
        cloud_skill_provider=provider,
        llm_factory=lambda _cfg: llm_box[0],
    )
    session = _RecordingSession()

    # Invalid environments raises INVALID_PARAMS
    with pytest.raises(JsonRpcError) as bad_env:
        await service.handle_thread_start({"cwd": str(tmp_path), "environments": "local"}, session)
    assert bad_env.value.code == INVALID_PARAMS

    # Default thread (no environments param -> local environment attached) disables Cloud skills
    local_started = await service.handle_thread_start({"cwd": str(tmp_path)}, session)
    local_tid = local_started["thread"]["id"]
    local_state = service._thread_cloud_skill_states[local_tid]
    assert local_state.cloud_skills_available is False

    # Cloud-only thread (environments=[]) enables Cloud skills on the same service
    cloud_started = await service.handle_thread_start({"cwd": str(tmp_path), "environments": []}, session)
    cloud_tid = cloud_started["thread"]["id"]
    cloud_state = service._thread_cloud_skill_states[cloud_tid]
    assert cloud_state.cloud_skills_available is True
    assert local_state.cloud_skills_available is False  # mixed-thread isolation

    # Run a turn on the local thread -> cloud provider is NOT queried
    t1 = await service.handle_turn_start(
        {"threadId": local_tid, "input": [{"type": "text", "text": "hi local"}]},
        session,
    )
    c1 = await _wait_for_turn_completed(session, t1["turn"]["id"])
    assert c1["turn"]["status"] == "completed"
    assert provider.list_calls == 0

    # Run a turn on the cloud-only thread -> cloud provider IS queried, TurnContext succeeds, no local env injected
    llm_box[0] = _ScriptedLLM([_Step(content="cloud ok")])
    t2 = await service.handle_turn_start(
        {"threadId": cloud_tid, "input": [{"type": "text", "text": "hi cloud"}]},
        session,
    )
    c2 = await _wait_for_turn_completed(session, t2["turn"]["id"])
    assert c2["turn"]["status"] == "completed"
    assert len(llm_box[0].calls) == 1
    assert provider.list_calls == 1
    cloud_runtime = service.thread_runtime(repo.store_instance_id(), cloud_tid)
    assert cloud_runtime.thread_environments is not None
    assert not any(sel.environment_id == "local" for sel in cloud_runtime.thread_environments.selections())

    # Cold resume in a brand-new AppServerService preserves environments=[] -> Cloud skills stay available & turn succeeds
    cold_provider = _StubCloudProvider()
    llm_cold = _ScriptedLLM([_Step(content="cold cloud ok")])
    cold_service = AppServerService(
        repository=repo,
        default_workspace=tmp_path,
        cloud_skill_provider=cold_provider,
        llm_factory=lambda _cfg: llm_cold,
    )
    cold_session = _RecordingSession()
    await cold_service.handle_thread_resume({"threadId": cloud_tid}, cold_session)
    t3 = await cold_service.handle_turn_start(
        {"threadId": cloud_tid, "input": [{"type": "text", "text": "hi after resume"}]},
        cold_session,
    )
    c3 = await _wait_for_turn_completed(cold_session, t3["turn"]["id"])
    assert c3["turn"]["status"] == "completed"
    assert len(llm_cold.calls) == 1
    assert cold_provider.list_calls == 1
    assert cold_service._thread_cloud_skill_states[cloud_tid].cloud_skills_available is True


@pytest.mark.asyncio
async def test_app_server_ordinary_turn_wires_conversation_store_id_for_mcp_app_runtime(
    tmp_path: Path,
) -> None:
    """H-APPSERVER-MCP-APP-CONTEXT-STORE-ID: production MCPAppRuntime requires conversation_store_id in metadata."""
    from backend.mcp.app_runtime import MCPAppRuntime

    repo = ConversationRepository(tmp_path / "conversations")
    app_runtime = MCPAppRuntime()
    observed_scopes: list[tuple[str, str]] = []
    orig_model_context = app_runtime.model_context_messages

    def _spy_model_context(store_id: str, conversation_id: str, **kwargs: Any):
        observed_scopes.append((store_id, conversation_id))
        return orig_model_context(store_id, conversation_id, **kwargs)

    app_runtime.model_context_messages = _spy_model_context  # type: ignore[method-assign]
    llm = _ScriptedLLM([_Step(content="ordinary turn ok")])
    service = AppServerService(
        repository=repo,
        default_workspace=tmp_path,
        mcp_apps=app_runtime,
        llm_factory=lambda _cfg: llm,
    )
    session = _RecordingSession()
    started = await service.handle_thread_start({"cwd": str(tmp_path), "approvalPolicy": "never"}, session)
    thread_id = started["thread"]["id"]
    turn_resp = await service.handle_turn_start(
        {"threadId": thread_id, "input": [{"type": "text", "text": "reply ok"}]},
        session,
    )
    completed = await _wait_for_turn_completed(session, turn_resp["turn"]["id"])
    assert completed["turn"]["status"] == "completed"
    assert len(llm.calls) == 1
    assert observed_scopes == [(repo.store_instance_id(), thread_id)]
