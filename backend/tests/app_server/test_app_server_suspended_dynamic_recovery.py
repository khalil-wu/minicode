"""Cold recovery before and after turn admission, using real Responses HTTP and app-server WS.

Codex 37103d7f: core/src/tasks/admission.rs, core/src/session/turn_suspension.rs and
app-server-protocol/src/protocol/thread_history.rs (materialized item lifecycle).
"""
from __future__ import annotations

import asyncio
import json
from contextlib import asynccontextmanager

import httpx
import pytest
import pytest_asyncio

from backend.agent.runtime import AgentRuntime
from backend.app_server.service import AppServerService
from backend.conversations.repository import ConversationRepository
from backend.llm.openai_adapter import OpenAIAdapter
from backend.tests.support.guardian_http_fixture import http_endpoint, send_sse
from backend.tests.app_server.test_app_server_message_phase import (
    _desktop_socket,
    _isolate_settings_env,
    _responses,
    _write_phase_settings,
)
from backend.tests.app_server.test_app_server_typed_text_input import _RPC
from backend.tests.turns.test_cancellation_ownership_boundaries import (
    _run_unwrapped_completed_notify,
)

PROMPT = "Call registered audit_echo"
ANSWER = ("msg_recovered", "final_answer", "Offline continuation.")


@asynccontextmanager
async def _local_provider(tmp_path, monkeypatch, respond):
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace = tmp_path / "workspace"
    runtime = AgentRuntime(metrics_file=tmp_path / "recovery/metrics.jsonl", enable_lease_heartbeat=False)
    monkeypatch.setattr("backend.agent.runtime.default_runtime", lambda: runtime)
    try:
        async with http_endpoint(respond) as endpoint, httpx.AsyncClient(trust_env=False) as client:
            _write_phase_settings(settings, workspace, endpoint)
            original_init = OpenAIAdapter.__init__

            def local_adapter(self, settings, http_client=None, **kwargs):
                assert settings.base_url.rstrip("/") == endpoint.url + "/v1" and http_client is None
                original_init(self, settings, http_client=client, **kwargs)

            monkeypatch.setattr(OpenAIAdapter, "__init__", local_adapter)
            yield endpoint
    finally:
        runtime.close(release_lease=True)


async def _wait_for_completion(receive, events, turn_id):
    async with asyncio.timeout(20):
        while not any(e.get("method") == "turn/completed" for e in events):
            await receive()
    [terminal] = [e["params"]["turn"] for e in events if e.get("method") == "turn/completed"]
    assert (terminal["id"], terminal["status"]) == (turn_id, "completed")
    return terminal


async def _history(rpc, tid, turn_id, call_id, *, recover, **options):
    return {
        "read": await rpc("thread/read", threadId=tid, includeTurns=True),
        "turns": await rpc("thread/turns/list", threadId=tid, itemsView="full"),
        "timeline": await rpc("thread/timeline/list", threadId=tid),
        "items": await rpc("thread/items/list", threadId=tid),
        "exact": await rpc("thread/items/read", threadId=tid, turnId=turn_id, itemIds=[call_id]),
        "resume": await rpc("thread/resume", threadId=tid, recoverTurn=recover, **options),
    }


