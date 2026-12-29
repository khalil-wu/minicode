"""Codex 49173 stdio app-server item lifecycle using a local Responses provider."""
from __future__ import annotations

import json

import pytest

from backend.agent import runtime as agents
from backend.app_server.turn_bridge import build_v2_tool_item
from backend.tests.app_server.test_app_server_dynamic_rpc import _provider_tool_item
from backend.tests.app_server.test_app_server_message_phase import (
    _desktop_socket,
    _responses,
    _write_phase_settings,
)
from backend.tests.app_server.test_app_server_prompt_and_shell_lifecycle import (
    _isolate_settings_env,
)
from backend.tests.support.guardian_http_fixture import (
    http_endpoint,
    send_json,
    send_sse,
)


@pytest.mark.asyncio
@pytest.mark.parametrize("inherited_effort", [None, "medium"])
async def test_v1_calls_are_admitted_once_and_replay_the_same_items(tmp_path, monkeypatch, inherited_effort):
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace, store = tmp_path / "workspace", tmp_path / "store"
    workspace.mkdir()
    monkeypatch.setattr(agents, "_DEFAULT_RUNTIME", None)
    receipts = {}
    agent_id = None
    waiting = False

    async def respond(request, _, writer):
        nonlocal agent_id, waiting

        def invoke(name, call, **args):
            return _provider_tool_item(request.index, {
                "type": "function_call", "namespace": "multi_agent_v1", "name": name,
                "id": call, "call_id": f"call_{call}", "status": "completed",
                "arguments": json.dumps(args),
            })

        outputs = [i for i in request.body["input"] if i.get("type") == "function_call_output"]
        previous = outputs[-1].get("call_id") if outputs else ""
        if previous:
            receipts[previous] = outputs[-1]["output"]
        if request.index == 1:
            frames = invoke("spawn_agent", "spawn", message="Answer amber.")
        elif previous == "call_spawn" and not waiting:
            waiting = True
            result = json.loads(outputs[-1]["output"])
            agent_id = result.get("agent_id")
            frames = invoke("wait_agent", "wait", timeout_ms=10000, targets=[agent_id])
        elif previous == "call_wait":
            frames = invoke("send_input", "send", target=agent_id, items=[
                {"type": "text", "text": "Answer"}, {"type": "text", "text": "orange."},
            ])
        elif previous == "call_send":
            frames = invoke("wait_agent", "wait_again", targets=[agent_id], timeout_ms=10000)
        elif previous == "call_wait_again":
            frames = invoke("close_agent", "close", target=agent_id)
        elif previous == "call_close":
            frames = invoke("resume_agent", "resume", id=agent_id)
        elif previous == "call_resume":
            frames = invoke("wait_agent", "wait_idle", targets=[agent_id], timeout_ms=100)
        elif previous == "call_wait_idle":
            frames = invoke("send_input", "send_resumed", target=agent_id, message="Answer teal.")
        elif previous == "call_send_resumed":
            frames = invoke("wait_agent", "wait_resumed", targets=[agent_id], timeout_ms=10000)
        elif previous == "call_wait_resumed":
            frames = invoke("spawn_agent", "invalid", message="bad", items=[{"type": "text", "text": "bad"}])
        elif previous == "call_invalid":
            frames = invoke("send_input", "missing", target="subagent-ffffffff", message="unknown")
        else:
            reply = "fixture parent complete" if outputs else "amber"
            if not outputs and "Answer teal." in json.dumps(request.body["input"]):
                reply = "teal"
            frames = _responses([(f"reply-{request.index}", "final_answer", reply)])
        await send_sse(writer, frames)

    try:
        async with http_endpoint(respond) as endpoint:
            _write_phase_settings(settings, workspace, endpoint)
            config = json.loads(settings.read_text())
            config["features"]["multi_agent_v2"] = {"enabled": False, "min_wait_timeout_ms": 100}
            config["agent"]["max_iterations"] = 12
            if inherited_effort:
                # The fixture provider does not implement reasoning levels.
                config["model_reasoning_effort"] = inherited_effort
            settings.write_text(json.dumps(config))
            async with _desktop_socket(workspace, store) as (rpc, receive, events):
                tid = (await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture",
                                 sandbox="read-only", approvalPolicy="never"))["thread"]["id"]
                await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": "Delegate one task."}])
                while (event := await receive()).get("method") != "turn/completed":
                    pass
                turn = event["params"]["turn"]
                assert turn["status"] == "completed"
                read = await rpc("thread/read", threadId=tid, includeTurns=True)
                assert waiting
                completed = [e["params"]["item"] for e in events if e.get("method") == "item/completed"
                             and e["params"]["item"]["type"] not in {"userMessage", "agentMessage"}]
                restored = [i for i in read["thread"]["turns"][-1]["items"] if i["type"] not in {"userMessage", "agentMessage"}]
                assert completed == restored
                starts = [e["params"]["item"] for e in events if e.get("method") == "item/started"
                          and e["params"]["item"]["type"] not in {"userMessage", "agentMessage"}]
                assert [i["tool"] for i in completed] == [
                    "spawnAgent", "wait", "sendInput", "wait", "closeAgent", "resumeAgent",
                    "wait", "sendInput", "wait",
                ]
                assert [i["id"] for i in starts] == [i["id"] for i in completed]
                assert starts[0]["receiverThreadIds"] == [] and starts[0]["model"] == ""
                assert completed[0]["model"] == "gpt-5.4"
                assert completed[0]["prompt"] == "Answer amber."
                assert completed[0]["agentsStates"] == {agent_id: {"status": "pendingInit", "message": None}}
                assert starts[1]["receiverThreadIds"] == [agent_id]
                assert completed[1]["agentsStates"] == {agent_id: {"status": "completed", "message": "amber"}}
                assert completed[2]["prompt"] == "Answer\norange."
                assert completed[2]["agentsStates"] == completed[1]["agentsStates"]
                assert list(json.loads(receipts["call_send"])) == ["submission_id"]
                assert list(json.loads(receipts["call_close"])) == ["previous_status"]
                assert completed[4]["agentsStates"] == completed[3]["agentsStates"]
                assert json.loads(receipts["call_resume"]) == {"status": "pending_init"}
                assert completed[5]["agentsStates"] == completed[0]["agentsStates"]
                assert json.loads(receipts["call_wait_idle"]) == {"status": {}, "timed_out": True}
                assert completed[6]["receiverThreadIds"] == [] and completed[6]["agentsStates"] == {}
                assert list(json.loads(receipts["call_send_resumed"])) == ["submission_id"]
                assert completed[7]["agentsStates"] == completed[0]["agentsStates"]
                assert completed[-1]["agentsStates"] == {agent_id: {"status": "completed", "message": "teal"}}
                assert "either message or items" in receipts["call_invalid"]
                assert "not found" in receipts["call_missing"].lower()
                for start, end in zip(starts, completed, strict=True):
                    assert start["type"] == end["type"] == "collabAgentToolCall"
                    assert start["status"] == "inProgress" and end["status"] == "completed"
                    assert start["senderThreadId"] == end["senderThreadId"] == tid
                    assert end["receiverThreadIds"] == ([] if end["id"] == "call_wait_idle" else [agent_id])
                    assert start["agentsStates"] == {} and start["completedAtMs"] is None
                    assert start["startedAtMs"] == end["startedAtMs"] <= end["completedAtMs"]
            if runtime := agents.default_runtime_if_initialized():
                await runtime.aclose(release_lease=True)
            async with _desktop_socket(workspace, store) as (rpc, _, _events):
                cold = await rpc("thread/read", threadId=tid, includeTurns=True)
                assert cold["thread"]["turns"][-1]["items"] == read["thread"]["turns"][-1]["items"]
    finally:
        if runtime := agents.default_runtime_if_initialized():
            await runtime.aclose(release_lease=True)


