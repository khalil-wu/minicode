from __future__ import annotations

from dataclasses import replace

import pytest

from backend.app_server.service import AppServerService
from backend.app_server.turn_bridge import (
    _create_app_server_dynamic_tool,
    build_v2_tool_item,
    normalize_dynamic_tools,
)
from backend.config import LLMSettings
from backend.conversations.repository import ConversationRepository
from backend.llm.openai_adapter import OpenAIAdapter
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.tests.support.app_server_session import RecordingSession, make_active_turn, noop_notify
from backend.tools.base import default_namespace_description
from backend.tools.code_execution import ToolExecTool, ToolWaitTool
from backend.tools.registry import ToolRegistry
from backend.tools.schema import code_mode_tool_description
from backend.tools.tool_search import ToolSearchTool
from backend.tools.toolsets import ACTIVE_TOOLSET_POLICY_METADATA_KEY, ToolsetPolicy


@pytest.mark.asyncio
async def test_core004_canonical_namespace_description_preserved_in_responses_search_and_codemode():
    raw_entries = [
        {
            "type": "namespace",
            "name": "calendar",
            "description": "Read events from the user's work calendar",
            "tools": [
                {
                    "type": "function",
                    "name": "list_events",
                    "description": "List upcoming events",
                    "inputSchema": {"type": "object", "properties": {}},
                }
            ],
        },
        {
            "type": "namespace",
            "name": "blank_ns",
            "description": "   ",
            "tools": [
                {
                    "type": "function",
                    "name": "check",
                    "description": "Check blank namespace item",
                    "inputSchema": {"type": "object", "properties": {}},
                }
            ],
        },
    ]
    normalized = normalize_dynamic_tools(raw_entries)
    assert normalized[0]["namespaceDescription"] == "Read events from the user's work calendar"
    assert normalized[1]["namespaceDescription"] == "   "
    # Round-trip normalization (resume/fork/replace persistence)
    round_tripped = normalize_dynamic_tools(normalized)
    assert round_tripped[0]["namespaceDescription"] == "Read events from the user's work calendar"

    session = RecordingSession()
    active_turn = make_active_turn()
    cal_tool = _create_app_server_dynamic_tool(
        round_tripped[0],
        session=session,
        thread_id="thr_c4",
        turn_id="turn_c4",
        active_turn=active_turn,
        safe_notify=noop_notify,
    )
    blank_tool = _create_app_server_dynamic_tool(
        round_tripped[1],
        session=session,
        thread_id="thr_c4",
        turn_id="turn_c4",
        active_turn=active_turn,
        safe_notify=noop_notify,
    )
    assert cal_tool.model_namespace_description == "Read events from the user's work calendar"
    assert blank_tool.model_namespace_description == default_namespace_description("blank_ns")
    assert default_namespace_description("blank_ns") == "Tools in the blank_ns namespace."
    assert default_namespace_description("functions") == ""

    registry = ToolRegistry()
    registry.register(ToolExecTool())
    registry.register(ToolWaitTool())
    search_tool = ToolSearchTool(registry)
    registry.register(search_tool)
    registry.register(cal_tool)
    registry.register(blank_tool)

    # Direct Responses wire schema preserves explicit description and fills blank default
    direct_schemas = registry.get_schemas(toolset_policy=ToolsetPolicy.default())
    adapter = OpenAIAdapter(LLMSettings(api_key="test-key", base_url="http://127.0.0.1:9/v1", model="gpt-5"))
    responses_tools = adapter._convert_tools_to_responses_format(
        [s for s in direct_schemas if s["function"]["name"] in {cal_tool.name, blank_tool.name}]
    )
    by_ns = {entry["name"]: entry for entry in responses_tools if entry.get("type") == "namespace"}
    assert by_ns["calendar"]["description"] == "Read events from the user's work calendar"
    assert by_ns["blank_ns"]["description"] == "Tools in the blank_ns namespace."

    # Code Mode catalog (ALL_TOOLS / nested search) embeds the exact same namespace description
    cal_openai = cal_tool.get_schema().to_openai_tool()
    blank_openai = blank_tool.get_schema().to_openai_tool()
    assert code_mode_tool_description(cal_openai, tool_description_first=False) == (
        "Read events from the user's work calendar\n\nList upcoming events"
    )
    assert code_mode_tool_description(blank_openai, tool_description_first=False) == (
        "Tools in the blank_ns namespace.\n\nCheck blank namespace item"
    )

    # ToolSearchTool surfaces the same namespace description for deferred dynamic tools
    deferred_cal = _create_app_server_dynamic_tool(
        {**round_tripped[0], "deferLoading": True},
        session=session,
        thread_id="thr_c4",
        turn_id="turn_c4",
        active_turn=active_turn,
        safe_notify=noop_notify,
    )
    registry.register(deferred_cal, replace=True)
    search_policy = replace(ToolsetPolicy.default(), supports_search_tool=True)
    search_ctx = ToolExecutionContext(
        permission=PermissionContext(mode="bypass"),
        tool_registry=registry,
        metadata={ACTIVE_TOOLSET_POLICY_METADATA_KEY: search_policy},
    )
    res = await search_tool.execute({"query": "calendar events"}, search_ctx)
    assert res.tool_search_output
    cal_ns_out = next(ns for ns in res.tool_search_output if ns.get("name") == "calendar")
    assert cal_ns_out["description"] == "Read events from the user's work calendar"


