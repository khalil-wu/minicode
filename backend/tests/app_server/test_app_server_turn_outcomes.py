"""SDK terminal events retain their meaning through RPC and persisted history."""
from copy import deepcopy
import asyncio
import os
from uuid import UUID

import pytest

from backend.agent.message import AgentEvent
from backend.agent.conversation_query_guard import conversation_query_guards
from backend.app_server.service import AppServerService
from backend.app_server.turn_bridge import ActiveTurn, _turn_summary_items, run_thread_turn
from backend.config import AppConfig, LLMSettings
from backend.conversations.repository import ConversationRepository
from backend.tools.registry import ToolRegistry


def test_summary_keeps_last_nonblank_answer_across_nonfinal_items():
    answer = {"type": "agentMessage", "id": "answer", "text": "  Full answer.  ", "phase": "final_answer"}
    other = [
        {"type": "agentMessage", "phase": "final_answer", "text": "   \n"},
        {"type": "agentMessage", "phase": "commentary", "text": "Progress"},
        {"type": "agentMessage", "phase": "partial_answer", "text": "Partial"},
        {"type": "plan", "text": "Next steps"},
    ]
    assert _turn_summary_items("completed", other) == []
    assert _turn_summary_items("completed", [answer, *other]) == [answer]
    unphased = {"type": "agentMessage", "id": "last", "text": "Last answer"}
    assert _turn_summary_items("completed", [answer, unphased, *other]) == [unphased]
    for status in ("interrupted", "failed"):
        assert _turn_summary_items(status, [answer]) == []


@pytest.mark.asyncio
async def test_standalone_shell_emits_command_separately_from_unloaded_turn(tmp_path, monkeypatch):
    from backend.tests.app_server.test_app_server_fork_lineage import _server
    from backend.tests.app_server.test_app_server_prompt_and_shell_lifecycle import _isolate_settings_env

    _isolate_settings_env(monkeypatch, tmp_path)
    async with _server(tmp_path) as rpc:
        tid = (await rpc.rpc(2, "thread/start", {"cwd": str(tmp_path)}))["thread"]["id"]
        assert await rpc.rpc(3, "thread/shellCommand", {"threadId": tid, "command": "echo shell_result"}) == {}
        end = (await rpc.wait_for_notification("turn/completed"))["params"]["turn"]
        begin = (await rpc.wait_for_notification("turn/started"))["params"]["turn"]
        assert (begin["status"], end["status"]) == ("inProgress", "completed")
        assert begin["id"] == end["id"] == begin["rootTurnId"] == end["rootTurnId"]
        assert all(t["itemsView"] == "notLoaded" and t["items"] == [] for t in (begin, end))
        [start, done] = [m["params"] for m in rpc.transport.all_messages
                         if m.get("method") in ("item/started", "item/completed")]
        assert start["turnId"] == done["turnId"] == end["id"]
        assert start["item"]["id"] == done["item"]["id"]
        command = done["item"]
        assert (command["type"], command["source"], command["exitCode"]) == ("commandExecution", "userShell", 0)
        assert command["aggregatedOutput"].strip() == "shell_result"
        assert command["commandActions"] == [{"type": "unknown", "command": "echo shell_result"}]
        assert command["command"] == start["item"]["command"]
        assert command["pluginId"] is command["scriptPath"] is None
        [turn] = (await rpc.rpc(4, "thread/read", {"threadId": tid, "includeTurns": True}))["thread"]["turns"]
        assert turn["items"] == [command]
        assert turn["id"] == end["id"] and turn["durationMs"] == end["durationMs"]
        stored = ConversationRepository(tmp_path / "store").get_conversation(tid)
        [entry] = stored.context_snapshot["history"]
        assert (entry["role"], entry["content_kind"]) == ("user", "shell.user_command")
        assert "<command>\necho shell_result\n</command>" in entry["content"] and "Output:\nshell_result" in entry["content"]
    async with _server(tmp_path) as rpc:
        [turn] = (await rpc.rpc(2, "thread/resume", {"threadId": tid}))["thread"]["turns"]
        assert turn["items"] == [command]
        [turn] = (await rpc.rpc(3, "thread/turns/list", {"threadId": tid, "itemsView": "full"}))["data"]
        assert turn["items"] == [command]
        summary = await rpc.rpc(7, "thread/turns/list", {"threadId": tid})
        assert summary["data"] == [{**turn, "itemsView": "summary", "items": []}]
        [entry] = (await rpc.rpc(4, "thread/items/list", {"threadId": tid}))["data"]
        assert entry["item"] == command
        [entry] = (await rpc.rpc(5, "thread/items/read", {
            "threadId": tid, "turnId": end["id"], "itemIds": [command["id"]],
        }))["data"]
        assert entry["item"] == command
        timeline = (await rpc.rpc(6, "thread/timeline/list", {"threadId": tid}))["data"]
        assert [row["type"] for row in timeline] == ["turnStarted", "item", "turnCompleted"]
        assert timeline[1]["item"] == command


