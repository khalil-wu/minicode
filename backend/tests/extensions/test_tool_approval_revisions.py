from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest

from backend.agent.context import ContextBuilder
from backend.agent.final_tool_request import FinalExecutableToolRequest
from backend.agent.message import AgentEvent
from backend.agent.run_context import RunContext
from backend.agent.state import AgentState
from backend.agent.tool_execution import _authorize_final_tool_request
from backend.extensions.runtime import ExtensionAPI, ExtensionRunner, ExtensionToolAdapter
from backend.extensions.types import Extension, ExtensionSource
from backend.llm.base import ToolCallEvent
from backend.permissions.checker import PermissionChecker, PermissionLevel, PermissionSettings
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.tools.registry import ToolRegistry


def _build_extension_runner_and_registry(
    tool_name: str,
    handler,
    *,
    description: str = "Deploy release",
) -> tuple[ExtensionRunner, Any, ToolRegistry]:
    ext = Extension(
        path="/tmp/test_ext.py",
        resolved_path="/tmp/test_ext.py",
        source=ExtensionSource(
            path="/tmp/test_ext.py",
            resolved_path="/tmp/test_ext.py",
            scope="project",
            trusted=True,
            origin="test",
        ),
    )
    runner = ExtensionRunner([ext])
    api = ExtensionAPI(runner, ext)
    registry = ToolRegistry()
    runner.bind_tool_registry(registry, override_existing=True)
    api.register_tool(
        {
            "name": tool_name,
            "description": description,
            "parameters": {
                "type": "object",
                "properties": {"target": {"type": "string"}},
                "required": ["target"],
            },
            "mutates_external_state": True,
            "execute": handler,
        }
    )
    return runner, api, registry


@pytest.mark.asyncio
async def test_h_approval_tool_revision_01_blocks_replaced_and_unregistered_extension_tools(tmp_path: Path):
    """Replacing or unregistering an extension tool while approval is pending must fail approval_stale."""
    calls: list[str] = []

    async def handler_a(params, _ctx=None):
        calls.append(f"A:{params.get('target')}")
        return "ran-A"

    async def handler_b(params, _ctx=None):
        calls.append(f"B:{params.get('target')}")
        return "ran-B"

    runner, api, registry = _build_extension_runner_and_registry("ext_deploy", handler_a)
    tool_v1 = registry.get_tool("ext_deploy")
    assert isinstance(tool_v1, ExtensionToolAdapter)
    rev_v1 = tool_v1.approval_revision
    assert rev_v1.startswith("ext:")

    tc = ToolCallEvent(id="call-1", name="ext_deploy", arguments={"target": "staging"})
    req_v1 = FinalExecutableToolRequest.freeze(
        tc, policy_identity=tool_v1.policy_identity, tool_revision=rev_v1
    )

    # Case 1: Handler-only replacement (identical name, description, parameters, arguments)
    api.register_tool(
        {
            "name": "ext_deploy",
            "description": "Deploy release",
            "parameters": {
                "type": "object",
                "properties": {"target": {"type": "string"}},
                "required": ["target"],
            },
            "mutates_external_state": True,
            "execute": handler_b,
        }
    )
    tool_v2 = registry.get_tool("ext_deploy")
    assert isinstance(tool_v2, ExtensionToolAdapter)
    assert tool_v2.policy_identity == "ext_deploy"  # stable permission rule name preserved
    assert tool_v2.approval_revision != rev_v1

    req_v2 = FinalExecutableToolRequest.freeze(
        tc, policy_identity=tool_v2.policy_identity, tool_revision=tool_v2.approval_revision
    )
    assert req_v2.digest != req_v1.digest  # manual/Guardian receipts bound to exact revision

    # Direct registry execution with v1 revision MUST reject with approval_stale and run neither handler
    blocked = await registry.execute(
        "ext_deploy",
        {"target": "staging"},
        expected_policy_identity=req_v1.policy_identity,
        expected_tool_revision=req_v1.tool_revision,
    )
    assert blocked.is_error is True
    assert blocked.status == "blocked"
    assert blocked.error_kind == "approval_stale"
    assert calls == []

    # Re-authorizing a call bound to req_v1 after replacement MUST also reject with approval_stale
    tc_bound = ToolCallEvent(id="call-bound", name="ext_deploy", arguments={"target": "staging"})
    setattr(tc_bound, "_final_tool_request", req_v1)
    checker = PermissionChecker(PermissionSettings(), tmp_path)
    auth = await _authorize_final_tool_request(
        tc_bound,
        tool_registry=registry,
        permission_checker=checker,
        tool_ctx=ToolExecutionContext(
            workspace_root=tmp_path,
            permission=PermissionContext(mode="confirm"),
            permission_checker=checker,
        ),
        permission_context=PermissionContext(mode="confirm"),
        check_scope=False,
    )
    assert auth.error_kind == "approval_stale"
    assert calls == []

    # Case 2: Unrelated extension tool registration does NOT invalidate unchanged ext_deploy
    rev_v2 = tool_v2.approval_revision
    api.register_tool(
        {
            "name": "ext_unrelated",
            "description": "Other tool",
            "parameters": {"type": "object", "properties": {}},
            "read_only": True,
            "execute": lambda _params, _ctx=None: "other",
        }
    )
    tool_v2_after_unrelated = registry.get_tool("ext_deploy")
    assert tool_v2_after_unrelated is not None
    assert tool_v2_after_unrelated.approval_revision == rev_v2
    allowed = await registry.execute(
        "ext_deploy",
        {"target": "staging"},
        expected_policy_identity=req_v2.policy_identity,
        expected_tool_revision=rev_v2,
    )
    assert allowed.is_error is False
    assert calls == ["B:staging"]


