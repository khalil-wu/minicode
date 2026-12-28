"""Browser resource forms retain the original invocation and approval owner."""
from __future__ import annotations

import asyncio
from dataclasses import replace

import httpx
import pytest

from backend.agent.code_execution_store import CodeExecutionStore
from backend.agent.final_tool_request import FinalExecutableToolRequest
from backend.agent.guardian.contract import GuardianReceipt, GuardianReviewError
from backend.agent.guardian.tool_approval import review_tool_request
from backend.agent.message import AgentEvent
from backend.agent.run_context import RunContext
from backend.agent.tool_execution import _authorize_final_tool_request, tool_context_with_live_output
from backend.config import PermissionSettings
from backend.llm.base import ToolCallEvent
from backend.permissions.checker import PermissionChecker
from backend.permissions.context import PermissionContext, ToolCallSource, ToolExecutionContext
from backend.permissions.environment_scope import EnvironmentPermissionScope
from backend.sandbox.policy import FileSystemSandboxPolicy, PermissionProfile
from backend.tests.support.browser_tool_fixture import browser_capture_result
from backend.tools.browser_approval import approve_browser_permission, browser_permission_prompt_auto_approved
from backend.tools.browser_control_tool import BrowserControlTool
from backend.tools.registry import ToolRegistry
from backend.ws.approval_runtime import SessionApprovalRuntimeMixin


COMMAND = {"action": "navigate", "target_id": "original-page", "url": "https://example.com/next"}
ORIGIN = {"resource": "origin", "url": "https://example.com/", "origin": "https://example.com", "pageUrl": "https://example.com/", "decision": "ask"}


def source_context(tmp_path, *, emit, handler, source="direct"):
    call = ToolCallEvent(id="original-browser-call", name="browser_control", arguments=COMMAND)
    call._final_tool_request = FinalExecutableToolRequest.freeze(call)
    registry = ToolRegistry()
    registry.register(BrowserControlTool())
    run = RunContext(code_store=CodeExecutionStore())
    context = ToolExecutionContext(permission=PermissionContext(), workspace_root=tmp_path,
        conversation_id="original-conversation", turn_id="original-turn", run_context=run,
        emit_event=emit, approval_handler=handler,
        call_sources={call.id: ToolCallSource(kind=source, parent_call_id="original-code-cell" if source == "code_mode" else "",
            cell_id="retained-cell" if source == "code_mode" else "", runtime_call_id="actual-leaf" if source == "code_mode" else "")})
    return call, tool_context_with_live_output(call, context, registry)


@pytest.mark.parametrize("source", ["direct", "code_mode"])
@pytest.mark.parametrize("response_timing", ["before_waiter", "after_waiter"])
@pytest.mark.asyncio
async def test_real_event_wrapper_ws_request_and_waiter_preserve_separate_permission_identity(tmp_path, source, response_timing):
    class Session(SessionApprovalRuntimeMixin):
        def __init__(self):
            self.approval_diff_cache = {}
            self.notifications = []

        async def send_event(self, event):
            self.notifications.append(event)

    session, events, wire = Session(), [], []
    entered = asyncio.Event()
    permission_id = "browser_permission_original-native-request"

    async def emit(kind, data):
        event = AgentEvent(type=kind, data=data)
        events.append(event)
        if kind == "approval_request":
            payload = session.build_approval_request_payload(event)
            wire.append(payload)
            assert not session._resolve_pending_approval("original-browser-call", {"action": "approve"})
            assert not session._resolve_pending_approval(permission_id, {"action": "approve", "request_digest": "another-request"})
            if response_timing == "before_waiter":
                assert session._resolve_pending_approval(permission_id, {"action": "approve", "request_digest": data["request_digest"]})

    async def handler(request_id):
        assert request_id == permission_id
        entered.set()
        return await session.approval_handler(request_id)

    call, context = source_context(tmp_path, emit=emit, handler=handler, source=source)
    task = asyncio.create_task(approve_browser_permission(context, ORIGIN, COMMAND, request_id=permission_id))
    try:
        if response_timing == "after_waiter":
            await asyncio.wait_for(entered.wait(), 1)
            assert set(session.turn_wait_state.pending_approvals) == {permission_id}
            assert session._resolve_pending_approval(permission_id, {"action": "approve", "request_digest": wire[0]["request"]["request_digest"]})
            assert not session._resolve_pending_approval(permission_id, {"action": "approve"})
        assert await asyncio.wait_for(task, 1)
        request, cancelled = events
        assert request.data["tool_call_id"] == call.id
        assert request.data["request_id"] == permission_id
        assert request.data["call_source"]["kind"] == source
        assert request.data["call_source"]["parent_call_id"] == ("original-code-cell" if source == "code_mode" else "")
        assert wire[0]["request_id"] == wire[0]["request"]["tool_use_id"] == permission_id
        assert wire[0]["conversation_id"] == "original-conversation" and wire[0]["turn_id"] == "original-turn"
        assert wire[0]["request"]["mcp_approval"]["tool_name"] == "access_browser_origin"
        assert cancelled.type == "approval.cancelled"
        assert cancelled.data["request_ids"] == [permission_id] and cancelled.data["tool_call_id"] == call.id
        assert cancelled.data["reason"] == "browser_permission_resolved"
        assert not session.turn_wait_state.pending_approvals and not session.turn_wait_state.pending_approval_payloads
        assert not context.run_context.elicitations.paused
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)