@pytest.mark.asyncio
@pytest.mark.skipif(os.name != "posix", reason="POSIX process group and shell syntax")
@pytest.mark.parametrize("action", ["timeout-zero", "timeout-output", "interrupt", "exit-nonzero"])
async def test_user_shell_partial_output_and_terminal_history(tmp_path, monkeypatch, action):
    from backend.tests.app_server.test_app_server_fork_lineage import _server
    from backend.tests.app_server.test_app_server_prompt_and_shell_lifecycle import _isolate_settings_env

    _isolate_settings_env(monkeypatch, tmp_path)
    async with _server(tmp_path) as rpc:
        tid = (await rpc.rpc(2, "thread/start", {"cwd": str(tmp_path)}))["thread"]["id"]
        invalid = await rpc.rpc_raw(3, "thread/shellCommand", {"threadId": tid, "command": "  "})
        assert invalid["error"] == {"code": -32600, "message": "command must not be empty"}
        script = "printf started; exec sleep 4" if action != "exit-nonzero" else "printf out; printf err >&2; exit 7"
        params = {"threadId": tid, "command": script}
        if action.startswith("timeout-"):
            params["timeoutMs"] = 0 if action == "timeout-zero" else 450
        assert await rpc.rpc(4, "thread/shellCommand", params) == {}
        if action == "interrupt":
            delta = (await rpc.wait_for_notification("item/commandExecution/outputDelta"))["params"]
            assert delta["delta"] == "started"
            assert await rpc.rpc(5, "turn/interrupt", {"threadId": tid, "turnId": delta["turnId"]}) == {}
        turn = (await rpc.wait_for_notification("turn/completed"))["params"]["turn"]
        assert turn["status"] == ("interrupted" if action == "interrupt" else "completed")
        assert not turn["items"] and turn["itemsView"] == "notLoaded"
        command = (await rpc.wait_for_notification("item/completed"))["params"]["item"]
        assert command["status"] == "failed" and command["source"] == "userShell"
        if action == "exit-nonzero":
            assert command["exitCode"] == 7 and command["aggregatedOutput"] == "outerr"
        else:
            assert command["exitCode"] == -1 and command["durationMs"] == 0
            if action == "interrupt":
                assert command["aggregatedOutput"] == "command aborted by user"
                saved = ConversationRepository(tmp_path / "store").get_conversation(tid)
                result, marker = saved.context_snapshot["history"]
                assert result["content_kind"] == "shell.user_command" and command["aggregatedOutput"] in result["content"]
                assert marker["content_kind"] == "generic.turn_aborted" and marker["role"] == "user"
                assert marker["content"].startswith("<turn_aborted>\nThe user interrupted the previous turn on purpose.")
                ids = [item["content_metadata"]["model_item_id"] for item in (result, marker)]
                assert len(set(ids)) == 2 and all(key.startswith("msg_") and UUID(key[4:]).version == 7 for key in ids)
            else:
                assert "Sandbox(Timeout" in command["aggregatedOutput"]
                assert ("started" in command["aggregatedOutput"]) == (action == "timeout-output")
    async with _server(tmp_path) as rpc:
        [recovered] = (await rpc.rpc(2, "thread/resume", {"threadId": tid}))["thread"]["turns"]
        assert recovered["status"] == turn["status"] and recovered["items"] == [command]
        assert recovered["durationMs"] == turn["durationMs"]


@pytest.mark.asyncio
async def test_completion_allows_immediate_compaction_and_next_turn_while_delivery_is_pending(tmp_path, monkeypatch):
    from backend.tests.app_server.test_app_server_prompt_and_shell_lifecycle import _isolate_settings_env
    from backend.tests.app_server.test_app_server_turn_plans_and_compaction_revert import _make_service, _ScriptedLLM, _Step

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
    if expected_status == "completed":
        assert finished[0]["itemsView"] == "summary"
        assert [i["text"] for i in finished[0]["items"]] == ["Preserved answer"]
    else:
        assert finished[0]["itemsView"] == "notLoaded" and finished[0]["items"] == []
    assert sdk.closed
    restored = (await service.handle_thread_read({"threadId": tid, "includeTurns": True}, rpc))["thread"]["turns"]
    for turn in (finished[0], restored[0]):
        assert turn["status"] == expected_status
        assert (turn.get("error") or {}).get("message") == error
    saved = repository.get_conversation(tid).transcript[-1]
    assert saved["content"] == "Preserved answer"
    assert saved["terminal_status"] == expected_status
    assert saved.get("failure_message") == error
