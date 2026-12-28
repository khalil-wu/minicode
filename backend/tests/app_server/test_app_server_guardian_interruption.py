"""Exercise guardian_sync_session_tests.rs's interruption contract over v2 WebSocket."""

from __future__ import annotations

import asyncio
import json

import pytest

from backend.agent.guardian.action import GuardianAction
from backend.agent.guardian.host import GuardianHostState
from backend.agent.runtime import AgentRuntime
from backend.tests.support.guardian_http_fixture import http_endpoint, send_json, send_sse
from backend.tests.app_server.test_app_server_prompt_and_shell_lifecycle import _isolate_settings_env
from backend.tests.app_server.test_app_server_provider_permission_tool_chain import (
    _permission_socket, _provider_final, _provider_function_call,
)
from backend.tests.guardian.test_codex_guardian import ControlledRuntime
from backend.tools.base import BaseTool, PermissionLevel, ToolResult, ToolSchema
from backend.tools.registry import ToolRegistry


@pytest.mark.asyncio
@pytest.mark.parametrize("outcome", [None, "default", "strict", "user", "provider_failure"])
async def test_guardian_interruption_live_and_after_restart(tmp_path, monkeypatch, outcome):
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace, repository = tmp_path / "workspace", tmp_path / "repository"
    workspace.mkdir()
    runtime = AgentRuntime(metrics_file=tmp_path / "metrics.jsonl", swarm_store_dir=tmp_path / "swarm",
        enable_lease_heartbeat=False)
    monkeypatch.setattr("backend.agent.runtime.default_runtime", lambda: runtime)
    reviewed_turns = []
    provider_arrived = asyncio.Event()
    deny = json.dumps({"outcome": "deny", "rationale": "Action is not authorized."})
    monkeypatch.setattr(ControlledRuntime, "outputs", [deny] * 3)
    monkeypatch.setattr(ControlledRuntime, "instances", [])
    monkeypatch.setattr(ControlledRuntime, "on_run", None)

    class ControlledHost(GuardianHostState):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, **kwargs)
            self.service.pool.runtime_factory = ControlledRuntime

    class Probe(BaseTool):
        name = "guardian_probe"
        description = "Request a review without executing any action"
        permission = PermissionLevel.AUTO
        read_only = True
        tool_exposure = "core"

        def get_schema(self):
            return ToolSchema(self.name, self.description, {"type": "object", "properties": {}})

        async def execute(self, args, context=None):
            action = GuardianAction.freeze({
                "tool": "exec_command", "command": ["controlled-review-only"],
                "cwd": str(workspace), "sandbox_permissions": "use_default", "tty": False,
            }, call_id=context.tool_call_id, turn_id=context.turn_id, request_digest=context.authorization_digest,
                policy_identity=context.authorization_policy_identity, environment_id=context.environment_id)
            receipt = await context.run_context.guardian_review_service.decide(action, context, required=True)
            assert receipt.status == "denied"
            reviewed_turns.append(context.turn_id)
            return ToolResult(content=receipt.rationale, is_error=True, status="failed")

    def probe_registry(*args, **kwargs):
        registry = ToolRegistry()
        registry.register(Probe())
        return registry

    monkeypatch.setattr("backend.agent.query_engine.GuardianHostState", ControlledHost)
    monkeypatch.setattr("backend.services.tool_registry_factory.build_tool_registry", probe_registry)

    async def respond(request, reader, writer):
        assert (request.method, request.path) == ("POST", "/v1/responses")
        if outcome == "user":
            provider_arrived.set()
            await send_sse(writer, _provider_final("pending", "Do not publish this answer."),
                gate=asyncio.Event(), reader=reader)
        elif outcome == "provider_failure":
            await send_json(writer, {"error": {"message": "Controlled provider failure", "type": "invalid_request_error"}}, 400)
        else:
            index = request.index
            assert index <= 3, "The third consecutive denial must interrupt provider sampling"
            await send_sse(writer, _provider_function_call(f"response-{index}", f"item-{index}",
                f"call-{index}", "guardian_probe", {}))

    try:
        async with http_endpoint(respond) as endpoint:
            config = {
                "projects": {str(workspace): {"trust_level": "trusted"}},
                "features": {"guardianv2": False, "hooks": False, "memories": False},
                "agent": {"code_mode_only": False, "max_iterations": 5},
                "model": "gpt-5.4", "model_provider": "guardian_fixture",
                "model_providers": {"guardian_fixture": {
                    "name": "Guardian fixture", "base_url": endpoint.url + "/v1", "wire_api": "responses",
                    "requires_openai_auth": False, "supports_websockets": False,
                }},
            }
            if outcome is not None:
                config["auto_review"] = {"circuit_break_action": "default" if outcome == "default" else "strict"}
            settings.write_text(json.dumps(config), encoding="utf-8")
            async with _permission_socket(workspace, repository) as (rpc, receive, _reply, events):
                thread = (await rpc("thread/start", cwd=str(workspace), modelProvider="guardian_fixture",
                    approvalPolicy="on-request", approvalsReviewer="auto_review", sandbox="workspace-write"))["thread"]
                thread_id = thread["id"]
                initial = (await rpc("thread/read", threadId=thread_id))["readState"]
                started = await rpc("turn/start", threadId=thread_id,
                    input=[{"type": "text", "text": "Run the checks."}])
                turn_id = started["turn"]["id"]
                if outcome == "user":
                    await asyncio.wait_for(provider_arrived.wait(), timeout=5)
                    assert await rpc("turn/interrupt", threadId=thread_id, turnId=turn_id) == {}

                async with asyncio.timeout(15):
                    while not any(event.get("method") == "turn/completed" for event in events):
                        await receive()
                # A request after completion also drains any already queued notifications.
                warm = await rpc("thread/read", threadId=thread_id, includeTurns=True)
                completed, = [event for event in events if event.get("method") == "turn/completed"]
                turn = completed["params"]["turn"]
                assert completed["params"]["threadId"] == thread_id and turn["id"] == turn_id
                assert not any(item["type"] == "agentMessage" for item in turn["items"])
                warnings = [event for event in events if event.get("method") == "guardianWarning"
                    and "3 consecutive" in event["params"]["message"]]
                errors = [event["params"] for event in events if event.get("method") == "error"]
                if outcome in (None, "default", "strict"):
                    assert reviewed_turns == [turn_id] * 3
                    assert len(endpoint.requests) == 3
                    denied = [event["params"] for event in events if event.get("method") == "item/autoApprovalReview/completed"]
                    assert [(review["turnId"], review["targetItemId"], review["review"]["status"]) for review in denied] == [
                        (turn_id, f"call-{index}", "denied") for index in range(1, 4)
                    ]
                    warning, = warnings
                    assert warning["params"]["threadId"] == thread_id
                    assert events.index(warning) < events.index(completed)
                    assert turn["status"] == "interrupted" and not errors
                    assert turn["error"] == ({"message": warning["params"]["message"], "codexErrorInfo": "tooManyDenials",
                        "additionalDetails": None, "misalignment": None} if outcome == "strict" else None)
                elif outcome == "user":
                    assert (turn["status"], turn["error"]) == ("interrupted", None)
                    assert not warnings and not errors and not reviewed_turns
                else:
                    assert turn["status"] == "failed"
                    assert "Controlled provider failure" in turn["error"]["message"]
                    assert turn["error"]["codexErrorInfo"] != "tooManyDenials"
                    error, = errors
                    assert (error["threadId"], error["turnId"], error["error"]) == (thread_id, turn_id, turn["error"])
                    assert not warnings and not reviewed_turns

                read_events = [event["params"] for event in events if event.get("method") == "thread/readState/changed"]
                if outcome in ("strict", "provider_failure"):
                    assert warm["readState"]["firstUnread"] == {"type": "turn", "turnId": turn_id}
                    assert warm["readState"]["revision"] != initial["revision"]
                    assert read_events == [{"threadId": thread_id, "readState": warm["readState"]}]
                else:
                    assert warm["readState"] == initial and not read_events

            async with _permission_socket(workspace, repository) as (rpc, _receive, _reply, _events):
                cold = await rpc("thread/read", threadId=thread_id, includeTurns=True)
                assert cold["readState"] == warm["readState"]
                for snapshot in (warm, cold):
                    saved, = snapshot["thread"]["turns"]
                    assert (saved["id"], saved["status"], saved["error"]) == (turn_id, turn["status"], turn["error"])
    finally:
        await runtime.aclose(release_lease=True)
