"""SDK terminal events retain their meaning through RPC and persisted history."""
from copy import deepcopy
import asyncio

import pytest

from backend.agent.message import AgentEvent
from backend.agent.conversation_query_guard import conversation_query_guards
from backend.app_server.service import AppServerService
from backend.app_server.turn_bridge import ActiveTurn, run_thread_turn
from backend.config import AppConfig, LLMSettings
from backend.conversations.repository import ConversationRepository
from backend.tools.registry import ToolRegistry


@pytest.mark.asyncio
async def test_completion_allows_immediate_compaction_and_next_turn_while_delivery_is_pending(tmp_path, monkeypatch):
    from backend.tests.test_app_server_prompt_and_shell_lifecycle import _isolate_settings_env
    from backend.tests.test_app_server_wave43_parity import _make_service, _ScriptedLLM, _Step

    _isolate_settings_env(monkeypatch, tmp_path)
    service, session = _make_service(tmp_path, _ScriptedLLM([
        _Step(content="First answer"), _Step(content="Compressed answer"), _Step(content="Next answer"),
    ]))
    delivered = asyncio.Queue()
    resume_delivery = asyncio.Event()
    notify = session.notify

    async def pause_terminal(method, params):
        await notify(method, params)
        if method == "turn/completed":
            await delivered.put(params["turn"])
            await resume_delivery.wait()

    monkeypatch.setattr(session, "notify", pause_terminal)
    compact = None
    try:
        tid = (await service.handle_thread_start({"cwd": str(tmp_path)}, session))["thread"]["id"]
        request = {"threadId": tid, "input": [{"type": "text", "text": "First question"}]}
        first = (await service.handle_turn_start(request, session))["turn"]
        owner = service._active_turns[tid, first["id"]]
        async with asyncio.timeout(15):
            assert (await delivered.get())["id"] == first["id"]
            assert not owner.completed_event.is_set()
            assert not service._active_turn_ids_for(tid)
            assert conversation_query_guards().active_claim(tid) is None
            compact = asyncio.create_task(service.handle_thread_compact_start({"threadId": tid}, session))
            summary = await delivered.get()
            assert summary["status"] == "completed"
            assert conversation_query_guards().active_claim(tid) is None
            next_turn = (await service.handle_turn_start({**request, "input": "Follow-up"}, session))["turn"]
            assert next_turn["id"] != first["id"]
            assert (await delivered.get())["id"] == next_turn["id"]
            assert not service._active_turn_ids_for(tid)
            assert [
                params["status"]["type"] if method == "thread/status/changed" else method
                for method, params in session.notifications
                if method in {"thread/status/changed", "turn/started", "turn/completed"}
            ] == ["active", "turn/started", "idle", "turn/completed"] * 3
            resume_delivery.set()
            assert (await compact)["turnId"] == summary["id"]
            await owner.completed_event.wait()
    finally:
        resume_delivery.set()
        if compact is not None:
            await asyncio.gather(compact, return_exceptions=True)
        await service.shutdown()


@pytest.mark.asyncio
@pytest.mark.parametrize("recoverable,done_status,expected_status,error", [
    (True, "completed", "completed", None),
    (False, "completed", "failed", "provider detail"),
    (True, "failed", "failed", "provider detail"),
    (False, "failed", "failed", "provider detail"),
    (True, "partial", "failed", "provider detail"),
    (False, "partial", "failed", "provider detail"),
    (True, "cancelled", "interrupted", None),
    (False, "cancelled", "interrupted", None),
    (True, "task_cancel", "interrupted", None),
    (False, "task_cancel", "interrupted", None),
    (True, "cancel_event", "interrupted", None),
])
async def test_sdk_error_outcomes_match_live_and_reloaded_rpc(
    tmp_path, monkeypatch, recoverable, done_status, expected_status, error,
):
    class SDK:
        closed = False

        async def query(self, prompt, **kwargs):
            yield AgentEvent.error("provider detail", recoverable=recoverable)
            yield AgentEvent.agent_message_delta("Preserved answer", item_id="reply")
            if done_status == "task_cancel":
                raise asyncio.CancelledError()
            if done_status == "cancel_event":
                active.cancel_event.set()
                return
            yield AgentEvent.done(status=done_status, reason="api_error" if done_status == "failed" else "")

        async def aclose(self):
            self.closed = True

    class RPC:
        def __init__(self):
            self.events = []

        async def notify(self, method, params):
            self.events.append((method, deepcopy(params)))

    workspace = tmp_path / "workspace"
    workspace.mkdir()
    repository = ConversationRepository(base_dir=tmp_path / "repository")
    service = AppServerService(repository=repository, default_workspace=workspace, llm_factory=lambda _: object())
    rpc, sdk = RPC(), SDK()
    config = AppConfig(llm=LLMSettings(api_key=""))
    monkeypatch.setattr("backend.config.load_config", lambda **_: config)
    monkeypatch.setattr("backend.sdk.create_session", lambda **_: sdk)
    monkeypatch.setattr("backend.services.tool_registry_factory.build_tool_registry", lambda *_, **__: ToolRegistry())
    tid = (await service.handle_thread_start({"cwd": str(workspace)}, rpc))["thread"]["id"]
    active = ActiveTurn(tid, "turn-outcome", asyncio.Event())
    await run_thread_turn(session=rpc, service=service, thread_id=tid, turn_id="turn-outcome",
        params={"input": [{"type": "text", "text": "Check outcome"}]},
        active_turn=active)
    notifications = [params for method, params in rpc.events if method == "error"]
    assert len(notifications) == 1
    assert notifications[0]["willRetry"] is recoverable
    assert notifications[0]["error"]["message"] == "provider detail"
    finished = [params["turn"] for method, params in rpc.events if method == "turn/completed"]
    assert len(finished) == 1
    assert sdk.closed
    restored = (await service.handle_thread_read({"threadId": tid, "includeTurns": True}, rpc))["thread"]["turns"]
    for turn in (finished[0], restored[0]):
        assert turn["status"] == expected_status
        assert (turn.get("error") or {}).get("message") == error
    saved = repository.get_conversation(tid).transcript[-1]
    assert saved["content"] == "Preserved answer"
    assert saved["terminal_status"] == expected_status
    assert saved.get("failure_message") == error
