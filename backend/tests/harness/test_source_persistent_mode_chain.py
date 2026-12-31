"""Codex 37103d7f persistent_mode_tests.rs and core/tests/suite/step_settings.rs."""
import asyncio
from dataclasses import replace
import hashlib
import json
import re
from pathlib import Path

import pytest

from backend.agent.context import ContextBuilder, clone_context_builder
from backend.agent.state import AgentState
from backend.app_server.service import AppServerService
from backend.conversations.repository import ConversationRepository
from backend.llm.model_runtime_definitions import _native_bundled_model_catalog
from backend.tests.support.guardian_http_fixture import classifier_events, http_endpoint, send_sse
from backend.tests.app_server.test_app_server_dynamic_rpc import _provider_tool_item
from backend.tests.app_server.test_app_server_provider_permission_tool_chain import _permission_socket, _provider_final
from backend.tests.app_server.test_app_server_message_phase import _isolate_settings_env, _write_phase_settings
from backend.tests.app_server.test_app_server_model_admission_request_chain import _native_thread_endpoint
from backend.tests.app_server.test_app_server_prompt_and_shell_lifecycle import _RpcHarness
from backend.tests.sandbox.test_native_exec_policy_chain import setup


REMOVAL = "The previously provided persistent-mode instructions no longer apply."
REPLACEMENT = "These persistent-mode instructions replace all previously provided persistent-mode instructions.\n\n"


def _block(body):
    return f"<persistent_mode>\n{body}\n</persistent_mode>"


def _wire_instructions(body):
    return [part["text"] for item in body["input"] if item.get("role") == "developer"
            for part in item["content"] if part["text"].startswith("<persistent_mode>")]


def _persistent_record(slug):
    model = next(row for row in _native_bundled_model_catalog() if row["slug"] == "gpt-5.5")
    return {**model, "slug": slug, "supported_reasoning_levels": [*model["supported_reasoning_levels"],
        {"effort": "persistent", "description": "Persistent"}],
        "model_messages": {**model["model_messages"], "persistent_instructions": f"Persistent instructions for {slug}."}}


@pytest.mark.asyncio
@pytest.mark.parametrize("first_enabled", [True, False])
async def test_native_effort_transitions_restart_and_local_compaction(tmp_path, monkeypatch, first_enabled):
    """The active selection survives resume even though the provider sees disabled."""
    template = (Path(__file__).parents[2] / "agent/codex_prompt_resources/persistent_mode.md").read_bytes()
    assert hashlib.sha256(template).hexdigest() == "919a2d44e70c4033c541662380fa09191db62efa74a304f33bd1e023e18d562c"
    template = template.replace(b"{{ async_message_tool }}", b"functions.send_user_message_async")
    assert hashlib.sha256(template).hexdigest() == "03ff9da48abb85425514c42dad1b742312bc7e2d978d2941e9d2fd90560c2a27"
    initial = _block(template.decode().strip().replace("{{ approval_request_channel }}", ""))
    removed = _block(REMOVAL)
    active = {"instructions": "1c890127903465a38925d76be989092731fbc4c5"}
    before = [("persistent", [initial]), (None, [initial])]
    if not first_enabled:
        before.insert(0, ("low", []))
    after = [(None, [initial]), ("medium", [initial, removed]), (None, [initial, removed])]
    repeated = [initial, removed, initial]
    restored = [(None, [initial, removed]), ("persistent", repeated), ("compact", repeated),
                (None, [initial]), ("high", [initial, removed])]
    tid = None
    async with _native_thread_endpoint(tmp_path, monkeypatch, "gpt-5.5", "") as (workspace, endpoint):
        for resumed_effort, turns in ((None, before), ("persistent", after), ("medium", restored)):
            repo = ConversationRepository(tmp_path / "repository")
            service = AppServerService(repository=repo, default_workspace=workspace)
            rpc = _RpcHarness(service)
            try:
                await rpc.init()
                opened = await rpc.rpc(2, "thread/resume" if tid else "thread/start",
                    {"threadId": tid} if tid else {"cwd": str(workspace), "modelProvider": "paired_local"})
                assert opened["reasoningEffort"] == resumed_effort
                tid = opened["thread"]["id"]
                for index, (effort, expected) in enumerate(turns, 3):
                    mark = len(rpc.transport.all_messages)
                    count = len(endpoint.requests)
                    text = f"Question {count}"
                    if effort == "compact":
                        await rpc.rpc(index, "thread/compact/start", {"threadId": tid})
                    else:
                        await rpc.rpc(index, "turn/start", {"threadId": tid, "input": [{"type": "text", "text": text}],
                            **({"effort": effort} if effort else {})})
                    event = await rpc.wait_for_notification("turn/completed", after_index=mark, timeout=20)
                    assert event["params"]["turn"]["status"] == "completed", event
                    assert len(endpoint.requests) == count + 1
                    body = endpoint.requests[-1].body
                    assert _wire_instructions(body) == expected
                    enabled = bool(expected) and expected[-1] == initial
                    assert (body["reasoning"]["effort"] == "disabled") == enabled
                    if count and effort in ("medium", "high", "persistent"):
                        assert body["input"][-2]["role"] == "developer"
                        assert body["input"][-2]["content"] == [{"type": "input_text", "text": expected[-1]}]
                        assert body["input"][-1]["content"][-1]["text"] == text
                    snapshot = repo.get_execution_context(tid).context_snapshot
                    assert snapshot["world_state"]["persistent_mode"] == (active if enabled else {})
            finally:
                await rpc.close()
                await service.shutdown()