@pytest_asyncio.fixture(params=[False, True], ids=["suspend", "close-error-suspend"])
async def recovered(request, tmp_path, monkeypatch, caplog):
    # Stop at the original item/completed barrier. Keep all SDK ownership and
    # durability assertions, then discard the first runtime, clock and provider.
    with monkeypatch.context() as initial:
        await _run_unwrapped_completed_notify(tmp_path, initial, caplog, "suspend", query_close_failure=request.param)
    source = json.loads((tmp_path / "sdk-unwrapped-completion-receipt.json").read_text())
    [completed] = [event["params"] for event in source["rpcNotifications"]
                   if event["method"] == "item/completed" and event["params"]["item"]["type"] == "dynamicToolCall"]
    tid, turn_id, tool = completed["threadId"], completed["turnId"], completed["item"]
    workspace, store = tmp_path / "workspace", tmp_path / "repository"
    receipt = {"tool": tool, "turnId": turn_id, "initial": source["httpRequests"][0]["body"]["input"]}

    def cold_read():
        record = ConversationRepository(base_dir=store).get_conversation(tid)
        return {"transcript": record.transcript, "history": record.context_snapshot["history"],
                "suspended": record.context_snapshot.get("app_server_suspended_turn")}

    receipt["before"] = cold_read()
    assert receipt["before"]["suspended"]["turn_id"] == turn_id
    assert receipt["before"]["transcript"] == source["finalRaw"]

    async def respond(req, reader, writer):
        assert (req.method, req.path, req.index) == ("POST", "/v1/responses", 1)
        assert "authorization" not in req.headers
        receipt["input"] = req.body["input"]
        receipt["beforeReply"] = await asyncio.to_thread(cold_read)
        await send_sse(writer, _responses([ANSWER]))

    try:
        async with _local_provider(tmp_path, monkeypatch, respond) as endpoint:
            async with _desktop_socket(workspace, store) as (rpc, receive, events):
                receipt["events"] = events
                # An unknown resume field cannot erase the suspended turn's
                # catalog. Keep the no-override path in the other variant.
                options = {"dynamicTools": []} if request.param else {}
                receipt["start"] = await _history(rpc, tid, turn_id, tool["id"], recover=True, **options)
                assert receipt["start"]["resume"]["recoveredTurn"]["id"] == turn_id
                receipt["terminal"] = await _wait_for_completion(receive, events, turn_id)
                receipt["warm"] = await _history(rpc, tid, turn_id, tool["id"], recover=False)
            async with _desktop_socket(workspace, store) as (rpc, _, events):
                receipt["reopenedEvents"] = events
                receipt["cold"] = await _history(rpc, tid, turn_id, tool["id"], recover=True)
                assert not receipt["cold"]["resume"].get("recoveredTurn")
        [req] = endpoint.requests
        assert req.closed
        assert [t.get("name") for t in req.body["tools"]].count(tool["tool"]) == 1
        receipt["after"] = cold_read()
        assert receipt["after"]["suspended"] is None
    finally:
        (tmp_path / "recovery-receipt.json").write_text(json.dumps(receipt, ensure_ascii=False, indent=2) + "\n")

    events = receipt["events"] + receipt["reopenedEvents"]
    assert not [e for e in events if e.get("method") == "item/tool/call"
                or e.get("params", {}).get("item", {}).get("type") == "dynamicToolCall"]
    assert [e["method"] for e in events if e.get("method") in {"turn/started", "turn/completed"}] == [
        "turn/started", "turn/completed",
    ]
    return receipt


def _prompt_count(messages):
    count = 0
    for message in messages:
        if message.get("role") == "user":
            content = message["content"]
            text = content if isinstance(content, str) else "".join(part.get("text", "") for part in content)
            count += text.count(PROMPT)
    return count


def test_admitted_input_is_recorded_once_across_suspend_and_recovery(recovered):
    tool = recovered["tool"]
    call, output = [item for item in recovered["input"] if item.get("call_id") == tool["id"]]
    assert (call["type"], call["name"], json.loads(call["arguments"])) == ("function_call", tool["tool"], tool["arguments"])
    assert (output["type"], output["output"]) == ("function_call_output", tool["aggregatedOutput"])
    counts = {"initial HTTP": _prompt_count(recovered["initial"]), "recovery HTTP": _prompt_count(recovered["input"])}
    for phase in ("before", "beforeReply", "after"):
        for key in ("transcript", "history"):
            counts[f"{phase} {key}"] = _prompt_count(recovered[phase][key])
    assert counts == dict.fromkeys(counts, 1)


