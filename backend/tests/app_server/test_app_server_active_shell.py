"""Run real model and shell subprocesses through one app-server turn."""
from __future__ import annotations

import asyncio
import os
from uuid import UUID

import pytest

from backend.conversations.repository import ConversationRepository
from backend.tests.support.guardian_http_fixture import http_endpoint, send_sse
from backend.tests.app_server.test_app_server_message_phase import (
    _desktop_socket, _isolate_settings_env, _responses, _write_phase_settings,
)


def test_interrupted_history_marker_follows_agent_config(tmp_path):
    from backend.agent.turn_markers import interrupted_turn_history_marker
    from backend.tests.agents.test_source_agent_roles import role_stack

    assert interrupted_turn_history_marker(role_stack(tmp_path, {"interrupt_message": False})) is None
    marker = interrupted_turn_history_marker(role_stack(tmp_path, {}, version="v2"))
    assert marker["role"] == "developer" and marker["content_kind"] == "generic.turn_aborted"
    assert marker["content"].startswith("<turn_aborted>\nThe previous turn was interrupted on purpose.")


def test_contextual_response_id_is_separate_from_content_attribution():
    from backend.llm.base import LLMMessage
    from backend.llm.responses_input import message_response_item

    metadata = {"provenance": {"type": "harness", "hook": False}}
    msg = LLMMessage(role="developer", content="Interrupted", content_kind="generic.turn_aborted",
                     content_metadata={**metadata, "model_item_id": "msg_fixture"})
    item = message_response_item(msg, {"role": msg.role, "content": msg.content})
    assert item["id"] == "msg_fixture"
    assert item["internal_chat_message_metadata_passthrough"] == {
        "content_item_kinds": ["generic.turn_aborted"], "content_item_metadata": [metadata],
    }
    assert msg.content_metadata == {**metadata, "model_item_id": "msg_fixture"}
    assert msg.accepted_input is None and not msg.is_user_input


@pytest.mark.asyncio
@pytest.mark.skipif(os.name != "posix", reason="POSIX shell commands and process groups")
async def test_steer_after_shell_matches_the_live_item_order_on_cold_restart(tmp_path, monkeypatch):
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    store = tmp_path / "store"
    waiting, release = asyncio.Event(), asyncio.Event()

    async def respond(request, reader, writer):
        if request.index == 1:
            waiting.set()
        await send_sse(writer, _responses([(f"answer-{request.index}", "final_answer", "Final answer.")]),
                       gate=release if request.index == 1 else None, reader=reader)

    async with http_endpoint(respond) as endpoint:
        _write_phase_settings(settings, workspace, endpoint)
        async with _desktop_socket(workspace, store) as (rpc, receive, events):
            tid = (await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture",
                             approvalPolicy="never"))["thread"]["id"]
            turn = await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": "First"}],
                             clientUserMessageId="same-client")
            async with asyncio.timeout(12):
                try:
                    await waiting.wait()
                    await rpc("thread/shellCommand", threadId=tid, command="printf before_steer")
                    while not any(event.get("method") == "item/completed" and
                                  event["params"]["item"]["type"] == "commandExecution" for event in events):
                        await receive()
                    assert await rpc("turn/steer", threadId=tid, expectedTurnId=turn["turn"]["id"],
                                     input=[{"type": "text", "text": "Second"}], clientUserMessageId="same-client"
                                     ) == {"turnId": turn["turn"]["id"]}
                finally:
                    release.set()
                while not any(e.get("method") == "turn/completed" for e in events):
                    await receive()
            assert len(endpoint.requests) == 2
            live = [e["params"]["item"] for e in events if e.get("method") == "item/completed"]
            assert [i["type"] for i in live] == ["userMessage", "commandExecution", "userMessage", "agentMessage"]
            assert live[0]["clientId"] == live[2]["clientId"] == "same-client" and live[0]["id"] != live[2]["id"]
            assert live[1]["aggregatedOutput"] == "before_steer"
            [warm] = (await rpc("thread/read", threadId=tid, includeTurns=True))["thread"]["turns"]
            assert warm["items"] == live
            assistant = next(msg for msg in ConversationRepository(store).get_conversation(tid).transcript
                             if msg["role"] == "assistant")
            assert assistant["timestamp"] == live[1]["startedAtMs"]
        async with _desktop_socket(workspace, store) as (rpc, receive, events):
            [cold] = (await rpc("thread/resume", threadId=tid))["thread"]["turns"]
            assert cold == warm
            items = (await rpc("thread/items/list", threadId=tid))["data"]
            timeline = (await rpc("thread/timeline/list", threadId=tid))["data"]
            for rows in (items, timeline):
                assert [x["item"] for x in rows if "item" in x] == live