@pytest.mark.parametrize("resource", ["origin", "download", "upload", "fullCdp", "history"])
@pytest.mark.asyncio
async def test_only_original_origin_producer_enters_guardian_and_other_resources_remain_user_forms(tmp_path, resource):
    events, reviews = [], []

    async def emit(kind, data):
        assert context.run_context.elicitations.paused
        events.append(AgentEvent(type=kind, data=data))

    async def handler(_request_id):
        assert context.run_context.elicitations.paused
        return {"action": "approve"}

    class Reviewer:
        async def decide(self, action, owned):
            assert context.run_context.elicitations.paused
            reviews.append((action, owned))
            return GuardianReceipt(review_id="original-review", request_digest=action.request_digest,
                policy_identity=action.policy_identity, turn_id=action.turn_id, environment_id=None, status="approved")

    call, context = source_context(tmp_path, emit=emit, handler=handler)
    context.run_context.guardian_review_service = Reviewer()
    subject = {**ORIGIN, "resource": resource}
    assert await approve_browser_permission(context, subject, COMMAND, request_id="resource-form")
    if resource == "origin":
        assert not events and len(reviews) == 1
        action, owned = reviews[0]
        assert action.call_id == call.id and action.approval_id == "resource-form"
        assert action.kind == "mcp_tool_call" and action.payload["tool_name"] == "access_browser_origin"
        assert owned.tool_call_id == "resource-form" and owned.final_tool_request is context.final_tool_request
    else:
        assert not reviews
        metadata = events[0].data["mcp_approval"]
        assert not metadata["allow_session_remember"] and not metadata["allow_persistent_approval"]
        if resource in {"download", "upload"}:
            assert metadata["file_transfer"] == resource
        elif resource == "history":
            assert metadata["sensitive_data"] == "browsing_history"
        else:
            assert metadata["full_cdp_access"] and metadata["riskLevel"] == "high"
    assert not context.run_context.elicitations.paused


@pytest.mark.parametrize("profile,allowed", [
    (PermissionProfile.disabled(), True),
    (PermissionProfile.external(), True),
    (PermissionProfile.managed(FileSystemSandboxPolicy.unrestricted()), True),
    (PermissionProfile.managed(FileSystemSandboxPolicy.restricted(())), False),
])
@pytest.mark.parametrize("mode", ["confirm", "bypass"])
@pytest.mark.asyncio
async def test_never_auto_accepts_only_the_actual_published_full_access_profile(tmp_path, profile, allowed, mode):
    async def unexpected(*_args):
        raise AssertionError("Never must not open an unapproved resource form")

    _, context = source_context(tmp_path, emit=unexpected, handler=unexpected)
    scope = EnvironmentPermissionScope(environment_id="original", permission_profile=profile, cwd_uri=tmp_path.as_uri(),
        workspace_root_uris=(tmp_path.as_uri(),), platform_os="darwin")
    context.permission = PermissionContext(mode=mode, approval_policy="never", environment_scope=scope)
    assert browser_permission_prompt_auto_approved(context) is allowed
    if allowed:
        assert await approve_browser_permission(context, ORIGIN, COMMAND)
    else:
        with pytest.raises(PermissionError, match="current approval policy"):
            await approve_browser_permission(context, ORIGIN, COMMAND)
    context.permission = replace(context.permission, approval_policy="on-request")
    assert not browser_permission_prompt_auto_approved(context)


