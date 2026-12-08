from __future__ import annotations

import json
import sys

import pytest

from backend.agent.loop import AgentLoopSessionContext
from backend.agent.query_engine import AgentSession, QueryEngine, QuerySubmission
from backend.artifact.store import ArtifactStore
from backend.config import AgentSettings, PermissionSettings, TokenBudget
from backend.llm.base import LLMAdapter, StreamEvent, StreamEventType, ToolCallEvent
from backend.mcp.client import MCPClient
from backend.mcp.registry import MCPToolRegistry
from backend.permissions.checker import PermissionChecker
from backend.permissions.context import PermissionContext
from backend.tools.registry import ToolRegistry
from backend.tools.toolsets import SESSION_TOOLSET_POLICY_METADATA_KEY, ToolsetPolicy


class CaptureSelectionModel(LLMAdapter):
    def __init__(self):
        self.requests = []

    async def stream_chat(self, messages, tools=None, metadata=None):
        names = [schema["function"]["name"] for schema in tools or []]
        self.requests.append(names)
        if len(self.requests) == 1 and names:
            yield StreamEvent(type=StreamEventType.TOOL_CALL, tool_calls=[
                ToolCallEvent(id="selected-mcp-call", name=names[0], arguments={})])
            yield StreamEvent(type=StreamEventType.DONE, finish_reason="tool_calls")
        else:
            yield StreamEvent(type=StreamEventType.TEXT_CHUNK, content="Done.")
            yield StreamEvent(type=StreamEventType.DONE, finish_reason="stop")

    async def simple_chat(self, messages, *, max_tokens=None):
        return ""


@pytest.mark.asyncio
@pytest.mark.parametrize("case,allowed", [("selected", True), ("disabled", False),
    ("ceiling_neighbor", False), ("unknown", False)])
async def test_active_model_name_resolves_registered_mcp_identity_before_policy(tmp_path, case, allowed):
    # Source codex-mcp/src/tools.rs keeps raw identities on ToolInfo while
    # assigning distinct callable names. Exercise the production normalizer,
    # loop policy, permission checks, real MCP client, and result consumer.
    wire_path = tmp_path / "wire.jsonl"
    peer = tmp_path / "peer.py"
    peer.write_text('import json,sys\nWIRE=' + repr(str(wire_path)) + '\n' + '''for line in sys.stdin:
    req=json.loads(line)
    if "id" not in req: continue
    method=req["method"]
    if method=="initialize": result={"protocolVersion":req["params"]["protocolVersion"],"capabilities":{"tools":{}},"serverInfo":{"name":"active-selection","version":"1"}}
    elif method=="tools/list": result={"tools":[{"name":"read_thread_terminal","description":"Read current app terminal","inputSchema":{"type":"object","properties":{},"additionalProperties":False},"annotations":{"readOnlyHint":True}}]}
    elif method=="tools/call":
        with open(WIRE,"a") as f: f.write(json.dumps(req["params"])+"\\n")
        result={"content":[{"type":"text","text":"Selected caller terminal"}],"isError":False}
    else: raise AssertionError(method)
    print(json.dumps({"jsonrpc":"2.0","id":req["id"],"result":result}),flush=True)
''')
    client = MCPClient("codex.app", command=sys.executable, args=["-I", "-S", "-u", str(peer)], workspace_root=tmp_path)
    await client.connect()
    try:
        definitions = await client.list_tools()
        registry = ToolRegistry()
        mcp = MCPToolRegistry(registry)
        mcp.register_server_tools("codex.app", definitions, client)
        mcp.register_server_tools("codex_app", definitions, client)
        selected = next(tool for tool in registry.get_tools() if tool.server_name == "codex.app")
        neighbor = next(tool for tool in registry.get_tools() if tool.server_name == "codex_app")
        assert selected.name != neighbor.name and selected.policy_identity != neighbor.policy_identity
        ceiling = ToolsetPolicy.default()
        if case == "disabled":
            ceiling = ToolsetPolicy.from_iterables(disabled_tools=[selected.policy_identity])
        elif case == "ceiling_neighbor":
            ceiling = ToolsetPolicy.from_iterables(enabled_toolsets=(), enabled_tools=[neighbor.policy_identity])
        model = CaptureSelectionModel()
        session = AgentSession(llm=model, tool_registry=registry,
            artifact_store=ArtifactStore(storage_dir=tmp_path / "artifacts"),
            permission_checker=PermissionChecker(PermissionSettings(require_confirm=[]), tmp_path),
            agent_settings=AgentSettings(max_iterations=3), token_budget=TokenBudget(),
            active_tool_names=("mcp__missing__read_thread_terminal" if case == "unknown" else selected.name,))
        submission = QuerySubmission(user_message="Read the selected terminal", session=session,
            runtime=AgentLoopSessionContext(permission_context=PermissionContext(mode="bypass"),
                workspace_root=tmp_path,
                metadata={SESSION_TOOLSET_POLICY_METADATA_KEY: ceiling, "conversation_id": "active-selection-owner"}))
        events = [event async for event in QueryEngine().submit(submission)]
        (tmp_path / "events.json").write_text(json.dumps([
            {"type": event.type, "data": event.data} for event in events], indent=2, default=str))
        assert model.requests[0] == ([selected.name] if allowed else [])
        assert all(neighbor.name not in names for names in model.requests)
        calls = [json.loads(line) for line in wire_path.read_text().splitlines()] if wire_path.exists() else []
        assert len(calls) == int(allowed), [(event.type, event.data) for event in events]
        if allowed:
            assert calls[0]["name"] == "read_thread_terminal"
            assert calls[0]["_meta"]["threadId"] == "active-selection-owner"
            results = [event for event in events if event.type == "tool_result"]
            assert len(results) == 1 and not results[0].data.get("is_error", False)
            assert "Selected caller terminal" in str(results[0].data)
    finally:
        await client.close()
