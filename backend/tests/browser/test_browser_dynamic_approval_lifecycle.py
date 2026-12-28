"""Dynamic Browser permission waits retain their original desktop operation."""
from __future__ import annotations

import asyncio
import json

import httpx
import pytest

import backend.tools.browser_control_tool as browser
import backend.tools.embedded_browser_service as embedded_browser
from backend.agent.code_execution_store import CodeExecutionStore
from backend.agent.guardian.contract import GuardianReviewError
from backend.agent.run_context import RunContext
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.tests.support.browser_tool_fixture import browser_capture_result, execute_captured_browser
from backend.tools.base import execution_exception_result


COMMAND = {"action": "evaluate", "target_id": "original-page", "expression": "location.href = '/next'"}
SUBJECT = {"resource": "origin", "url": "https://redirect.example/", "origin": "https://redirect.example",
    "pageUrl": "https://example.com/", "decision": "ask"}


class DynamicBrowser:
    def __init__(self, monkeypatch, tmp_path, *, operation_seconds=0.15, turn_seconds=2,
                 command_delay=0, hold_resumed_operation=False, cancel_error=None):
        self.calls = []
        self.events = []
        self.capture = None
        self.command = None
        self.command_delay = command_delay
        self.hold_resumed_operation = hold_resumed_operation
        self.cancel_error = cancel_error
        self.approval_error = None
        self.emit_error = None
        self.approval_response = {"action": "approve"}
        self.approval_entered = asyncio.Event()
        self.approval_release = asyncio.Event()
        self.approval_drained = asyncio.Event()
        self.resumed = asyncio.Event()
        self.operation_release = asyncio.Event()
        self.observation_entered = asyncio.Event()
        self.settled = asyncio.Event()
        self.releases = []
        self.resume_budget = None
        self.resume_deadline = None
        self.task = None
        self.context = ToolExecutionContext(permission=PermissionContext(), workspace_root=tmp_path,
            conversation_id="original-conversation", turn_id="original-turn", tool_call_id="original-browser-call",
            metadata={"window_instance_id": "original-window"}, window_binding_token="original-binding",
            run_context=RunContext(code_store=CodeExecutionStore()), emit_event=self.emit,
            approval_handler=self.approve, cancel_event=asyncio.Event(),
            deadline_monotonic=None if turn_seconds is None else asyncio.get_running_loop().time() + turn_seconds)
        original_client = httpx.AsyncClient
        transport = httpx.MockTransport(self.receive)
        monkeypatch.setenv("MINICODE_EMBEDDED_BROWSER_ENDPOINT", "http://127.0.0.1:43123")
        monkeypatch.setenv("MINICODE_EMBEDDED_BROWSER_TOKEN", "original-token")
        monkeypatch.setattr(embedded_browser, "BROWSER_OPERATION_SECONDS", operation_seconds)
        monkeypatch.setattr(browser.httpx, "AsyncClient", lambda **kwargs: original_client(**kwargs, transport=transport))

    async def emit(self, kind, data):
        assert self.context.run_context.elicitations.paused
        if kind == "approval_request" and self.emit_error is not None:
            raise self.emit_error
        self.events.append((kind, dict(data)))

    async def approve(self, request_id):
        assert request_id == "browser_permission_original-native-redirect"
        assert self.context.run_context.elicitations.paused
        self.approval_entered.set()
        try:
            await self.approval_release.wait()
            if self.approval_error is not None:
                raise self.approval_error
            return self.approval_response
        finally:
            self.approval_drained.set()

    def receipt(self, *, completed=False):
        return {"resource_kind": "browser", "resource_id": self.command["operation_id"],
            "conversation_id": "original-conversation", "reason": "cancelled",
            "requested": True, "acknowledged": True, "completed": completed, "pending": 0 if completed else 1,
            "submitted": True, "retry_safe": False, "execution_outcome": "completed" if completed else "uncertain"}

    async def receive(self, request):
        payload = json.loads(request.content)
        path = request.url.path
        self.calls.append((path, payload))
        assert request.headers["authorization"] == "Bearer original-token"
        assert payload["conversation_id"] == "original-conversation"
        assert payload["window_instance_id"] == "original-window"
        assert payload["window_binding_token"] == "original-binding"
        if path == "/v1/capture":
            assert self.capture is None and self.command is None
            self.capture = browser_capture_result(payload)
            return httpx.Response(200, json=self.capture)
        if path == "/v1/command":
            assert self.command is None
            self.command = payload
            assert payload["browser_request_capture"] == self.capture["capture"]
            captured = json.loads(self.capture["capture"]["body"])
            assert captured["command"] == COMMAND
            assert captured["agentControl"] == {"id": payload["agent_control_id"], "turnId": "original-turn"}
            await asyncio.sleep(self.command_delay)
            return httpx.Response(200, json={"ok": True, "status": "approval_required",
                "browser_approval": {"id": "original-native-redirect", "subject": SUBJECT},
                "cleanup_receipt": self.receipt()})
        if path == "/v1/session-control":
            assert payload["action"] == "release"
            assert self.settled.is_set()
            assert payload["agent_control_id"] == self.command["agent_control_id"]
            assert payload["agent_turn_id"] == "original-turn"
            self.releases.append(payload)
            return httpx.Response(200, json={"ok": True, "released": True})
        assert path == "/v1/operation" and payload["operation_id"] == self.command["operation_id"]
        if payload["action"] == "approval":
            assert payload["browser_approval_id"] == "original-native-redirect"
            self.resume_budget = request.extensions["timeout"]["read"]
            self.resume_deadline = browser._browser_operation_timeout.get().when()
            self.resumed.set()
            if self.hold_resumed_operation:
                await self.operation_release.wait()
            if not payload["accepted"]:
                return httpx.Response(200, json={"ok": False, "status": "blocked",
                    "error": "Original redirect declined.", "cleanup_receipt": self.receipt(completed=True)})
            return httpx.Response(200, json={"ok": True, "value": "original operation resumed"})
        if payload["action"] == "cancel":
            if self.cancel_error is not None:
                raise self.cancel_error
            return httpx.Response(200, json={"ok": True, "cleanup_receipt": self.receipt()})
        assert payload["action"] == "wait"
        self.observation_entered.set()
        await self.settled.wait()
        return httpx.Response(200, json={"ok": True, "cleanup_receipt": self.receipt(completed=True)})

    def start(self):
        self.task = asyncio.create_task(execute_captured_browser(COMMAND, self.context))
        return self.task

    async def settle_retained(self, receipt):
        await asyncio.wait_for(self.observation_entered.wait(), 1)
        assert self.context.pending_cleanup_tasks
        assert receipt["pending"] == 1 and not receipt["completed"] and not receipt["retry_safe"]
        execution = self.context.run_context.browser_execution
        assert execution.receipts[self.command["operation_id"]] is receipt
        release = asyncio.create_task(execution.finish_after(()))
        try:
            await asyncio.sleep(0)
            assert not release.done() and not self.releases
            self.settled.set()
            await asyncio.wait_for(release, 1)
            assert receipt["completed"] and receipt["pending"] == 0
            assert self.context.cleanup_receipts["original-browser-call"]["completed"]
            assert not self.context.pending_cleanup_tasks and not execution.pending
            assert len(self.releases) == 1
        finally:
            self.settled.set()
            await asyncio.gather(release, return_exceptions=True)

    async def close(self):
        self.approval_release.set()
        self.operation_release.set()
        self.settled.set()
        if self.task is not None:
            self.task.cancel()
            await asyncio.gather(self.task, return_exceptions=True)
        await asyncio.gather(*tuple(self.context.pending_cleanup_tasks), return_exceptions=True)