@pytest.mark.asyncio
@pytest.mark.skipif(os.name != "posix", reason="POSIX shell commands and process groups")
async def test_shell_results_extend_active_sampling_without_an_extra_user_turn(tmp_path, monkeypatch):
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    store = tmp_path / "store"
    waiting, release = asyncio.Event(), asyncio.Event()

    async def respond(request, _reader, writer):
        assert (request.method, request.path) == ("POST", "/v1/responses")
        if request.index == 1:
            waiting.set()
            await asyncio.wait_for(release.wait(), 10)
        await send_sse(writer, _responses([(f"answer-{request.index}", "final_answer", f"Answer {request.index}.")]))

    async with http_endpoint(respond) as endpoint:
        _write_phase_settings(settings, workspace, endpoint)
        async with _desktop_socket(workspace, store) as (rpc, receive, events):
            thread = await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture", approvalPolicy="never")
            tid = thread["thread"]["id"]
            response = await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": "Start fixture."}])
            turn_id = response["turn"]["id"]
            commands = []
            try:
                async with asyncio.timeout(8):
                    await waiting.wait()
                    for script in ["printf first_output", "printf timed_output; exec sleep 4"]:
                        before = len(events)
                        assert await rpc("thread/shellCommand", threadId=tid, command=script, timeoutMs=450) == {}
                        while not (results := [event["params"] for event in events[before:]
                                               if event.get("method") == "item/completed"
                                               and event["params"]["item"]["type"] == "commandExecution"]):
                            await receive()
                        [result] = results
                        assert result["turnId"] == turn_id
                        assert result["contentTokenCount"] is None
                        commands.append(result["item"])
                    [active] = (await rpc("thread/read", threadId=tid, includeTurns=True))["thread"]["turns"]
                    assert active["status"] == "inProgress" and active["items"][1:] == commands
                    assert [i["exitCode"] for i in commands] == [0, -1]
                    assert "timed_output" in commands[1]["aggregatedOutput"]
                    assert len(endpoint.requests) == 1
                    assert not any(e.get("method") == "turn/completed" for e in events)
            finally:
                release.set()
            async with asyncio.timeout(10):
                while not (finished := [e["params"]["turn"] for e in events if e.get("method") == "turn/completed"]):
                    await receive()
            assert [e["method"] for e in events if e.get("method") in ("turn/started", "turn/completed")] == [
                "turn/started", "turn/completed",
            ]
            assert len(endpoint.requests) == 2
            [turn] = finished
            assert turn["id"] == turn_id and turn["status"] == "completed"
            assert [i["id"] for i in turn["items"]] == ["answer-2"]
            [warm] = (await rpc("thread/read", threadId=tid, includeTurns=True))["thread"]["turns"]
            assert [i["type"] for i in warm["items"]] == [
                "userMessage", "commandExecution", "commandExecution", "agentMessage", "agentMessage",
            ]
            assert warm["items"][1:3] == commands
            assert [i["id"] for i in warm["items"][-2:]] == ["answer-1", "answer-2"]
            for method in ("item/started", "item/completed"):
                assert [e["params"]["item"]["id"] for e in events if e.get("method") == method
                        and e["params"]["item"]["type"] == "agentMessage"] == ["answer-1", "answer-2"]

        async with _desktop_socket(workspace, store) as (rpc, receive, events):
            [cold] = (await rpc("thread/resume", threadId=tid))["thread"]["turns"]
            assert cold == warm
            await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": "After restart."}])
            async with asyncio.timeout(10):
                while not any(e.get("method") == "turn/completed" for e in events):
                    await receive()
        assert len(endpoint.requests) == 3
        command_ids = []
        for req in endpoint.requests[1:]:
            ids = [item["id"] for item in req.body["input"] if "<user_shell_command>" in str(item)]
            assert len(set(ids)) == 2 and all(key.startswith("msg_") and UUID(key[4:]).version == 7 for key in ids)
            command_ids.append(ids)
            texts = [part["text"] for item in req.body["input"] if item.get("role") in ("user", "assistant")
                     for part in item.get("content", []) if "text" in part]
            commands_sent = [text for text in texts if text.startswith("<user_shell_command>")]
            assert len(commands_sent) == 2
            assert "Output:\nfirst_output" in commands_sent[0] and "timed_output" in commands_sent[1]
            answer = texts.index("Answer 1.")
            assert texts[answer + 1:answer + 3] == commands_sent
        assert command_ids[0] == command_ids[1]
        saved = ConversationRepository(store).get_conversation(tid)
        assert [m["content"] for m in saved.transcript if m["role"] == "user"] == ["Start fixture.", "After restart."]
        assert [m["content"] for m in saved.context_snapshot["history"]
                if m.get("content_kind") == "shell.user_command"] == commands_sent


