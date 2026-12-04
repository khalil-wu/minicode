"""Browser Use permission elicitations from the original captured page request."""
from __future__ import annotations

import asyncio
from contextlib import nullcontext
from dataclasses import replace
from uuid import uuid4

import anyio

from backend.agent.final_tool_request import canonical_tool_request_digest
from backend.agent.guardian.action import GuardianAction
from backend.agent.message import AgentEvent
from backend.permissions.approval_policy import ApprovalPolicy


def browser_permission_metadata(subject, command):
    resource, url = subject["resource"], subject["url"]
    origin = subject.get("origin", url)
    metadata = {"server": "browser-use", "connector_id": "browser-use",
        "connector_name": "MiniCode Embedded Browser", "origin": origin,
        "page_url": subject.get("pageUrl", url), "approval_mode": "prompt",
        "allow_session_remember": False, "allow_persistent_approval": False}
    if resource == "origin":
        metadata.update(tool_name="access_browser_origin", tool_title="Access browser origin",
            tool_params={"origin": origin}, sensitive_action=True)
    elif resource in {"download", "upload"}:
        metadata.update(tool_name=f"{resource}_browser_files", tool_title=f"{resource.title()} browser files",
            tool_params={"origin": origin}, file_transfer=resource)
    elif resource == "fullCdp":
        metadata.update(tool_name="access_browser_origin_with_raw_cdp", tool_title="Use raw CDP on browser origin",
            tool_params={"origin": origin}, full_cdp_access=True, riskLevel="high")
    elif resource == "history":
        metadata.update(tool_name="history_search", tool_title="Use browsing history",
            tool_params=dict(command), sensitive_data="browsing_history")
    else:
        raise ValueError(f"No Browser Use permission prompt for {resource}")
    return metadata


_AUTO_APPROVABLE_BROWSER_RESOURCES = frozenset({"origin", "fullCdp"})


def browser_permission_prompt_auto_approved(context, *, resource: str | None = None):
    # Codex Desktop app-server-host.js @2192459 permits Never + full-disk-write
    # auto-accept strictly for origin and raw CDP prompts, never for file
    # download/upload or browsing history access.
    if resource is not None and resource not in _AUTO_APPROVABLE_BROWSER_RESOURCES:
        return False
    if context.permission.approval_policy != "never":
        return False
    scope = context.permission.environment_scope
    if scope is not None:
        return scope.has_full_disk_write_access()
    from backend.sandbox.policy import SandboxEnforcement
    profile = context.sandbox_policy.resolve(cwd=context.workspace_root)
    return profile.enforcement in {SandboxEnforcement.DISABLED, SandboxEnforcement.EXTERNAL} or profile.full_disk_write


async def approve_browser_permission(context, subject, command, *, request_id=None):
    return await _approve_browser_permission(context, subject, command, request_id=request_id,
        owner_tool_name="browser_control", action_digest=None)


async def approve_cua_browser_permission(context, subject, command, *, owner_tool_name, action_digest, request_id=None):
    return await _approve_browser_permission(context, subject, command, request_id=request_id,
        owner_tool_name=owner_tool_name, action_digest=action_digest)


async def _approve_browser_permission(context, subject, command, *, request_id, owner_tool_name, action_digest):
    """Ask for one real resource/origin; the desktop rereads policy on resume."""
    from backend.agent.tool_batch_execution import _await_approval_within_turn_deadline
    from backend.llm.base import ToolCallEvent

    if browser_permission_prompt_auto_approved(context, resource=subject.get("resource") or ""):
        return True
    if not ApprovalPolicy.from_context(context.permission).permits("mcp_elicitations"):
        raise PermissionError("Browser Use approval is unavailable under the current approval policy.")
    metadata = browser_permission_metadata(subject, command)
    request_id = request_id or "browser_permission_" + uuid4().hex
    digest = canonical_tool_request_digest("browser-use.permission", {
        "request_id": request_id, "original_request_digest": context.final_tool_request.digest,
        "subject": subject, "tool_params": metadata["tool_params"],
        **({"action_digest": action_digest} if action_digest is not None else {}),
    })
    owned = replace(context, tool_call_id=request_id, authorization_digest=digest,
        authorization_policy_identity="browser-use.permission")
    run = context.run_context
    with run.elicitations.register() if run.elicitations is not None else nullcontext():
        # Only origin approval requests carry codex_request_type in the native
        # Browser producer. Transfers, history and raw CDP remain user forms.
        response = None
        if subject["resource"] == "origin" and run.guardian_review_service is not None:
            action = GuardianAction.freeze({"tool": "mcp_tool_call", **metadata,
                "arguments": metadata["tool_params"]}, call_id=context.tool_call_id,
                approval_id=request_id, turn_id=context.turn_id, request_digest=digest,
                policy_identity="browser-use.permission", environment_id=None)
            receipt = await run.guardian_review_service.decide(action, owned)
            if receipt is not None:
                if receipt.status == "aborted" and not receipt.require_user:
                    raise asyncio.CancelledError
                response = receipt.approval_response()
        if response is None:
            if owned.emit_event is None or owned.approval_handler is None:
                raise PermissionError("Browser Use approval requires the original active approval channel.")
            event = AgentEvent.approval_request(tool_call_id=request_id, tool_name=owner_tool_name,
                args=metadata["tool_params"], request_digest=digest,
                source_thread=context.conversation_id, source_tool=owner_tool_name)
            event.data.update(request_id=request_id, conversation_id=context.conversation_id, turn_id=context.turn_id,
                policy_identity="browser-use.permission", mcp_approval=metadata)
            await owned.emit_event(event.type, event.data)
            reason = "browser_permission_failed"
            try:
                call = ToolCallEvent(id=request_id, name=owner_tool_name, arguments=metadata["tool_params"])
                response = await _await_approval_within_turn_deadline(owned.approval_handler, call, owned,
                    expected_digest=digest)
                reason = "browser_permission_resolved"
            except asyncio.CancelledError:
                reason = "browser_permission_cancelled"
                raise
            finally:
                cancelled = AgentEvent.approval_cancelled([request_id], reason=reason,
                    conversation_id=context.conversation_id)
                cancelled.data["turn_id"] = context.turn_id
                with anyio.CancelScope(shield=True):
                    await owned.emit_event(cancelled.type, cancelled.data)
        if response.get("request_digest", digest) != digest:
            raise PermissionError("The Browser Use approval no longer matches the original request.")
        if response.get("action") == "cancel":
            raise asyncio.CancelledError
        if response.get("action") == "reject" and response.get("guidance"):
            raise PermissionError(response["guidance"])
        return response.get("action") == "approve" or response.get("decision") in {"approved", "approved_for_session"}