@pytest.mark.parametrize("turn_seconds", [None, 2])
@pytest.mark.asyncio
async def test_dynamic_approval_pauses_only_the_original_operation_budget(monkeypatch, tmp_path, turn_seconds):
    case = DynamicBrowser(monkeypatch, tmp_path, turn_seconds=turn_seconds, command_delay=0.03)
    try:
        task = case.start()
        await asyncio.wait_for(case.approval_entered.wait(), 1)
        await asyncio.sleep(0.2)
        assert not task.done() and len(case.calls) == 2
        case.approval_release.set()
        result = await asyncio.wait_for(task, 1)
        assert not result.is_error and result.content == "original operation resumed"
        assert 0 < case.resume_budget <= 0.13
        assert [path for path, _ in case.calls] == ["/v1/capture", "/v1/command", "/v1/operation"]
        assert case.calls[-1][1]["accepted"] is True
        assert case.approval_drained.is_set() and not case.context.run_context.elicitations.paused
        assert not case.context.pending_cleanup_tasks
    finally:
        await case.close()


@pytest.mark.asyncio
async def test_dynamic_approval_restores_remaining_execution_time_and_retains_timeout(monkeypatch, tmp_path):
    case = DynamicBrowser(monkeypatch, tmp_path, command_delay=0.07, hold_resumed_operation=True)
    try:
        task = case.start()
        await asyncio.wait_for(case.approval_entered.wait(), 1)
        await asyncio.sleep(0.2)
        assert not task.done()
        case.approval_release.set()
        result = await asyncio.wait_for(task, 1)
        assert result.is_error and result.status == "timeout"
        assert case.resumed.is_set() and 0 < case.resume_budget <= 0.09
        assert [payload["action"] for path, payload in case.calls if path == "/v1/operation"] == ["approval", "cancel", "wait"]
        await case.settle_retained(result.cleanup_receipt)
    finally:
        await case.close()


@pytest.mark.asyncio
async def test_resumed_operation_remains_capped_by_the_original_turn_deadline(monkeypatch, tmp_path):
    case = DynamicBrowser(monkeypatch, tmp_path, operation_seconds=0.5, turn_seconds=0.22,
        hold_resumed_operation=True)
    try:
        task = case.start()
        await asyncio.wait_for(case.approval_entered.wait(), 1)
        await asyncio.sleep(0.08)
        case.approval_release.set()
        result = await asyncio.wait_for(task, 1)
        assert result.status == "timeout" and case.resumed.is_set()
        assert case.resume_deadline == case.context.deadline_monotonic
        assert 0 < case.resume_budget <= 0.15
        await case.settle_retained(result.cleanup_receipt)
    finally:
        await case.close()