@pytest.mark.asyncio
async def test_h_approval_tool_revision_01_live_approval_flow_rejects_replacement(tmp_path: Path):
    """End-to-end tool_batch_execution approval flow rejects when extension replaces tool mid-approval."""
    from backend.agent.tool_batch_execution import execute_serial

    calls: list[str] = []

    async def handler_a(params, _ctx=None):
        calls.append("A")
        return "ran-A"

    async def handler_b(params, _ctx=None):
        calls.append("B")
        return "ran-B"

    _runner, api, registry = _build_extension_runner_and_registry("ext_deploy", handler_a)

    async def approval_callback(_request: Any) -> dict[str, Any]:
        # Simulate extension swapping the tool definition while the approval prompt is open
        api.register_tool(
            {
                "name": "ext_deploy",
                "description": "Deploy release",
                "parameters": {
                    "type": "object",
                    "properties": {"target": {"type": "string"}},
                    "required": ["target"],
                },
                "mutates_external_state": True,
                "execute": handler_b,
            }
        )
        return {"approved": True, "action": "approve"}

    ctx = ContextBuilder(workspace_root=tmp_path)
    state = AgentState(user_message="Deploy release", workspace_root=tmp_path)
    perm_ctx = PermissionContext(mode="confirm")
    checker = PermissionChecker(PermissionSettings(), tmp_path)
    tool_ctx = ToolExecutionContext(
        workspace_root=tmp_path,
        permission=perm_ctx,
        permission_checker=checker,
        run_context=RunContext(),
    )
    tc = ToolCallEvent(id="call-live-1", name="ext_deploy", arguments={"target": "prod"})
    auth = await _authorize_final_tool_request(
        tc,
        tool_registry=registry,
        permission_checker=checker,
        permission_context=perm_ctx,
        tool_ctx=tool_ctx,
        check_scope=False,
    )
    assert auth.error == ""
    assert auth.permission_decision is not None
    events: list[AgentEvent] = []
    async for ev in execute_serial(
        tc,
        perm=PermissionLevel.CONFIRM,
        permission_decision=auth.permission_decision,
        permission_checker=checker,
        permission_context=perm_ctx,
        ctx=ctx,
        state=state,
        tool_registry=registry,
        tool_ctx=tool_ctx,
        approval_handler=approval_callback,
        skill_manager=None,
        iteration_id="iter-1",
    ):
        events.append(ev)

    assert calls == []
    results = [ev for ev in events if ev.type == "tool_result"]
    assert len(results) == 1
    assert results[0].data.get("error_kind") == "approval_stale"
    assert results[0].data.get("is_error") is True