@pytest.mark.asyncio
async def test_core005_dynamic_tool_canonical_identity_preserved_in_live_and_history_items(tmp_path):
    # Business argument literally named "namespace" must NEVER overwrite tool identity
    biz_args = {"namespace": "user-business-ns", "title": "New chat"}
    started_item = build_v2_tool_item(
        "call_c5_1",
        "codex_app__create_thread",
        biz_args,
        status="inProgress",
        dynamic_namespace="codex_app",
        dynamic_tool_name="create_thread",
    )
    assert started_item["type"] == "dynamicToolCall"
    assert started_item["namespace"] == "codex_app"
    assert started_item["tool"] == "create_thread"
    assert started_item["arguments"] == biz_args

    completed_item = build_v2_tool_item(
        "call_c5_1",
        "codex_app__create_thread",
        biz_args,
        status="completed",
        output="created",
        is_error=False,
        dynamic_namespace="codex_app",
        dynamic_tool_name="create_thread",
        dynamic_content_items=[{"type": "inputText", "text": "created"}],
    )
    assert completed_item["namespace"] == "codex_app"
    assert completed_item["tool"] == "create_thread"
    assert completed_item["success"] is True

    # Failed & cancelled/interrupted items preserve canonical identity
    failed_item = build_v2_tool_item(
        "call_c5_2",
        "ns_a__ping",
        {"namespace": "wrong"},
        status="failed",
        output="boom",
        is_error=True,
        dynamic_namespace="ns_a",
        dynamic_tool_name="ping",
    )
    assert failed_item["namespace"] == "ns_a"
    assert failed_item["tool"] == "ping"
    assert failed_item["success"] is False

    # Same-named tool in another namespace & plain dynamic tool (namespace=None)
    other_ns_item = build_v2_tool_item(
        "call_c5_3",
        "ns_b__ping",
        {},
        status="completed",
        output="pong",
        is_error=False,
        dynamic_namespace="ns_b",
        dynamic_tool_name="ping",
    )
    assert other_ns_item["namespace"] == "ns_b"
    assert other_ns_item["tool"] == "ping"

    plain_item = build_v2_tool_item(
        "call_c5_4",
        "plain_ping",
        {"namespace": "business-arg-only"},
        status="completed",
        output="ok",
        is_error=False,
        dynamic_namespace=None,
        dynamic_tool_name="plain_ping",
    )
    assert plain_item["namespace"] is None
    assert plain_item["tool"] == "plain_ping"

    # End-to-end thread/read history restoration via AppServerService + ConversationRepository
    repo = ConversationRepository(str(tmp_path / "app.db"))
    service = AppServerService(repository=repo, default_workspace=tmp_path)
    sess = RecordingSession()
    conv = repo.create_conversation(
        title="c5",
        workspace_root=str(tmp_path),
        execution_cwd=str(tmp_path),
    )
    repo.save_context_snapshot(
        conv.id,
        {
            "app_server_dynamic_tools": normalize_dynamic_tools([
                {
                    "type": "namespace",
                    "name": "codex_app",
                    "description": "App tools",
                    "tools": [
                        {
                            "type": "function",
                            "name": "create_thread",
                            "description": "Create thread",
                            "inputSchema": {"type": "object", "properties": {}},
                        }
                    ],
                }
            ]),
            "app_server_dynamic_tool_calls": {
                "call_hist_removed": {"namespace": "removed_ns", "tool": "legacy_fn"},
            },
        },
    )
    repo.replace_transcript(
        conv.id,
        [
            {"id": "u1", "role": "user", "content": "create a thread"},
            {
                "id": "a1",
                "role": "assistant",
                "content": "done",
                "blocks": [
                    {
                        "type": "tool_call",
                        "record": {
                            "id": "call_hist_1",
                            "name": "codex_app__create_thread",
                            "args": biz_args,
                            "status": "done",
                            "output": "created",
                            "is_error": False,
                            "dynamicTool": "create_thread",
                            "dynamicNamespace": "codex_app",
                            "dynamicContentItems": [{"type": "inputText", "text": "created"}],
                        },
                    }
                ],
            },
        ],
    )
    read_res = await service.handle_thread_read({"threadId": conv.id, "includeTurns": True}, sess)
    turns = read_res["thread"]["turns"]
    dyn_items = [
        item
        for turn in turns
        for item in turn["items"]
        if item.get("type") == "dynamicToolCall"
    ]
    assert len(dyn_items) == 1
    assert dyn_items[0]["namespace"] == "codex_app"
    assert dyn_items[0]["tool"] == "create_thread"
    assert dyn_items[0]["arguments"] == biz_args