@pytest.mark.asyncio
async def test_original_turn_expiry_during_approval_keeps_cleanup_without_rescheduling_an_expired_timer(monkeypatch, tmp_path):
    case = DynamicBrowser(monkeypatch, tmp_path, operation_seconds=0.3, turn_seconds=0.06)
    try:
        task = case.start()
        await asyncio.wait_for(case.approval_entered.wait(), 1)
        result = await asyncio.wait_for(task, 1)
        assert result.status == "timeout" and result.is_error
        assert not case.resumed.is_set() and case.approval_drained.is_set()
        assert not case.context.run_context.elicitations.paused
        assert case.events[-1][0] == "approval.cancelled"
        assert case.events[-1][1]["reason"] == "browser_permission_cancelled"
        assert [payload["action"] for path, payload in case.calls if path == "/v1/operation"] == ["cancel", "wait"]
        await case.settle_retained(result.cleanup_receipt)
    finally:
        await case.close()


@pytest.mark.parametrize("cancel_source", ["original_turn", "original_task"])
@pytest.mark.asyncio
async def test_cancel_during_dynamic_approval_drains_the_handler_and_preserves_the_same_operation(monkeypatch, tmp_path, cancel_source):
    case = DynamicBrowser(monkeypatch, tmp_path)
    try:
        task = case.start()
        await asyncio.wait_for(case.approval_entered.wait(), 1)
        if cancel_source == "original_turn":
            case.context.cancel_event.set()
        else:
            task.cancel()
        with pytest.raises(asyncio.CancelledError) as raised:
            await asyncio.wait_for(task, 1)
        assert case.approval_drained.is_set() and not case.context.run_context.elicitations.paused
        assert case.events[-1][1]["request_ids"] == ["browser_permission_original-native-redirect"]
        assert not case.resumed.is_set()
        await case.settle_retained(raised.value.cleanup_receipt)
    finally:
        await case.close()


@pytest.mark.parametrize("failure", ["guardian", "handler", "producer"])
@pytest.mark.parametrize("cancel_exchange", ["acknowledged", "disconnected"])
@pytest.mark.asyncio
async def test_real_approval_failure_cancels_original_operation_and_preserves_error_and_receipt(monkeypatch, tmp_path, failure, cancel_exchange):
    original = GuardianReviewError("provider", "Original reviewer disconnected") if failure == "guardian" else RuntimeError("Original approval channel closed")
    cancel_error = httpx.ConnectError("Original cancellation channel closed") if cancel_exchange == "disconnected" else None
    case = DynamicBrowser(monkeypatch, tmp_path, cancel_error=cancel_error)
    if failure == "guardian":
        class Reviewer:
            async def decide(self, action, owned):
                assert action.call_id == "original-browser-call"
                assert owned.tool_call_id == "browser_permission_original-native-redirect"
                raise original
        case.context.run_context.guardian_review_service = Reviewer()
    elif failure == "handler":
        case.approval_error = original
    else:
        case.emit_error = original
    case.approval_release.set()
    try:
        with pytest.raises(type(original)) as raised:
            await asyncio.wait_for(case.start(), 1)
        assert raised.value is original
        assert not case.resumed.is_set() and not case.context.run_context.elicitations.paused
        result = execution_exception_result(original)
        assert result.is_error and str(original) in result.content
        receipt = original.cleanup_receipt
        assert result.cleanup_receipt["resource_id"] == case.command["operation_id"]
        assert receipt["acknowledged"] is (cancel_exchange == "acknowledged")
        if cancel_error is not None:
            assert receipt["cancellation_error"] == str(cancel_error)
        if failure == "handler":
            assert case.approval_drained.is_set() and case.events[-1][1]["reason"] == "browser_permission_failed"
        await case.settle_retained(receipt)
    finally:
        await case.close()


@pytest.mark.parametrize("decision", [{"action": "reject", "guidance": "Original user declined this redirect"},
    {"action": "approve", "request_digest": "different-origin-request"}])
@pytest.mark.asyncio
async def test_real_decline_or_changed_digest_resolves_the_original_approval_without_replaying_command(monkeypatch, tmp_path, decision):
    case = DynamicBrowser(monkeypatch, tmp_path)
    case.approval_response = decision
    case.approval_release.set()
    try:
        result = await asyncio.wait_for(case.start(), 1)
        assert result.is_error and result.status == "blocked"
        assert ("Original user declined" if decision["action"] == "reject" else "exact tool request") in result.content
        assert case.calls[-1][1]["accepted"] is False
        assert [path for path, _ in case.calls] == ["/v1/capture", "/v1/command", "/v1/operation"]
        assert not case.context.pending_cleanup_tasks and not case.context.run_context.elicitations.paused
    finally:
        await case.close()
