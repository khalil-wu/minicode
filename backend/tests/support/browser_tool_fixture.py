"""Owned desktop-capture responses for Browser tool source-chain tests.

The desktop suite checks real signatures and page admission. These backend
fixtures preserve the returned envelope and bind the original prepared tool
into the same immutable request used by the execution boundary.
"""
from __future__ import annotations

from dataclasses import replace
import json

from backend.agent.final_tool_request import FinalExecutableToolRequest
from backend.llm.base import ToolCallEvent
from backend.tools.browser_control_tool import BrowserControlTool


def browser_capture_result(payload, *, subjects=(), decision="allow", site_tool=None, workspace_navigation=False):
    command = BrowserControlTool._public_embedded_arguments(payload)
    capture = {
        "conversationId": payload["conversation_id"],
        "windowInstanceId": payload["window_instance_id"],
        "windowBindingToken": payload["window_binding_token"],
        "remoteHostId": None,
        "command": command,
        "agentControl": {"id": payload["agent_control_id"], "turnId": payload["agent_turn_id"]},
        "target": {"id": payload.get("target_id", "fixture-page"), "webContentsId": 11,
            "url": "https://example.com/", "navigationVersion": 1, "documentVersion": 1, "frameToken": "fixture-main-frame"},
        "subjects": list(subjects),
        "workspaceNavigation": workspace_navigation,
        "decision": decision,
    }
    if site_tool is not None:
        capture.update(siteTool=site_tool, strictApproval=True)
    return {"ok": True, "capture": {"body": json.dumps(capture), "signature": "original-test-desktop-envelope"},
        "decision": decision, "siteTool": site_tool}


async def prepare_browser_call(args, context, *, tool=None):
    tool = tool or BrowserControlTool()
    prepared = await tool.prepare_for_execution(context, args)
    call = ToolCallEvent(id=context.tool_call_id or "fixture-browser-call", name=tool.name, arguments=args)
    request = replace(FinalExecutableToolRequest.freeze(call, policy_identity=tool.policy_identity), prepared_tool=prepared)
    call._final_tool_request = request
    return call, prepared, replace(context, tool_call_id=call.id, final_tool_request=request,
        authorization_digest=request.digest, authorization_policy_identity=request.policy_identity)


async def execute_captured_browser(args, context, *, tool=None):
    call, prepared, owned = await prepare_browser_call(args, context, tool=tool)
    return await prepared.execute(call.arguments, owned)