@pytest.mark.asyncio
async def test_custom_model_catalog_owns_template_and_approval_channel_across_resume(tmp_path, monkeypatch):
    """core/config/mod.rs::load_catalog_json and StaticModelsManager retain the supplied ModelInfo."""
    catalog = tmp_path / "catalog.json"
    model = _persistent_record("gpt-5.5")
    tid, expected = None, []
    defaults = f'model_catalog_json = {json.dumps(str(catalog))}\n'
    async with _native_thread_endpoint(tmp_path, monkeypatch, model["slug"], defaults) as (workspace, endpoint):
        for template, tools, update in (
            ("  Ask{{ approval_request_channel }}.\n", ["send_user_message_async"], "Ask via functions.send_user_message_async."),
            ("Use {{ async_message_tool }}. Ask{{ approval_request_channel }}.", ["send_message_to_user_async"],
                REPLACEMENT + "Use functions.send_user_message_async. Ask."),
            ("Use functions.send_message_to_user_async.", ["send_message_to_user_async"],
                REPLACEMENT + "Use functions.send_message_to_user_async."),
            (" Updated{{ approval_request_channel }}.\n", ["request_user_input_async"], REPLACEMENT + "Updated."),
            ("", [], REMOVAL),
        ):
            catalog.write_text(json.dumps({"models": [{**model, "experimental_supported_tools": tools,
                "model_messages": {**model["model_messages"], "persistent_instructions": template}}]}))
            service = AppServerService(repository=ConversationRepository(tmp_path / "repository"), default_workspace=workspace)
            rpc = _RpcHarness(service)
            try:
                await rpc.init()
                opened = await rpc.rpc(2, "thread/resume" if tid else "thread/start",
                    {"threadId": tid} if tid else {"cwd": str(workspace), "modelProvider": "paired_local"})
                assert opened["reasoningEffort"] == ("persistent" if tid else None)
                tid = opened["thread"]["id"]
                expected.append(_block(update))
                for index in (3, 4):
                    mark = len(rpc.transport.all_messages)
                    count = len(endpoint.requests)
                    await rpc.rpc(index, "turn/start", {"threadId": tid, "input": [{"type": "text", "text": f"Turn {count}"}],
                        **({"effort": "persistent"} if not count else {})})
                    event = await rpc.wait_for_notification("turn/completed", after_index=mark, timeout=20)
                    assert event["params"]["turn"]["status"] == "completed", event
                    assert len(endpoint.requests) == count + 1
                    body = endpoint.requests[-1].body
                    assert body["reasoning"]["effort"] == "disabled"
                    assert _wire_instructions(body) == expected
            finally:
                await rpc.close()
                await service.shutdown()


@pytest.mark.asyncio
@pytest.mark.parametrize("change", ["model", "effort", "policy", "disabled"])
async def test_mid_turn_settings_keep_the_issuing_request_and_restore_the_next_turn(tmp_path, monkeypatch, change):
    """core/tests/suite/step_settings.rs:2436 and session/turn.rs:547–625."""
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    original, target = _persistent_record("gpt-5.5"), _persistent_record("paired-catalog-b")
    if change == "policy":
        target["node_repl_disabled"] = True
    catalog = tmp_path / "catalog.json"
    catalog.write_text(json.dumps({"models": [original, target]}))
    received, release = asyncio.Event(), asyncio.Event()

    async def respond(request, reader, writer):
        assert request.path == "/v1/responses"
        if request.index == 1:
            received.set()
        await send_sse(writer, classifier_events(request.index, encrypted=False),
            gate=release if request.index == 1 else None, reader=reader)

    async with http_endpoint(respond) as endpoint:
        _write_phase_settings(settings, workspace, endpoint)
        config = json.loads(settings.read_text())
        config.update(model=original["slug"], model_catalog_json=str(catalog))
        config["features"].update(step_model_switching=change != "disabled", instant_interrupt=False)
        settings.write_text(json.dumps(config))
        service = AppServerService(repository=ConversationRepository(tmp_path / "repository"), default_workspace=workspace)
        rpc = _RpcHarness(service)
        try:
            await rpc.init()
            opened = await rpc.rpc(2, "thread/start", {"cwd": str(workspace), "modelProvider": "phase_fixture"})
            thread = {"threadId": opened["thread"]["id"]}
            listing = await rpc.rpc(3, "model/list", {"modelProvider": "phase_fixture", "includeHidden": True})
            assert [item["id"] for item in listing["data"]] == [original["slug"], target["slug"]]
            mark = len(rpc.transport.all_messages)
            started = await rpc.rpc(4, "turn/start", {**thread, "effort": "persistent",
                "input": [{"type": "text", "text": "Start"}]})
            current = {**thread, "turnId": started["turn"]["id"]}
            await asyncio.wait_for(received.wait(), 20)
            update = {"effort": "low"} if change == "effort" else {"model": target["slug"]}
            result = await rpc.rpc_raw(5, "turn/settings/update", {**current, **update})
            if change in ("policy", "disabled"):
                reason = "node REPL availability restriction" if change == "policy" else "step_model_switching"
                assert reason in result["error"]["message"]
            else:
                assert result["result"] == {"status": "applied"}
            assert len(endpoint.requests) == 1 and not endpoint.requests[0].closed
            await rpc.rpc(6, "turn/steer", {**current, "input": [{"type": "text", "text": "Continue"}]})
            release.set()
            done = await rpc.wait_for_notification("turn/completed", after_index=mark, timeout=20)
            assert done["params"]["turn"]["status"] == "completed"
            mark = len(rpc.transport.all_messages)
            await rpc.rpc(7, "turn/start", {**thread, "input": [{"type": "text", "text": "Next"}]})
            done = await rpc.wait_for_notification("turn/completed", after_index=mark, timeout=20)
            assert done["params"]["turn"]["status"] == "completed"
            first, second, future = [request.body for request in endpoint.requests]
            assert first["model"] == future["model"] == original["slug"]
            assert first["reasoning"]["effort"] == future["reasoning"]["effort"] == "disabled"
            assert second["model"] == (target["slug"] if change == "model" else original["slug"])
            assert second["reasoning"]["effort"] == ("low" if change == "effort" else "disabled")
            initial = original["model_messages"]["persistent_instructions"]
            expected = [_block(initial)]
            assert _wire_instructions(first) == expected
            if change in ("model", "effort"):
                expected.append(_block(REPLACEMENT + target["model_messages"]["persistent_instructions"]
                    if change == "model" else REMOVAL))
                assert second["input"][-1]["content"][-1]["text"] == expected[-1]
            assert _wire_instructions(second) == expected
            if change in ("model", "effort"):
                expected.append(_block((REPLACEMENT if change == "model" else "") + initial))
                assert future["input"][-2]["content"][-1]["text"] == expected[-1]
            assert _wire_instructions(future) == expected
        finally:
            release.set()
            await rpc.close()
            await service.shutdown()