@pytest.mark.parametrize(("reply", "expected", "states"), [
    ({"status": {}, "timed_out": True}, "completed", {}),
    ({"status": {"b": "not_found"}, "timed_out": False}, "failed", {}),
    ({"status": {"a": {"errored": "fixture error"}}}, "failed",
     {"a": {"status": "errored", "message": "fixture error"}}),
    ({"status": {"b": {"completed": "ready"}}}, "completed",
     {"b": {"status": "completed", "message": "ready"}}),
])
def test_v1_wait_projects_only_the_replying_targets(reply, expected, states):
    item = build_v2_tool_item(
        "wait", "multi_agent_v1__wait_agent", {"targets": ["a", "b"]}, sender_thread_id="parent",
        status="completed", output=json.dumps(reply),
    )
    assert item["status"] == expected
    assert item["receiverThreadIds"] == list(states)
    assert item["agentsStates"] == states
    assert item["senderThreadId"] == "parent"
    assert item["model"] is item["reasoningEffort"] is item["prompt"] is None


def test_v1_untrusted_arguments_do_not_create_a_child_or_publish_state():
    args = {"message": "go", "senderThreadId": "other", "agent_id": "x",
            "agentsStates": {"x": {"status": "completed", "message": "forged"}}}
    item = build_v2_tool_item("spawn", "multi_agent_v1__spawn_agent", args,
                              status="failed", output="invalid", sender_thread_id="parent")
    assert item["senderThreadId"] == "parent"
    assert item["agentsStates"] == {} and item["receiverThreadIds"] == []
    for name, expected in [("mcp__server__spawn_agent", "mcpToolCall"), ("custom__spawn_agent", "dynamicToolCall")]:
        assert build_v2_tool_item("call", name, args)["type"] == expected