@pytest.mark.asyncio
@pytest.mark.skipif(os.name != "posix", reason="POSIX shell commands and process groups")
@pytest.mark.parametrize("interrupt", [True, False])
async def test_command_outliving_the_initial_request_has_one_owner_on_restart(tmp_path, monkeypatch, interrupt):
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    store = tmp_path / "store"
    waiting, release = asyncio.Event(), asyncio.Event()
    gate = workspace / "finish"

    async def respond(request, reader, writer):
        assert (request.method, request.path) == ("POST", "/v1/responses")
        if request.index == 1:
            waiting.set()
        await send_sse(writer, _responses([(f"answer-{request.index}", "final_answer", f"Answer {request.index}.")]),
                       gate=release if request.index == 1 else None, reader=reader)

    async with http_endpoint(respond) as endpoint:
        _write_phase_settings(settings, workspace, endpoint)
        async with _desktop_socket(workspace, store) as (rpc, receive, events):
            thread = await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture", approvalPolicy="never")
            tid = thread["thread"]["id"]
            started = await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": "Start fixture."}])
            turn_id = started["turn"]["id"]

            async def wait_for(method, kind=None):
                async with asyncio.timeout(10):
                    while not (found := [e["params"] for e in events if e.get("method") == method and (
                        kind is None or e["params"].get("item", {}).get("type") == kind
                    )]):
                        await receive()
                return found[-1]

            try:
                await asyncio.wait_for(waiting.wait(), 8)
                assert await rpc("thread/shellCommand", threadId=tid, command="printf first_result") == {}
                first = (await wait_for("item/completed", "commandExecution"))["item"]
                events_start = len(events)
                script = "printf pending; while [ ! -f finish ]; do sleep .03; done; printf ready"
                assert await rpc("thread/shellCommand", threadId=tid, command=script, timeoutMs=12000) == {}
                async with asyncio.timeout(8):
                    while not any(e.get("method") == "item/commandExecution/outputDelta"
                                  and e["params"]["delta"] == "pending" for e in events[events_start:]):
                        await receive()
                if interrupt:
                    assert await rpc("turn/interrupt", threadId=tid, turnId=turn_id) == {}
                else:
                    release.set()
                end = (await wait_for("turn/completed"))["turn"]
                assert end["id"] == turn_id
                assert end["status"] == ("interrupted" if interrupt else "completed")
            finally:
                gate.touch()
                release.set()
            async with asyncio.timeout(8):
                while not (last := [e["params"]["item"] for e in events[events_start:] if e.get("method") == "item/completed"
                                     and e["params"]["item"]["type"] == "commandExecution"]):
                    await receive()
            [last] = last
            assert last["aggregatedOutput"] == ("command aborted by user" if interrupt else "pendingready")
            assert last["exitCode"] == (-1 if interrupt else 0)
            ordering = [e["method"] for e in events[events_start:] if e.get("method") == "turn/completed" or (
                e.get("method") == "item/completed" and e["params"]["item"]["type"] == "commandExecution"
            )]
            assert ordering == (["item/completed", "turn/completed"] if interrupt else ["turn/completed", "item/completed"])
            [warm] = (await rpc("thread/read", threadId=tid, includeTurns=True))["thread"]["turns"]
            assert warm["status"] == end["status"]
            assert [i["type"] for i in warm["items"]] == [
                "userMessage", "commandExecution", *([] if interrupt else ["agentMessage", "agentMessage"]), "commandExecution",
            ]
            assert warm["items"][1] == first and warm["items"][-1] == last
        async with _desktop_socket(workspace, store) as (rpc, receive, events):
            [cold] = (await rpc("thread/resume", threadId=tid))["thread"]["turns"]
            assert cold == warm
            await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": "After restart."}])
            async with asyncio.timeout(10):
                while not any(e.get("method") == "turn/completed" for e in events):
                    await receive()
        assert len(endpoint.requests) == (2 if interrupt else 3)
        ids = [item["id"] for item in endpoint.requests[-1].body["input"]
               if "<user_shell_command>" in str(item) or "<turn_aborted>" in str(item)]
        assert len(set(ids)) == 2 and all(key.startswith("msg_") and UUID(key[4:]).version == 7 for key in ids)
        texts = [c["text"] for i in endpoint.requests[-1].body["input"] if i.get("role") in {"user", "assistant"}
                 for c in i["content"] if "text" in c]
        commands = [t for t in texts if t.startswith("<user_shell_command>")]
        markers = [t for t in texts if t.startswith("<turn_aborted>")]
        if interrupt:
            # The initial input was already claimed. Pending response items
            # are dropped on interruption. The cancelled process writes its
            # own output directly, before the durable interruption marker.
            [command] = commands
            [marker] = markers
            assert "command aborted by user" in command and texts.index(command) + 1 == texts.index(marker)
            assert marker.startswith("<turn_aborted>\nThe user interrupted the previous turn on purpose.")
            assert not any("first_result" in text for text in texts)
        else:
            assert not markers and len(commands) == 2
            assert "first_result" in commands[0] and "pendingready" in commands[1]
            assert texts.index(commands[0]) < texts.index("Answer 2.") < texts.index(commands[1])