@pytest.mark.asyncio
@pytest.mark.parametrize("action", ["turn/start", "turn/steer", "turn/interrupt"])
async def test_persistent_sleep_wake_or_interrupt_and_cold_replay(tmp_path, monkeypatch, action):
    """Codex core/src/tools/handlers/sleep.rs and tools/parallel.rs:374–427,497–506."""
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace, store = tmp_path / "workspace", tmp_path / "store"
    workspace.mkdir()
    interrupted = action == "turn/interrupt"

    async def respond(request, _, writer):
        if request.index == 1:
            frames = _provider_tool_item(1, {"type": "function_call", "id": "fn1", "call_id": "sleep1",
                "status": "completed", "namespace": "clock", "name": "sleep", "arguments": '{"duration_ms":30000}'})
        else:
            frames = _provider_final(f"resp{request.index}", "Done.")
        await send_sse(writer, frames)

    async with http_endpoint(respond) as endpoint:
        _write_phase_settings(settings, workspace, endpoint)
        config = json.loads(settings.read_text())
        config["features"]["sleep_tool"] = {"mode": "always_on"}
        settings.write_text(json.dumps(config))
        async with _permission_socket(workspace, store) as (rpc, receive, _, events):
            tid = (await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture", model="gpt-5.5"))["thread"]["id"]
            first = await rpc("turn/start", threadId=tid, effort="persistent", input=[{"type": "text", "text": "Begin."}])
            turn_id = first["turn"]["id"]
            while not any(e.get("method") == "item/started" and e["params"]["item"]["type"] == "sleep" for e in events):
                assert (await receive()).get("method") != "turn/completed"
            [live] = (await rpc("thread/read", threadId=tid, includeTurns=True))["thread"]["turns"]
            assert live["status"] == "inProgress" and [i["type"] for i in live["items"]] == ["userMessage"]
            text = [{"type": "text", "text": "Continue."}]
            if interrupted:
                assert await rpc(action, threadId=tid, turnId=turn_id) == {}
            elif action == "turn/steer":
                assert await rpc(action, threadId=tid, expectedTurnId=turn_id, input=text) == {"turnId": turn_id}
            else:
                assert (await rpc(action, threadId=tid, input=text))["turn"]["id"] == turn_id
            while not (ends := [e["params"]["turn"] for e in events if e.get("method") == "turn/completed"]):
                await receive()
            [done] = ends
            assert done["id"] == turn_id and done["status"] == ("interrupted" if interrupted else "completed")
            sleeps = [e for e in events if e.get("method") in ("item/started", "item/completed")
                      and e["params"]["item"]["type"] == "sleep"]
            assert [e["method"] for e in sleeps] == (["item/started"] if interrupted else ["item/started", "item/completed"])
            assert len(endpoint.requests) == (1 if interrupted else 2)
        async with _permission_socket(workspace, store) as (rpc, receive, _, _):
            [resumed] = (await rpc("thread/resume", threadId=tid))["thread"]["turns"]
            assert resumed["status"] == done["status"]
            assert [i for i in resumed["items"] if i["type"] == "sleep"] == ([] if interrupted else [sleeps[-1]["params"]["item"]])
            await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": "After restart."}])
            while (end := await receive()).get("method") != "turn/completed":
                pass
            assert end["params"]["turn"]["status"] == "completed"
    bodies = [request.body for request in endpoint.requests]
    assert len(bodies) == (2 if interrupted else 3)
    for body in bodies:
        assert body["reasoning"]["effort"] == "disabled" and len(_wire_instructions(body)) == 1
    for body in bodies[1:]:
        [output] = [i for i in body["input"] if i["type"] == "function_call_output"]
        assert output["call_id"] == "sleep1"
        after = body["input"][body["input"].index(output) + 1]
        assert after["role"] == "user"
        if interrupted:
            assert re.fullmatch(r"aborted by user after [0-9]+[.][0-9]s", output["output"])
            assert after["content"][0]["text"].startswith("<turn_aborted>")
        else:
            assert output["output"].endswith(" seconds\nSleep interrupted by new input.")
            assert after["content"][0]["text"] == "Continue."


@pytest.mark.asyncio
@pytest.mark.parametrize("delivery", ["item_done", "terminal_only"])
@pytest.mark.parametrize("slots", [1, 2])
async def test_interrupt_preserves_running_and_queued_sleep_outputs_after_restart(tmp_path, monkeypatch, delivery, slots):
    """Codex tools/parallel.rs:281–308,374–434 includes admission in elapsed time."""
    from backend.agent import tool_batch_execution
    from backend.agent.streaming_tool_execution import StreamingToolExecution

    monkeypatch.setenv("MINICODE_MAX_TOOL_CONCURRENCY", str(slots))
    calls = [("done", 300), ("running", 30_000), ("queued", 30_000)]
    if slots == 2:
        calls.insert(0, ("parallel", 30_000))
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace, store = tmp_path / "workspace", tmp_path / "store"
    workspace.mkdir()
    loop = asyncio.get_running_loop()
    queued = loop.create_future()
    if delivery == "item_done":
        dispatch = StreamingToolExecution._dispatch

        async def observe_dispatch(self, call, *args, **kwargs):
            if call.id == "queued":
                queued.set_result(loop.time())
            await dispatch(self, call, *args, **kwargs)

        monkeypatch.setattr(StreamingToolExecution, "_dispatch", observe_dispatch)
    else:
        emit_span = tool_batch_execution._emit_tool_runtime_span

        async def observe_batch(call, context, **kwargs):
            if call.id == "queued" and kwargs["event"] == "tool.queued":
                queued.set_result(loop.time())
            await emit_span(call, context, **kwargs)

        monkeypatch.setattr(tool_batch_execution, "_emit_tool_runtime_span", observe_batch)

    async def respond(request, _, writer):
        if request.index == 1:
            items = [{"type": "function_call", "id": f"fn{i}", "call_id": name, "status": "completed",
                      "namespace": "clock", "name": "sleep", "arguments": json.dumps({"duration_ms": ms})}
                     for i, (name, ms) in enumerate(calls)]
            frames = _provider_tool_item(1, items[0])
            frames[-1]["response"]["output"] = items
            frames[1:-1] = [
                {**frame, "output_index": i} for i, item in enumerate(items)
                for frame in _provider_tool_item(1, item)[1:-1]
            ] if delivery == "item_done" else []
        else:
            frames = _provider_final(f"resp{request.index}", "Done.")
        await send_sse(writer, frames)

    async with http_endpoint(respond) as endpoint:
        _write_phase_settings(settings, workspace, endpoint)
        config = json.loads(settings.read_text())
        config["features"]["sleep_tool"] = {"mode": "always_on"}
        settings.write_text(json.dumps(config))
        async with _permission_socket(workspace, store) as (rpc, receive, _, events):
            tid = (await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture", model="gpt-5.5"))["thread"]["id"]
            first = await rpc("turn/start", threadId=tid, effort="persistent", input=[{"type": "text", "text": "Begin."}])
            while not any(e.get("method") == "item/started" and e["params"]["item"]["id"] == "running" for e in events):
                assert (await receive()).get("method") != "turn/completed"
            queued_at = await asyncio.wait_for(queued, 3)
            elapsed = loop.time() - queued_at
            assert await rpc("turn/interrupt", threadId=tid, turnId=first["turn"]["id"]) == {}
            while not (ends := [e["params"]["turn"] for e in events if e.get("method") == "turn/completed"]):
                await receive()
            [done] = ends
            assert done["status"] == "interrupted"
            sleep_events = [(e["method"], e["params"]["item"]["id"]) for e in events
                            if e.get("method") in ("item/started", "item/completed")
                            and e["params"]["item"]["type"] == "sleep"]
            if slots == 2:
                sleep_events.remove(("item/started", "parallel"))
            assert sleep_events == [("item/started", "done"), ("item/completed", "done"), ("item/started", "running")]
        async with _permission_socket(workspace, store) as (rpc, receive, _, _):
            [resumed] = (await rpc("thread/resume", threadId=tid))["thread"]["turns"]
            assert [item["id"] for item in resumed["items"] if item["type"] == "sleep"] == ["done"]
            await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": "After restart."}])
            while (end := await receive()).get("method") != "turn/completed":
                pass
            assert end["params"]["turn"]["status"] == "completed"
    _, followup = endpoint.requests
    items = followup.body["input"]
    outputs = [item for item in items if item["type"] == "function_call_output"]
    assert [item["call_id"] for item in outputs] == [name for name, _ in calls]
    for result in outputs:
        if result["call_id"] == "done":
            assert result["output"].endswith("Sleep completed.")
            continue
        match = re.fullmatch(r"aborted by user after ([0-9]+[.][0-9])s", result["output"])
        # Count admission time too, allowing nearest-tenth rounding.
        assert match and float(match[1]) >= max(0.1, elapsed - 0.05), outputs
    assert items[items.index(outputs[-1]) + 1]["content"][0]["text"].startswith("<turn_aborted>")


@pytest.mark.asyncio
@pytest.mark.parametrize("stage", ["running", "running_terminal_pair", "approval_item", "approval_terminal",
                                   "approval_with_successor",
                                   "approval_streamed_pair", "approval_queued_pair", "approval_terminal_mismatch"])
async def test_interrupted_exec_command_replays_elapsed_seconds_after_restart(tmp_path, monkeypatch, stage):
    """Codex core/src/tools/parallel.rs:374–427,497–506 before and after approval."""
    from backend.tests.commands.test_yielding_commands import python_command

    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace, store = tmp_path / "workspace", tmp_path / "store"
    workspace.mkdir()
    command = python_command("from pathlib import Path; import time; Path('ready').touch(); time.sleep(10)")

    waiting = stage.startswith("approval_")
    terminal_pair = stage in {"running_terminal_pair", "approval_with_successor"}
    expected_approvals = ["cmd1", "cmd2"] if stage == "approval_streamed_pair" else ["cmd1"]
    streamed_pair = stage in {"approval_streamed_pair", "approval_queued_pair"}
    single_slot = stage in {"running_terminal_pair", "approval_queued_pair"}
    monkeypatch.setenv("MINICODE_MAX_TOOL_CONCURRENCY", "1" if single_slot else "2")
    args = {"cmd": command, "yield_time_ms": 10000, "login": False}
    policy = {"approvalPolicy": "never", "sandbox": "danger-full-access"}
    if waiting:
        args.update(sandbox_permissions="require_escalated", justification="Request approval before running the fixture.")
        policy = {"approvalPolicy": "on-request", "sandbox": "workspace-write"}

    async def respond(request, _, writer):
        if request.index == 1:
            frames = _provider_tool_item(1, {"type": "function_call", "id": "fn1", "call_id": "cmd1",
                "status": "completed", "name": "exec_command", "arguments": json.dumps(args)})
            if streamed_pair or terminal_pair or stage == "approval_terminal_mismatch":
                second_args = dict(args, cmd=python_command("from pathlib import Path; Path('second').touch()"))
                frames[-1]["response"]["output"].append({"type": "function_call", "id": "fn2", "call_id": "cmd2",
                    "status": "completed", "name": "exec_command", "arguments": json.dumps(second_args)})
                if streamed_pair:
                    second = frames[-1]["response"]["output"][1]
                    frames[-1:-1] = [{**frame, "output_index": 1} for frame in _provider_tool_item(1, second)[1:-1]]
            if terminal_pair or stage == "approval_terminal":
                del frames[1:-1]
        else:
            frames = _provider_final(f"resp{request.index}", "Done.")
        await send_sse(writer, frames)

    async with http_endpoint(respond) as endpoint:
        _write_phase_settings(settings, workspace, endpoint)
        async with _permission_socket(workspace, store) as (rpc, receive, reply, events):
            tid = (await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture", model="gpt-5.5",
                             **policy))["thread"]["id"]
            clock = asyncio.get_running_loop().time
            started = clock()
            first = await rpc("turn/start", threadId=tid, effort="persistent", input=[{"type": "text", "text": "Begin."}])
            async with asyncio.timeout(7):
                if waiting:
                    approval_method = "item/commandExecution/requestApproval"
                    while len(requests := [e for e in events if e.get("method") == approval_method]) < len(expected_approvals):
                        assert (await receive()).get("method") != "turn/completed", events
                    assert sorted(r["params"]["itemId"] for r in requests) == expected_approvals
                    assert len({r["id"] for r in requests}) == len(requests)
                    assert all(r["params"]["turnId"] == first["turn"]["id"] for r in requests)
                    planned = [e["params"]["item"] for e in events if e.get("method") == "item/started"
                               and e["params"]["item"]["type"] == "commandExecution"]
                    assert sorted(item["id"] for item in planned) == expected_approvals
                    assert all(item["source"] == "agent" and item["processId"] is None for item in planned)
                    assert not (workspace / "ready").exists()
                else:
                    while not (workspace / "ready").exists():
                        await asyncio.sleep(.01)
            await asyncio.sleep(.2)
            assert await rpc("turn/interrupt", threadId=tid, turnId=first["turn"]["id"]) == {}
            while not (ends := [e["params"]["turn"] for e in events if e.get("method") == "turn/completed"]):
                await receive()
            [done] = ends
            elapsed = clock() - started
            assert done["id"] == first["turn"]["id"] and done["status"] == "interrupted"
            assert not (workspace / "second").exists()
            if not waiting:
                assert [e["params"]["item"]["id"] for e in events if e.get("method") == "item/started"
                        and e["params"]["item"]["type"] == "commandExecution"] == ["cmd1"]
            if waiting:
                assert [e for e in events if e.get("method") == approval_method] == requests
                resolved = [e["params"] for e in events if e.get("method") == "serverRequest/resolved"]
                assert len(resolved) == len(requests)
                for request in requests:
                    assert {"threadId": tid, "requestId": request["id"]} in resolved
                assert not any(e.get("method") == "item/completed" and e["params"]["item"]["type"] == "commandExecution"
                               for e in events)
                for request in reversed(requests):
                    await reply(request, {"decision": "accept"})
                await rpc("thread/read", threadId=tid, includeTurns=True)
                assert not (workspace / "ready").exists()
            assert len(endpoint.requests) == 1
        async with _permission_socket(workspace, store) as (rpc, receive, _, _):
            [resumed] = (await rpc("thread/resume", threadId=tid))["thread"]["turns"]
            assert resumed["status"] == "interrupted"
            commands = [i for i in resumed["items"] if i["type"] == "commandExecution"]
            if waiting:
                assert not commands
            else:
                [command_item] = commands
                assert command_item["id"] == "cmd1" and command_item["source"] == "unifiedExecStartup"
            await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": "After restart."}])
            while (end := await receive()).get("method") != "turn/completed":
                pass
            assert end["params"]["turn"]["status"] == "completed"
            if waiting:
                assert not (workspace / "ready").exists()
    _, followup = endpoint.requests
    items = followup.body["input"]
    outputs = [i for i in items if i["type"] == "function_call_output"]
    assert not (workspace / "second").exists()
    # A mismatched terminal snapshot cannot commit an extra command after OutputItemDone.
    expected_ids = ["cmd1", "cmd2"] if streamed_pair or terminal_pair else ["cmd1"]
    assert [item["call_id"] for item in outputs] == expected_ids
    for output in outputs:
        match = re.fullmatch(r"Wall time: ([0-9]+[.][0-9]) seconds\naborted by user", output["output"])
        assert match and .2 <= float(match[1]) <= elapsed + .05, output
    calls = [i for i in items if i["type"] == "function_call"]
    assert [(call["name"], call["call_id"]) for call in calls] == [("exec_command", cid) for cid in expected_ids]
    if len(outputs) == 1:
        assert items[items.index(outputs[0]) - 1] == calls[0]
    aborted, resumed_input = items[items.index(outputs[-1]) + 1:items.index(outputs[-1]) + 3]
    assert aborted["role"] == "user" and aborted["content"][0]["text"].startswith("<turn_aborted>")
    assert resumed_input["role"] == "user" and resumed_input["content"][0]["text"] == "After restart."


@pytest.mark.parametrize("native", [True, False])
def test_same_slug_profiles_only_use_the_active_catalog(tmp_path, native):
    from backend.config_helpers import get_provider_profiles
    from backend.llm.model_catalog import scoped_custom_model_catalog
    from backend.llm.model_runtime import ModelRuntime

    slug = "paired-profile-model"
    row = {**(_persistent_record(slug) if native else {"slug": slug}),
        "context_window": 126_000, "max_context_window": 126_000,
        "model_messages": {"instructions_template": "Base", "persistent_instructions": "Scoped template."},
        "experimental_supported_tools": ["send_user_message_async"],
        "supported_reasoning_levels": [{"effort": "persistent", "description": "Persistent"}],
        "default_reasoning_level": "persistent"}
    path = tmp_path / "models.json"
    path.write_text(json.dumps({"models": [row, {**row, "slug": "second-model"}]}))
    profiles = {name: {"provider": "custom", "model": slug, "wire_api": "responses",
        "base_url": f"http://127.0.0.1:{port}/v1", "available_models": [slug, slug + "-preview"]}
        for port, name in enumerate(("first", "other", "explicit"), start=10)}
    profiles["explicit"]["reasoning_effort_levels"] = ["high"]

    def config(active):
        return {"llm": {"provider": active, "provider_profiles": profiles}, "model_catalog_json": str(path)}

    runtime = ModelRuntime(settings_snapshot=config("first"), provider_configs={}, cwd=tmp_path)
    try:
        for active, inactive in (("first", "other"), ("other", "first")):
            if active == "other":
                runtime.refresh(settings_snapshot=config(active))
            with scoped_custom_model_catalog(runtime.custom_model_catalog):
                sections = get_provider_profiles(config(active), resolve_credentials=False)
            for pid, expected in ((active, ["persistent"]), (inactive, []), ("explicit", ["high"])):
                model = runtime.get_model(pid, slug)
                payload = runtime.provider_payload(pid, slug)
                assert model.reasoning_effort_levels == tuple(expected)
                assert sections[pid]["reasoning_effort_levels"] == payload["reasoning_effort_levels"] == expected
                assert payload["reasoning_effort_wire_map"] == ({"persistent": "disabled"} if pid == active else {})
                assert model.model_messages.get("persistent_instructions") == ("Scoped template." if pid == active else None)
                assert model.extra.get("experimental_supported_tools") == (row["experimental_supported_tools"] if pid == active else None)
                assert (model.context_window == row["context_window"]) == (pid == active)
                assert (runtime.get_model(pid, slug + "-preview").context_window == row["context_window"]) == (pid == active)
                assert (runtime.get_model(pid, "second-model") is not None) == (native and pid == active)
    finally:
        runtime.retire()


def test_scoped_compact_catalog_keeps_provider_overrides_and_never_lends_prompts_to_prefixes():
    from backend.llm.model_catalog import parse_custom_model_catalog_payload, scoped_custom_model_catalog
    from backend.llm.model_runtime_definitions import _base_model

    def resolve(model="sleep-local", *, declared=None, api="openai-responses"):
        return _base_model("paired_local", model, api=api, base_url="http://127.0.0.1", max_tokens=0,
            settings={"model_metadata": {model: declared}})

    raw = {"slug": "sleep-local", "context_window": 120_000, "supported_reasoning_levels": ["low", "persistent"],
        "model_messages": {"persistent_instructions": "  Ask{{ approval_request_channel }}.\n"},
        "experimental_supported_tools": ["send_user_message_async"]}
    entries = parse_custom_model_catalog_payload({"models": [raw]})
    with scoped_custom_model_catalog(entries):
        exact = resolve(declared={"model_messages": {"instructions_template": "Base"}})
        assert exact.model_messages == {"instructions_template": "Base", **raw["model_messages"]}
        assert exact.extra["experimental_supported_tools"] == raw["experimental_supported_tools"]
        assert exact.reasoning_effort_levels == ("low", "persistent")
        for messages in (None, {"persistent_instructions": ""}):
            off = resolve(declared={"model_messages": messages, "experimental_supported_tools": [],
                "default_reasoning_level": None, "supported_reasoning_levels": []})
            assert off.model_messages == messages and off.extra["experimental_supported_tools"] == []
            assert off.reasoning_effort_levels == ()
        prefix = resolve("sleep-local-other")
        assert prefix.context_window == raw["context_window"] and prefix.reasoning_effort_levels == ()
        with scoped_custom_model_catalog({}):
            other = resolve()
        for model in (prefix, other, resolve(api="openai-completions")):
            assert "persistent_instructions" not in model.model_messages
            assert "experimental_supported_tools" not in model.extra
        assert resolve().model_messages["persistent_instructions"] == raw["model_messages"]["persistent_instructions"]
    for invalid in ({"model_messages": []}, {"model_messages": {"persistent_instructions": False}},
            {"experimental_supported_tools": "send_user_message_async"}, {"experimental_supported_tools": [7]}):
        with pytest.raises(ValueError):
            parse_custom_model_catalog_payload({"models": [{**raw, **invalid}]})


@pytest.mark.asyncio
async def test_captured_model_replaces_instructions_and_retires_an_explicit_empty_template(tmp_path):
    host = setup(tmp_path)
    builder = ContextBuilder(workspace_root=host.workspace)
    state = AgentState(user_message="Keep my input.", workspace_root=host.workspace)
    await builder.start_turn(state.user_message, state)
    expected = []
    for template, supported, update in [
        ("  Ask{{ approval_request_channel }}.\n", ["send_user_message_async"], "Ask via functions.send_user_message_async."),
        ("Ask{{ approval_request_channel }}.", ["send_user_message_async"], None),
        ("Ask{{ approval_request_channel }}.", ["request_user_input_async"], REPLACEMENT + "Ask."),
        ("New instructions", [], REPLACEMENT + "New instructions"),
        ("\u2003 \t", [], REMOVAL), ("", [], None), ("Restored", [], "Restored"),
    ]:
        info = replace(host.snapshot.model_info, extra={"model_messages": {"persistent_instructions": template},
                                                       "experimental_supported_tools": supported})
        execution = replace(host.snapshot, thinking_level="persistent", model_info=info)
        builder.bind_tool_context(replace(host.context, model_execution=execution))
        messages = await builder.build(state)
        if update:
            expected.append(_block(update))
        blocks = [m for m in messages if m.content_kind == "persistent_mode.instructions"]
        assert [m.content for m in blocks] == expected
        assert all(m.role == "developer" and m.private_model_only and m.content_metadata == {
            "provenance": {"type": "harness", "hook": False}} for m in blocks)
        assert messages.index(blocks[0]) < next(i for i, m in enumerate(messages) if m.is_user_input)
        checkpoint = builder.export_snapshot()
        builder = ContextBuilder(workspace_root=host.workspace)
        builder.load_snapshot(checkpoint)
    cloned = clone_context_builder(builder)
    cloned.bind_tool_context(replace(host.context, model_execution=execution))
    cloned.start_new_context_window(state)
    assert "prefix_persistent_mode" not in cloned.export_snapshot()
    assert [m.content for m in await cloned.build(state) if m.content_kind == "persistent_mode.instructions"] == [
        _block("Restored")]


@pytest.mark.parametrize("source,internal,expected", [
    ("sdk", None, "Ask via functions.send_user_message_async."),
    ("subagent", None, "Ask."),
    ("sdk", "memory_consolidation", "Ask."),
    ("guardian", None, None),
    ("sdk", "guardian", None),
])
@pytest.mark.asyncio
async def test_approval_channel_requires_explicit_root_model_support(tmp_path, source, internal, expected):
    host = setup(tmp_path)
    info = replace(host.snapshot.model_info, extra={"experimental_supported_tools": ["send_user_message_async"],
        "model_messages": {"persistent_instructions": "Ask{{ approval_request_channel }}."}})
    execution = replace(host.snapshot, thinking_level="persistent", model_info=info)
    context = replace(host.context, model_execution=execution,
        run_context=replace(host.context.run_context, session_source=source),
        metadata={"internal_session_source": internal} if internal else {})
    builder = ContextBuilder(workspace_root=host.workspace)
    builder.bind_tool_context(context)
    messages = await builder.build("Question", AgentState(user_message="Question", workspace_root=host.workspace))
    blocks = [m.content for m in messages if m.content_kind == "persistent_mode.instructions"]
    assert blocks == ([_block(expected)] if expected else [])
    assert ("persistent_mode" in builder.export_snapshot()["world_state"]) == bool(expected)


@pytest.mark.parametrize("active", [True, False])
def test_retained_legacy_developer_fragments_require_replacement_or_removal(active):
    from backend.agent.persistent_mode_world_state import PersistentModeState
    from backend.llm.annotated_content import AnnotatedContent
    from backend.llm.base import LLMMessage
    from backend.llm.native_compaction import NATIVE_COMPACTION_TYPE

    previous = "\u2003" + _block("OLD").upper() + "\t"
    annotated = LLMMessage(role="developer", annotated_content=(
        AnnotatedContent.text("unrelated", "generic.developer_instructions", {}),
        AnnotatedContent.text(previous, "persistent_mode.instructions", {})))
    native = LLMMessage(role="assistant", provider_items=[{"type": NATIVE_COMPACTION_TYPE, "output": [
        {"type": "message", "role": "developer", "content": [{"type": "input_text", "text": previous}]}]}])
    current = PersistentModeState("current" if active else "")
    for message in (annotated, native):
        for stored in ({}, {"persistent_mode": {"instructions": 7}}):
            snapshot, update = current.render_diff(stored, None, [message])
            assert update.content == _block(REPLACEMENT + "current" if active else REMOVAL)
            assert current.render_diff({"persistent_mode": snapshot}, None, [message, update]) == (snapshot, None)
    # With no retained developer fragment an orphaned checkpoint cannot suppress admission.
    saved = {"persistent_mode": PersistentModeState("current").snapshot()}
    _, update = current.render_diff(saved, None, [LLMMessage(role="user", content=previous)])
    assert (update.content if update else None) == (_block("current") if active else None)


def _exec_pair_frames(arguments, *, streamed):
    calls = [{"type": "function_call", "id": f"fn{i}", "call_id": f"cmd{i}", "status": "completed",
              "name": "exec_command", "arguments": json.dumps(args)} for i, args in enumerate(arguments, 1)]
    frames = _provider_tool_item(1, calls[0])
    frames[-1]["response"]["output"] = calls
    if streamed:
        frames[-1:-1] = [{**f, "output_index": 1} for f in _provider_tool_item(1, calls[1])[1:-1]]
    else:
        del frames[1:-1]
    return frames


async def _await_exec_approval(root, stage):
    """Child server killed before approval or after the approved command starts."""
    with pytest.MonkeyPatch.context() as patch:
        _isolate_settings_env(patch, root)
        workspace = root / "workspace"
        async with _permission_socket(workspace, root / "store") as (rpc, receive, reply, events):
            opened = await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture", model="gpt-5.5",
                               approvalPolicy="on-request", sandbox="workspace-write")
            tid = opened["thread"]["id"]
            turn = await rpc("turn/start", threadId=tid, effort="persistent", input=[{"type": "text", "text": "Begin."}])
            while not (requests := [e for e in events if e.get("method") == "item/commandExecution/requestApproval"]):
                assert (await receive()).get("method") != "turn/completed", events
            assert [r["params"]["itemId"] for r in requests] == ["cmd1"]
            assert [e["params"]["item"]["id"] for e in events if e.get("method") == "item/started"
                    and e["params"]["item"]["type"] == "commandExecution"] == ["cmd1"]
            assert [e["method"] for e in events if e.get("method") == "item/commandExecution/requestApproval"
                    or (e.get("method") == "item/started" and e["params"]["item"]["id"] == "cmd1")] == [
                "item/started", "item/commandExecution/requestApproval",
            ]
            if stage == "running":
                await reply(requests[0], {"decision": "accept"})
                while not (workspace / "running").exists():
                    await asyncio.sleep(.01)
            print("READY", tid, turn["turn"]["id"], flush=True)
            await asyncio.Event().wait()


