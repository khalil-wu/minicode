"""Controlled HTTP responses for the real embedded browser service boundary."""
from __future__ import annotations

import asyncio
from dataclasses import replace
import json

import httpx

from backend.agent.final_tool_request import FinalExecutableToolRequest
from backend.agent.code_execution_store import CodeExecutionStore
from backend.agent.run_context import RunContext
from backend.llm.base import ToolCallEvent
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.tests.support.browser_tool_fixture import browser_capture_result
from backend.tools.embedded_browser_service import EmbeddedBrowserService


ORIGIN = {"resource": "origin", "url": "https://example.com/", "origin": "https://example.com",
    "pageUrl": "https://example.com/", "decision": "ask"}
COMMAND = {"action": "get_dom", "target_id": "original-page"}


def final_context(context, arguments, *, prepared=None, name="mcp__cua_repl__js", call_id=None):
    prepared = prepared if prepared is not None else object()
    call = ToolCallEvent(id=call_id or context.tool_call_id, name=name, arguments=arguments)
    final = replace(FinalExecutableToolRequest.freeze(call), prepared_tool=prepared)
    return prepared, replace(context, tool_call_id=call.id, final_tool_request=final,
        authorization_digest=final.digest, authorization_policy_identity=final.policy_identity)


class OwnedBrowser:
    def __init__(self, monkeypatch, tmp_path):
        self.calls, self.captures, self.commands, self.releases, self.events = [], [], {}, [], []
        self.capture_entered, self.capture_release, self.command_release, self.cancel_release = (
            asyncio.Event(), asyncio.Event(), asyncio.Event(), asyncio.Event())
        self.capture_release.set()
        self.cancel_release.set()
        self.command_entered, self.wait_entered, self.cancel_entered = asyncio.Queue(), asyncio.Queue(), asyncio.Queue()
        self.operation_releases = {}
        self.decision, self.subjects, self.dynamic_subject = "allow", (), None
        self.hold_command, self.pending_commands = False, False
        self.observation_error, self.cancel_error = None, None
        run = RunContext(code_store=CodeExecutionStore())
        self.context = ToolExecutionContext(permission=PermissionContext(), workspace_root=tmp_path,
            conversation_id="original-conversation", turn_id="original-turn", tool_call_id="original-cua-call",
            metadata={"window_instance_id": "original-window"}, window_binding_token="original-binding",
            run_context=run, pending_cleanup_tasks=run.lifecycle_cleanup_tasks,
            emit_event=self.emit, approval_handler=self.approve)
        self.prepared, self.context = final_context(self.context, {"code": "await cua.getBrowser({id:'iab'})"})
        monkeypatch.setenv("MINICODE_EMBEDDED_BROWSER_ENDPOINT", "http://127.0.0.1:43123")
        monkeypatch.setenv("MINICODE_EMBEDDED_BROWSER_TOKEN", "original-token")
        original_client = httpx.AsyncClient
        transport = httpx.MockTransport(self.receive)
        monkeypatch.setattr(httpx, "AsyncClient", lambda **kwargs: original_client(**kwargs, transport=transport))
        self.service = EmbeddedBrowserService.configured()

    async def emit(self, kind, data):
        assert self.context.run_context.elicitations.paused
        self.events.append((kind, dict(data)))

    async def approve(self, _request_id):
        assert self.context.run_context.elicitations.paused
        return {"action": "approve"}

    def receipt(self, operation_id, *, completed=False):
        return {"resource_kind": "browser", "resource_id": operation_id,
            "requested": True, "acknowledged": True, "completed": completed,
            "pending": 0 if completed else 1, "retry_safe": False,
            "execution_outcome": "completed" if completed else "uncertain"}

    async def receive(self, request):
        payload = json.loads(request.content) if request.content else None
        path = request.url.path
        self.calls.append((path, payload))
        assert request.headers["authorization"] == "Bearer original-token"
        if payload is not None:
            assert payload["conversation_id"] == "original-conversation"
            assert payload["window_instance_id"] == "original-window"
            assert payload["window_binding_token"] == "original-binding"
        if path == "/v1/capture":
            self.capture_entered.set()
            await self.capture_release.wait()
            captured = browser_capture_result(payload, subjects=self.subjects, decision=self.decision)
            self.captures.append(captured)
            return httpx.Response(200, json=captured)
        if path == "/v1/health":
            return httpx.Response(200, json={"ok": True, "browserEnabled": True, "browser": "MiniCode Embedded Browser"})
        if path == "/v1/session-control":
            assert payload["action"] == "release"
            self.releases.append(payload)
            return httpx.Response(200, json={"ok": True, "released": True})
        operation_id = payload["operation_id"]
        if path == "/v1/command":
            assert payload["browser_request_capture"] in [capture["capture"] for capture in self.captures]
            self.commands[operation_id] = payload
            self.operation_releases[operation_id] = asyncio.Event()
            await self.command_entered.put(operation_id)
            if self.hold_command:
                await self.command_release.wait()
            if self.dynamic_subject is not None:
                return httpx.Response(200, json={"ok": True, "status": "approval_required",
                    "browser_approval": {"id": "original-redirect", "subject": self.dynamic_subject}})
            result = {"ok": True, "action": payload["action"], "value": "original browser result", "targets": [],
                "target": {"id": payload.get("target_id", "original-page")}}
            if self.pending_commands:
                result["cleanup_receipt"] = self.receipt(operation_id)
            return httpx.Response(200, json=result)
        assert path == "/v1/operation" and operation_id in self.commands
        if payload["action"] == "approval":
            assert payload["browser_approval_id"] == "original-redirect" and payload["accepted"]
            return httpx.Response(200, json={"ok": True, "value": "original operation resumed"})
        if payload["action"] == "cancel":
            await self.cancel_entered.put(operation_id)
            await self.cancel_release.wait()
            if self.cancel_error is not None:
                raise self.cancel_error
            return httpx.Response(200, json={"ok": True, "cleanup_receipt": self.receipt(operation_id)})
        assert payload["action"] == "wait"
        await self.wait_entered.put(operation_id)
        await self.operation_releases[operation_id].wait()
        if self.observation_error is not None:
            raise self.observation_error
        return httpx.Response(200, json={"ok": True, "cleanup_receipt": self.receipt(operation_id, completed=True)})

    async def close(self):
        self.capture_release.set()
        self.command_release.set()
        self.cancel_release.set()
        for event in self.operation_releases.values():
            event.set()
        while tasks := tuple(self.context.pending_cleanup_tasks):
            await asyncio.gather(*tasks, return_exceptions=True)