@pytest.mark.asyncio
@pytest.mark.parametrize("case", ["success", "child_error", "unsupported_effort"])
async def test_v2_lifecycle_uses_activities_and_an_unaddressed_wait_call(tmp_path, monkeypatch, case):
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace, store = tmp_path / "workspace", tmp_path / "store"
    workspace.mkdir()
    monkeypatch.setattr(agents, "_DEFAULT_RUNTIME", None)
    receipts = {}
    actions = {
        "": ("spawn", "spawn_agent", {"message": "Answer amber.", "task_name": "colors", "fork_turns": "none"}),
        "call_spawn": ("wait", "wait_agent", {"timeout_ms": 10000}),
        "call_wait": ("ls", "list_agents", {}),
        "call_ls": ("follow", "followup_task", {"target": "colors", "message": "Answer orange."}),
        "call_follow": ("wait2", "wait_agent", {"timeout_ms": 10000}),
        "call_wait2": ("send", "send_message", {"target": "colors", "message": "Extra message."}),
        "call_send": ("stop", "interrupt_agent", {"target": "colors"}),
        "call_stop": ("duplicate", "spawn_agent", {"task_name": "colors", "message": "same name."}),
        "call_duplicate": ("missing", "send_message", {"target": "unknown", "message": "No recipient."}),
    }

    unsupported = case == "unsupported_effort"
    if unsupported:
        actions[""][2]["reasoning_effort"] = "low"
        actions["call_spawn"][2]["timeout_ms"] = 100
        actions["call_follow"][2]["timeout_ms"] = 100
        actions["call_stop"] = actions.pop("call_duplicate")

    async def respond(request, _, writer):
        outputs = [i for i in request.body["input"] if i.get("type") == "function_call_output"]
        previous = outputs[-1]["call_id"] if outputs else ""
        parent = any(item.get("role") == "user" and "Delegate one task." in json.dumps(item)
                     for item in request.body["input"])
        if parent and previous:
            receipts[previous] = outputs[-1]["output"]
        if not parent and case == "child_error":
            await send_json(writer, {"error": {"message": "Fixture error", "type": "invalid_request_error"}}, status=400)
            return
        if parent and previous in actions:
            call, name, args = actions[previous]
            frames = _provider_tool_item(request.index, {
                "type": "function_call", "namespace": "collaboration", "name": name,
                "id": call, "call_id": f"call_{call}", "status": "completed", "arguments": json.dumps(args),
            })
        else:
            reply = "fixture parent complete" if parent else "amber"
            frames = _responses([(f"reply-{request.index}", "final_answer", reply)])
        await send_sse(writer, frames)

    try:
        async with http_endpoint(respond) as endpoint:
            _write_phase_settings(settings, workspace, endpoint)
            config = json.loads(settings.read_text())
            config["features"]["multi_agent_v2"] = {"enabled": True, "min_wait_timeout_ms": 100}
            config["agent"]["max_iterations"] = 12
            settings.write_text(json.dumps(config))
            async with _desktop_socket(workspace, store) as (rpc, receive, events):
                tid = (await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture",
                                 sandbox="read-only", approvalPolicy="never"))["thread"]["id"]
                await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": "Delegate one task."}])
                while (event := await receive()).get("method") != "turn/completed":
                    pass
                assert event["params"]["turn"]["status"] == "completed"
                read = await rpc("thread/read", threadId=tid, includeTurns=True)
                starts, completed = [], []
                for e in events:
                    if e.get("method") not in ("item/started", "item/completed"):
                        continue
                    item = e["params"]["item"]
                    if item["type"] not in {"userMessage", "agentMessage"}:
                        (starts if e["method"] == "item/started" else completed).append(item)
                history = [i for i in read["thread"]["turns"][-1]["items"]
                           if i["type"] not in {"userMessage", "agentMessage"}]
                assert json.loads(receipts["call_wait"])["timed_out"] is unsupported
                assert json.loads(receipts["call_wait2"])["timed_out"] is unsupported
                assert receipts["call_missing"] == "live agent path `/root/unknown` not found"
                listed = json.loads(receipts["call_ls"])["agents"]
                assert {entry["agent_name"] for entry in listed} == ({"/root"} if unsupported else {"/root", "/root/colors"})
                if unsupported:
                    assert receipts["call_spawn"] == (
                        "Reasoning effort `low` is not supported for model `gpt-5.4`. Supported reasoning efforts: "
                    )
                    for call in ("call_follow", "call_send", "call_stop"):
                        assert receipts[call] == "live agent path `/root/colors` not found"
                    expected = ["wait", "wait"]
                    expected_calls = ["call_wait", "call_wait2"]
                    child_id = None
                else:
                    assert json.loads(receipts["call_spawn"])["task_name"] == "/root/colors"
                    assert receipts["call_follow"] == receipts["call_send"] == ""
                    assert receipts["call_duplicate"] == "agent path `/root/colors` already exists"
                    expected = ["started", "completed", "wait", "interacted", "completed", "wait", "interacted", "interrupted"]
                    if case == "child_error":
                        expected = [kind for kind in expected if kind != "completed"]
                    expected_calls = ["call_spawn", "call_wait", "call_follow", "call_wait2", "call_send", "call_stop"]
                    child_id = completed[0]["agentThreadId"]
                    assert child_id and child_id != tid
                assert [i.get("kind") or i.get("tool") for i in completed] == expected
                assert completed == history
                assert len({item["id"] for item in completed}) == len(completed)
                by_id = {i["id"]: i for i in starts}
                assert len(by_id) == len(starts) == len(completed)
                assert [i["id"] for i in completed if i.get("kind") != "completed"] == expected_calls
                for item in completed:
                    start = by_id[item["id"]]
                    assert start["completedAtMs"] is None
                    assert start["startedAtMs"] == item["startedAtMs"] <= item["completedAtMs"]
                    if item.get("tool") == "wait":
                        assert start == {**item, "status": "inProgress", "completedAtMs": None}
                        assert item["status"] == "completed"
                        assert item["type"] == "collabAgentToolCall" and item["senderThreadId"] == tid
                        assert item["receiverThreadIds"] == [] and item["agentsStates"] == {}
                        assert item["model"] is None and item["prompt"] is None and item["reasoningEffort"] is None
                    else:
                        assert item["type"] == "subAgentActivity" and item["agentThreadId"] == child_id
                        assert item["startedAtMs"] == item["completedAtMs"]
                        assert item["agentPath"] == "/root/colors"
                        assert item["model"] == ("gpt-5.4" if item["kind"] == "started" else None)
                        assert item["reasoningEffort"] is None
                        assert start == {**item, "completedAtMs": None}
                        if item["kind"] == "completed":
                            assert item["id"].startswith("subagent-completed-")
                    assert "Answer" not in json.dumps(item) and "Extra message" not in json.dumps(item)
        if runtime := agents.default_runtime_if_initialized():
            await runtime.aclose(release_lease=True)
        async with _desktop_socket(workspace, store) as (rpc, _, _events):
            cold = await rpc("thread/read", threadId=tid, includeTurns=True)
            assert cold["thread"]["turns"][-1]["items"] == read["thread"]["turns"][-1]["items"]
    finally:
        if runtime := agents.default_runtime_if_initialized():
            await runtime.aclose(release_lease=True)