@pytest.mark.asyncio
@pytest.mark.parametrize("stage", ["approval", "running"])
async def test_killed_exec_approval_with_queued_call_cold_resume(tmp_path, monkeypatch, stage):
    """Codex 37103d7f thread_lifecycle.rs:1443–1456 and rollout/src/policy.rs:162–196."""
    import sys

    import psutil
    from backend.tests.commands.test_yielding_commands import python_command

    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    monkeypatch.setenv("MINICODE_MAX_TOOL_CONCURRENCY", "1")

    queued = [
        {"type": "custom_tool_call", "id": "ctc_2", "call_id": "patch", "status": "completed",
         "name": "apply_patch", "input": "*** Begin Patch\n*** Add File: unexpected\n+unexpected\n*** End Patch"},
        {"type": "tool_search_call", "id": "tsc_3", "call_id": "search", "execution": "client",
         "status": "completed", "arguments": {"query": "inspect"}},
    ]

    async def respond(request, _, writer):
        if request.index == 1:
            args = {"cmd": "touch unexpected", "login": False, "sandbox_permissions": "require_escalated",
                    "justification": "Request approval before running the fixture."}
            first = args
            if stage == "running":
                # Bound the lifetime even if both the server and the test runner exit.
                command = python_command(
                    "import os, time; from pathlib import Path\n"
                    "Path('pid').write_text(str(os.getpid()))\n"
                    "Path('pid').replace('running')\n"
                    "for _ in range(250):\n"
                    "    if Path('release').exists(): break\n"
                    "    time.sleep(.02)"
                )
                first = dict(args, cmd=command, yield_time_ms=10000)
            frames = _exec_pair_frames([first, args], streamed=True)
            if stage == "running":
                for index, item in enumerate(queued, 2):
                    frames[-1]["response"]["output"].append(item)
                    frames[-1:-1] = [{**f, "output_index": index} for f in _provider_tool_item(1, item)[1:-1]]
        else:
            frames = _provider_final("resp2", "Done.")
        await send_sse(writer, frames)

    async with http_endpoint(respond) as endpoint:
        _write_phase_settings(settings, workspace, endpoint)
        child = await asyncio.create_subprocess_exec(
            sys.executable, "-B", "-c", "import asyncio, sys, pathlib; "
            "from backend.tests.harness.test_source_persistent_mode_chain import _await_exec_approval; "
            "asyncio.run(_await_exec_approval(pathlib.Path(sys.argv[1]), sys.argv[2]))", str(tmp_path), stage,
            stdout=asyncio.subprocess.PIPE,
        )
        command_process = None
        try:
            async with asyncio.timeout(20):
                while line := await child.stdout.readline():
                    if line.startswith(b"READY "):
                        _, tid, turn_id = line.decode().split()
                        break
                else:
                    pytest.fail(f"Server exited before {stage}")
                if stage == "running":
                    command_process = psutil.Process(int((workspace / "running").read_text()))
                    assert command_process.is_running()
        finally:
            if child.returncode is None:
                child.kill()
            await child.wait()
            if command_process is not None:
                (workspace / "release").touch()
                await asyncio.to_thread(command_process.wait, timeout=7)
        async with _permission_socket(workspace, tmp_path / "store") as (rpc, receive, _, events):
            [turn] = (await rpc("thread/resume", threadId=tid))["thread"]["turns"]
            assert turn["id"] == turn_id and turn["status"] == "interrupted", turn
            assert [item["type"] for item in turn["items"]] == ["userMessage"]
            await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": "After restart."}])
            while (end := await receive()).get("method") != "turn/completed":
                pass
            assert end["params"]["turn"]["status"] == "completed"
            assert not any(e.get("method") == "item/commandExecution/requestApproval" for e in events)
    assert not (workspace / "unexpected").exists()
    _, followup = endpoint.requests
    items = followup.body["input"]
    calls = [i for i in items if i.get("type") in {"function_call", "function_call_output"}]
    if stage == "approval":
        assert not calls
    else:
        for kind in ("function_call", "function_call_output"):
            assert [i["call_id"] for i in calls if i["type"] == kind] == ["cmd1", "cmd2"]
        # normalize.rs:61–76, 151–168. Each prompt-only output follows its own call.
        assert calls[::2] == [i for i in calls if i["type"] == "function_call"]
        assert calls[1::2] == [
            {"type": "function_call_output", "call_id": "cmd1", "output": "aborted",
             "id": "fco_82e88a9a-8fcc-50ba-870b-2a70f4be4571"},
            {"type": "function_call_output", "call_id": "cmd2", "output": "aborted",
             "id": "fco_a85e2414-d9dc-5a2e-b933-bbf4e3cb9583"},
        ]
        assert [i for i in items if i.get("call_id") in {"patch", "search"}] == [
            queued[0], {"type": "custom_tool_call_output", "call_id": "patch", "output": "aborted",
                        "id": "ctco_8d1690d6-ba73-55d8-bf57-8655de999df5"},
            queued[1], {"type": "tool_search_output", "call_id": "search", "status": "completed",
                        "execution": "client", "tools": [], "id": "tso_ee3d0693-5559-52d3-b0a2-e77eac42fe12"},
        ]
    inputs = [i["content"][0]["text"] for i in items if i.get("role") == "user"]
    assert [text for text in inputs if text in {"Begin.", "After restart."}] == ["Begin.", "After restart."]


