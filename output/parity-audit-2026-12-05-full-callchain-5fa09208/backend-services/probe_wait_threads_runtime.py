"""Actual wait tool, repository, run registration and interactive waiter producers.

HTTP authentication/owner lookup and session UI notifications are fixtures.
The registered run waits on an asyncio Event instead of invoking a provider.
No real conversation, user input, desktop IPC, or external service is used.
"""
import asyncio
import hashlib
import json
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT))
from starlette.requests import Request
from backend.api import routes_app_tools as routes
from backend.conversations.repository import ConversationRepository
from backend.services import codex_app_tools_service as service
from backend.ws.approval_runtime import SessionApprovalRuntimeMixin
from backend.ws.run_manager import SessionRunManager


class SessionFixture(SessionApprovalRuntimeMixin):
    async def emit_approval_cancelled_once(self, *_args, **_kwargs):
        return []


def request(body):
    async def receive():
        return {"type": "http.request", "body": json.dumps(body).encode(), "more_body": False}
    return Request({"type": "http", "method": "POST", "path": "/api/internal/app-tools/call",
                    "headers": []}, receive)


async def main():
    with tempfile.TemporaryDirectory(prefix="wait-runtime-", dir=Path(__file__).parent) as temporary:
        repo = ConversationRepository(Path(temporary) / "conversations")
        with patch("backend.memory.settings.memory_settings_for_workspace",
                   lambda _root: SimpleNamespace(generate_memories=False)):
            caller = repo.create_conversation(title="wait caller", memory_mode="disabled")
            target = repo.create_conversation(title="wait target", memory_mode="disabled")
        session = SessionFixture()
        session.session_id = ""
        session.conversation_repo = repo
        session.ws_manager = None
        session.approval_diff_cache = {}
        session.session_lifecycle = SimpleNamespace(schedule_task_runtime_update=lambda: None)
        manager = SessionRunManager(session)
        # Isolate the unrelated durable mailbox; real register/running_task_for remain intact.
        manager.stop_notification_wake_intake()
        run = asyncio.create_task(asyncio.Event().wait())
        cancel = asyncio.Event()
        manager.register(conversation_id=target.id, task=run, task_id="fixture-run",
                         cancel_event=cancel, active_conversation_id=target.id)
        observations = []

        async def invoke(timeout=80, cursor=None):
            args = {"targets": [{"threadId": target.id, "hostId": "local"}]}
            if cursor is not None:
                args["targets"][0]["afterCursor"] = cursor
            if timeout is not None:
                args["timeoutMs"] = timeout
            response = await routes.invoke_codex_app_tool_api(request({
                "name": "wait_threads", "arguments": args, "_meta": {"openai/threadId": caller.id}}))
            assert response["ok"], response
            return response["result"]

        try:
            with patch.object(routes, "_require_auth", lambda _request: None), \
                 patch.object(service, "_get_repository", lambda _repository=None: repo):
                assert manager.running_task_for(target.id) is run and not run.done()
                result = await invoke()
                assert result["timedOut"] is False and result["threads"][0]["status"] == "idle"
                observations.append({"case": "active_run_without_cursor", "actual_run_registered": True,
                                     "result": result, "expected": "wait until timeout while active"})
                cursor = result["threads"][0]["cursor"]
                control = await invoke(cursor=cursor)
                assert control["timedOut"] is True
                observations.append({"case": "unchanged_cursor_timeout_control", "result": control})
                default = await invoke(timeout=None, cursor=cursor)
                assert default["timedOut"] is False
                observations.append({"case": "omitted_timeout", "result": default,
                                     "expected_default_ms": 120000})

                for kind, flag in (("can_use_tool", "needsApproval"), ("request_user_input", "needsUserInput")):
                    request_id = "fixture-" + kind
                    session.turn_wait_state.pending_approval_payloads[request_id] = {
                        "conversation_id": target.id, "request_id": request_id,
                        "request": {"subtype": kind, "tool_name": "fixture"}}
                    waiter = asyncio.create_task(session.approval_handler(request_id))
                    await asyncio.sleep(0)
                    lane = (session.turn_wait_state.pending_approvals if kind == "can_use_tool"
                            else session.turn_wait_state.pending_user_input)
                    assert request_id in lane and not lane[request_id].done()
                    result = await invoke(cursor=cursor)
                    assert result["timedOut"] is True and result["threads"][0][flag] is False
                    observations.append({"case": kind + "_pending", "actual_waiter_pending": True,
                                         "result": result, "expected": "wake with actionable status"})
                    lane[request_id].set_result({"action": "reject"})
                    await waiter

                revision, _snapshot = repo.get_projection_context(target.id)
                committed = repo.commit_turn_projection(target.id, assistant_message={
                    "id": "fixture-progress", "turn_id": "fixture-run", "role": "assistant",
                    "content": "fixture progress", "terminal_status": "partial",
                    "termination_reason": "run_in_progress",
                    "blocks": [{"type": "text", "content": "fixture progress", "phase": "commentary"}],
                }, context_delta={"set": {}, "removed": []}, partial=True, return_record=False,
                    expected_revision=revision, summary=None)
                assert committed is not None
                assert repo.get_conversation(target.id).transcript[-1]["terminal_status"] == "partial"
                result = await invoke(cursor=cursor)
                assert not run.done() and manager.running_task_for(target.id) is run
                assert result["timedOut"] is False and result["threads"][0]["changed"] is True
                observations.append({"case": "commentary_partial_projection_while_running", "actual_run_registered": True,
                                     "actual_partial_projection_committed": True,
                                     "result": result, "expected": "commentary does not wake"})
        finally:
            session.turn_wait_state.clear_pending_waiters()
            run.cancel()
            await asyncio.gather(run, return_exceptions=True)
            manager.cleanup(conversation_id=target.id, task=run, task_id="fixture-run", cancel_event=cancel)
            await manager.shutdown_notification_wakes()
            manager.close_durable_queue()
        paths = ["backend/api/routes_app_tools.py", "backend/services/codex_app_tools_service.py",
                 "backend/conversations/models.py", "backend/conversations/repository.py",
                 "backend/ws/run_manager.py", "backend/ws/approval_runtime.py", "backend/ws/turn_wait_state.py",
                 "backend/ws/agent_runner.py"]
        output = {"scope": __doc__, "cases": observations,
                  "sha256": {path: hashlib.sha256((ROOT / path).read_bytes()).hexdigest() for path in paths}}
        Path(__file__).with_suffix(".json").write_text(json.dumps(output, ensure_ascii=False, indent=2) + "\n")
        print(json.dumps(output, ensure_ascii=False, indent=2))


asyncio.run(main())