def test_recovery_keeps_completed_dynamic_tool_before_answer(recovered):
    tool = recovered["tool"]
    [answer] = [e["params"]["item"] for e in recovered["events"] if e.get("method") == "item/completed"]
    assert (answer["id"], answer["phase"], answer["text"]) == ANSWER
    # Codex 37103d7f's emit_turn_completed_with_status sends the new answer
    # only. History and timeline still contain the original tool before it.
    assert recovered["terminal"]["itemsView"] == "summary"
    assert recovered["terminal"]["items"] == [answer]
    [user, original_tool] = recovered["start"]["read"]["thread"]["turns"][0]["items"]
    assert user["type"] == "userMessage" and original_tool == tool
    assert 0 < answer["startedAtMs"] <= answer["completedAtMs"]
    for phase in ("start", "warm", "cold"):
        views = recovered[phase]
        expected = [user, tool] if phase == "start" else [user, tool, answer]
        for turns in (views["read"]["thread"]["turns"], views["resume"]["thread"]["turns"], views["turns"]["data"]):
            [turn] = turns
            assert turn["id"] == recovered["turnId"]
            assert turn["items"] == expected, phase
        assert [entry["item"] for entry in views["items"]["data"]] == expected, phase
        assert [entry["item"] for entry in views["exact"]["data"]] == [tool], phase
        timeline = [row["item"] for row in views["timeline"]["data"] if row["type"] == "item"]
        assert [item["id"] for item in timeline] == [item["id"] for item in expected], phase
        assert timeline[1] == tool
        if phase != "start":
            assert timeline[2] == answer
    original = recovered["before"]["transcript"][-1]
    for phase in ("beforeReply", "after"):
        message = recovered[phase]["transcript"][-1]
        assert message["id"] == original["id"]
        assert message["timestamp"] == original["timestamp"]
        assert message["tool_calls"] == original["tool_calls"]
        assert message["blocks"][0] == original["blocks"][0]


@pytest.mark.asyncio
async def test_same_text_in_two_unclaimed_turns_is_recorded_once_per_turn(tmp_path, monkeypatch):
    # At turn/started the transcript already contains the user, but the SDK has
    # not yet claimed it. The previous turn's identical prompt cannot claim it.
    workspace, store = tmp_path / "workspace", tmp_path / "repository"
    workspace.mkdir()
    turns, samples = [], []

    class PauseAtStart(_RPC):
        async def notify(self, method, params):
            await super().notify(method, params)
            if method == "turn/started":
                started.set()
                await asyncio.Event().wait()

    async def respond(req, reader, writer):
        assert (req.method, req.path) == ("POST", "/v1/responses")
        assert "authorization" not in req.headers
        samples[-1]["input"] = req.body["input"]
        await send_sse(writer, _responses([(f"reply_{req.index}", "final_answer", "Acknowledged.")]))

    async with _local_provider(tmp_path, monkeypatch, respond) as endpoint:
        for count in (1, 2):
            started = asyncio.Event()
            session = PauseAtStart()
            service = AppServerService(repository=ConversationRepository(store), default_workspace=workspace)
            try:
                if count == 1:
                    thread = await service.handle_thread_start({"cwd": str(workspace), "approvalPolicy": "never"}, session)
                    tid = thread["thread"]["id"]
                else:
                    await service.handle_thread_resume({"threadId": tid}, session)
                result = await service.handle_turn_start({"threadId": tid, "input": [{"type": "text", "text": PROMPT}]}, session)
                turn_id = result["turn"]["id"]
                assert turn_id not in turns
                turns.append(turn_id)
                await asyncio.wait_for(started.wait(), 10)
                before = ConversationRepository(store).get_conversation(tid)
                assert _prompt_count(before.context_snapshot.get("history", [])) == count - 1
                assert _prompt_count(before.transcript) == count
                ack = await asyncio.wait_for(service.handle_turn_suspend_and_shutdown({"threadId": tid}, session), 10)
                assert ack == {"status": "suspended", "turnId": turn_id}
                assert not any(method == "turn/completed" for method, _ in session.events)
            finally:
                await service.shutdown()
            assert len(endpoint.requests) == count - 1
            suspended = ConversationRepository(store).get_conversation(tid)
            snapshot = suspended.context_snapshot
            assert snapshot["app_server_suspended_turn"]["turn_id"] == turn_id
            samples.append({"turnId": turn_id, "history": snapshot["history"], "transcript": suspended.transcript})
            async with _desktop_socket(workspace, store) as (rpc, receive, events):
                resumed = await rpc("thread/resume", threadId=tid, recoverTurn=True)
                assert resumed["recoveredTurn"]["id"] == turn_id
                await _wait_for_completion(receive, events, turn_id)
            after = ConversationRepository(store).get_conversation(tid)
            samples[-1]["after"] = after.context_snapshot["history"]
            (tmp_path / "unclaimed-receipt.json").write_text(json.dumps(samples, indent=2) + "\n")
            assert len(endpoint.requests) == count
            assert "app_server_suspended_turn" not in after.context_snapshot
            assert [(m["turn_id"], m["content"]) for m in after.transcript if m["role"] == "user"] == [
                (turn, PROMPT) for turn in turns
            ]
            assert [_prompt_count(samples[-1][key]) for key in ("history", "input", "after")] == [count] * 3