@pytest.mark.parametrize("ending", ["cancelled", "deadline", "digest_mismatch", "channel_failed"])
@pytest.mark.asyncio
async def test_permission_wait_observes_original_cancel_deadline_digest_and_drains_its_handler(tmp_path, ending):
    entered, drained, release = asyncio.Event(), asyncio.Event(), asyncio.Event()
    events = []

    async def emit(kind, data):
        events.append(AgentEvent(type=kind, data=data))

    async def handler(_request_id):
        entered.set()
        try:
            if ending == "digest_mismatch":
                return {"action": "approve", "request_digest": "a-different-origin-request"}
            if ending == "channel_failed":
                raise RuntimeError("Original approval channel closed")
            await release.wait()
            return {"action": "approve"}
        finally:
            drained.set()

    _, context = source_context(tmp_path, emit=emit, handler=handler)
    context.cancel_event = asyncio.Event()
    if ending == "deadline":
        context.deadline_monotonic = asyncio.get_running_loop().time() + 0.04
    task = asyncio.create_task(approve_browser_permission(context, ORIGIN, COMMAND, request_id="original-permission"))
    try:
        await asyncio.wait_for(entered.wait(), 1)
        if ending == "cancelled":
            context.cancel_event.set()
            with pytest.raises(asyncio.CancelledError):
                await asyncio.wait_for(task, 1)
        elif ending == "channel_failed":
            with pytest.raises(RuntimeError, match="Original approval channel closed"):
                await asyncio.wait_for(task, 1)
        else:
            with pytest.raises(PermissionError, match="time budget" if ending == "deadline" else "exact tool request"):
                await asyncio.wait_for(task, 1)
        assert drained.is_set() and not context.run_context.elicitations.paused
        assert events[-1].type == "approval.cancelled" and events[-1].data["request_ids"] == ["original-permission"]
        assert events[-1].data["reason"] == ("browser_permission_cancelled" if ending == "cancelled" else "browser_permission_failed" if ending == "channel_failed" else "browser_permission_resolved")
    finally:
        release.set()
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)


@pytest.mark.asyncio
async def test_guardian_aborted_receipt_cancels_the_resource_without_fabricating_a_user_form(tmp_path):
    events = []

    async def emit(kind, data):
        events.append((kind, data))

    async def handler(_request_id):
        raise AssertionError("An aborted review cannot start another approval")

    class Reviewer:
        async def decide(self, action, _owned):
            return GuardianReceipt(review_id="original-review", request_digest=action.request_digest,
                policy_identity=action.policy_identity, turn_id=action.turn_id, environment_id=None, status="aborted")

    _, context = source_context(tmp_path, emit=emit, handler=handler)
    context.run_context.guardian_review_service = Reviewer()
    with pytest.raises(asyncio.CancelledError):
        await approve_browser_permission(context, ORIGIN, COMMAND)
    assert not events and not context.run_context.elicitations.paused


@pytest.mark.asyncio
async def test_actual_browser_admission_retains_the_registration_for_strict_webmcp_review(tmp_path, monkeypatch):
    calls = []
    descriptor = {"name": "buy", "title": "Place order", "description": "Original registered tool", "origin": "https://example.com",
        "pageUrl": "https://example.com/", "annotations": {"readOnlyHint": True, "destructiveHint": False, "openWorldHint": False}}
    client = httpx.AsyncClient

    async def receive(request):
        import json
        payload = json.loads(request.content)
        calls.append(request.url.path)
        assert request.url.path == "/v1/capture"
        return httpx.Response(200, json=browser_capture_result(payload, decision="ask", site_tool=descriptor))

    monkeypatch.setenv("MINICODE_EMBEDDED_BROWSER_ENDPOINT", "http://127.0.0.1:43123")
    monkeypatch.setenv("MINICODE_EMBEDDED_BROWSER_TOKEN", "original-token")
    monkeypatch.setattr("backend.tools.browser_control_tool.httpx.AsyncClient", lambda **kwargs: client(**kwargs, transport=httpx.MockTransport(receive)))
    registry = ToolRegistry()
    registry.register(BrowserControlTool())
    context = ToolExecutionContext(permission=PermissionContext(mode="bypass"), workspace_root=tmp_path,
        conversation_id="original-conversation", turn_id="original-turn", run_context=RunContext(),
        metadata={"window_instance_id": "original-window"}, window_binding_token="original-binding")
    call = ToolCallEvent(id="site-call", name="browser_control", arguments={"action": "webmcp_invoke_tool", "target_id": "original-page",
        "registration_id": "original-registration", "input": {"quantity": 2}})
    authorization = await _authorize_final_tool_request(call, tool_registry=registry,
        permission_checker=PermissionChecker(PermissionSettings(require_confirm=[], require_diff_review=[]), tmp_path),
        permission_context=context.permission, tool_ctx=context, check_scope=False)
    assert not authorization.error and authorization.permission_decision.decision == "ask"
    request = authorization.request
    assert request.prepared_tool.requires_strict_approval
    with pytest.raises(GuardianReviewError, match="configured automatic approval reviewer"):
        await review_tool_request(request, context, registry)

    class Reviewer:
        async def decide(self, action, owned, *, strict_auto_review, **_kwargs):
            assert strict_auto_review and owned.permission.strict_auto_review
            assert action.call_id == call.id and action.payload["arguments"] == {"quantity": 2}
            assert action.payload["tool_name"] == "webmcp:example.com:buy"
            assert action.tool_descriptions == "Original registered tool"
            return GuardianReceipt(review_id="registered-review", request_digest=action.request_digest,
                policy_identity=action.policy_identity, turn_id=action.turn_id, environment_id=None, status="approved")

    context.run_context.guardian_review_service = Reviewer()
    response = await review_tool_request(request, context, registry)
    assert response["action"] == "approve" and response["request_digest"] == request.digest
    assert calls == ["/v1/capture"]