@pytest.mark.asyncio
@pytest.mark.parametrize("delivery", ["streamed", "terminal"])
async def test_exec_command_queue_event_order_and_cold_resume(tmp_path, monkeypatch, delivery):
    """Codex 37103d7f unified_exec/process_manager.rs:540–604 and thread_history.rs:845–853."""
    from backend.tests.commands.test_yielding_commands import python_command

    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace, store = tmp_path / "workspace", tmp_path / "store"
    workspace.mkdir()
    monkeypatch.setenv("MINICODE_MAX_TOOL_CONCURRENCY", "1")

    async def respond(request, _, writer):
        if request.index == 1:
            arguments = []
            for i in (1, 2):
                cmd = python_command(f"from pathlib import Path; Path('order').open('a').write('{i}'); print('item{i}')")
                arguments.append({"cmd": cmd, "login": False})
            frames = _exec_pair_frames(arguments, streamed=delivery == "streamed")
        else:
            frames = _provider_final("resp2", "Done.")
        await send_sse(writer, frames)

    async with http_endpoint(respond) as endpoint:
        _write_phase_settings(settings, workspace, endpoint)
        async with _permission_socket(workspace, store) as (rpc, receive, _, events):
            opened = await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture", model="gpt-5.5",
                               approvalPolicy="never", sandbox="danger-full-access")
            tid = opened["thread"]["id"]
            await rpc("turn/start", threadId=tid, effort="persistent", input=[{"type": "text", "text": "Begin."}])
            while (end := await receive()).get("method") != "turn/completed":
                pass
            assert end["params"]["turn"]["status"] == "completed"
            assert (workspace / "order").read_text() == "12"
            commands = [(e["method"], e["params"]["item"]["id"]) for e in events
                        if e.get("method") in {"item/started", "item/completed"}
                        and e["params"]["item"]["type"] == "commandExecution"]
            assert commands == [(method, cid) for cid in ("cmd1", "cmd2") for method in ("item/started", "item/completed")]
        async with _permission_socket(workspace, store) as (rpc, _, _, _):
            [turn] = (await rpc("thread/resume", threadId=tid))["thread"]["turns"]
            assert [(i["id"], i["status"]) for i in turn["items"] if i["type"] == "commandExecution"] == [
                ("cmd1", "completed"), ("cmd2", "completed"),
            ]
    _, followup = endpoint.requests
    outputs = [i for i in followup.body["input"] if i.get("type") == "function_call_output"]
    assert [i["call_id"] for i in outputs] == ["cmd1", "cmd2"]
    assert all(f"item{index}" in item["output"] for index, item in enumerate(outputs, 1))
