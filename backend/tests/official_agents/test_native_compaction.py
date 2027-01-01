"""Exercise the native JSONL transports with disposable subprocesses."""
import asyncio
import json
import sys
from contextlib import asynccontextmanager
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from backend.official_agents import acp_runtime, compaction
from backend.official_agents.compaction import NativeCompactionUnavailable, compact_official_session
from backend.official_agents.transport import AgentProtocolError


SERVER = """
import json, sys
case = sys.argv[1]
def send(**message):
    print(json.dumps(message), flush=True)
def commands(session, names):
    send(method="session/update", params={"sessionId": session, "update": {
        "sessionUpdate": "available_commands_update", "availableCommands": [{"name": n} for n in names]}})
for line in sys.stdin:
    msg = json.loads(line)
    method, params = msg["method"], msg.get("params")
    with open("requests.jsonl", "a") as stream:
        stream.write(line)
    if "id" not in msg:
        continue
    def reply(**result):
        send(id=msg["id"], result=result)
    if method == "initialize":
        reply(agentCapabilities={"loadSession": case != "handoff"})
    elif method == "authenticate":
        if case == "preload":
            commands("owner", ["compact"])
        reply()
    elif method == "session/load":
        commands("foreign", ["compact"])
        if case == "revoked":
            commands("owner", ["compact"])
            commands("owner", ["usage"])
        if case == "before":
            commands("owner", ["compact"])
        reply(sessionId="owner", models={"currentModelId": "old" if case == "model-change" else "gemini-4-neon"})
        if case not in ("revoked", "absent", "before", "preload"):
            commands("owner", ["compact"])
    elif method == "session/set_model":
        commands("owner", ["usage"])
        reply()
    elif method == "session/prompt":
        reply(stopReason="max_tokens" if case == "partial" else "end_turn")
    elif method == "thread/resume":
        reply(thread={"id": "foreign" if case == "wrong" else "owner"})
    elif method == "thread/compact/start":
        reply()
        send(method="turn/started", params={"threadId": "owner", "turn": {"id": "turn"}})
        for thread, turn in [("foreign", "turn"), ("owner", "stale"), ("owner", "turn")]:
            if case == "no-item" and (thread, turn) == ("owner", "turn"):
                continue
            send(method="item/completed", params={"threadId": thread, "turnId": turn,
                                                 "item": {"type": "contextCompaction"}})
        send(method="turn/completed", params={"threadId": "owner", "turn": {"id": "turn",
            "status": "failed" if case == "failed" else "completed"}})
    else:
        send(id=msg["id"], error={"code": -32601, "message": "Unexpected method"})
"""


async def compact(directory, provider, case):
    spec = {"cwd": str(directory), "provider": provider, "ephemeral_process": True,
            "command": sys.executable, "args": ["-I", "-B", "-u", "-c", SERVER, case],
            "history": [{"role": "user", "content": "never replay"}]}
    async with asyncio.timeout(10):
        return await compact_official_session(spec, session_id="owner",
                                              model="gemini-4-neon" if provider == "antigravity" else "gpt")


def requests(directory):
    return [json.loads(line) for line in (directory / "requests.jsonl").read_text().splitlines()]


@pytest.mark.asyncio
@pytest.mark.parametrize("case", ["before", "success"])
async def test_acp_compacts_only_the_loaded_session_on_its_existing_model(tmp_path, case):
    result = await compact(tmp_path, "antigravity", case)
    assert result["status"] == "completed"
    calls = requests(tmp_path)
    assert [c["method"] for c in calls] == ["initialize", "authenticate", "session/load", "session/prompt"]
    assert calls[1]["params"] == {"methodId": "oauth-personal"}
    assert calls[2]["params"]["sessionId"] == "owner"
    assert calls[3]["params"] == {"sessionId": "owner", "prompt": [{"type": "text", "text": "/compact"}]}


@pytest.mark.asyncio
@pytest.mark.parametrize("case", ["handoff", "revoked", "absent", "preload", "model-change"])
async def test_acp_no_replay_or_ordinary_prompt_without_current_command(tmp_path, case):
    with pytest.raises(NativeCompactionUnavailable):
        await compact(tmp_path, "antigravity", case)
    assert not {"session/new", "session/prompt"}.intersection(c["method"] for c in requests(tmp_path))


@pytest.mark.asyncio
async def test_acp_partial_response_does_not_complete_compaction(tmp_path):
    with pytest.raises(AgentProtocolError, match="did not finish"):
        await compact(tmp_path, "antigravity", "partial")


@pytest.mark.asyncio
async def test_codex_resumes_before_native_compaction_without_a_normal_turn(tmp_path):
    result = await compact(tmp_path, "codex", "success")
    assert result["status"] == "completed"
    calls = requests(tmp_path)
    assert [c["method"] for c in calls] == ["initialize", "initialized", "thread/resume", "thread/compact/start"]
    assert calls[-2]["params"]["threadId"] == "owner"
    assert calls[-1]["params"] == {"threadId": "owner"}


@pytest.mark.asyncio
@pytest.mark.parametrize("case", ["wrong", "failed", "no-item"])
async def test_codex_rejects_mismatched_history_failed_turn_and_stale_items(tmp_path, case):
    with pytest.raises(AgentProtocolError, match="different thread|did not complete"):
        await compact(tmp_path, "codex", case)
    if case == "wrong":
        assert requests(tmp_path)[-1]["method"] == "thread/resume"


@pytest.mark.asyncio
@pytest.mark.parametrize("change", ["revoked", "scheduled", "foreign", "cancel-preflight"])
async def test_acp_rechecks_compact_at_dispatch_after_publishing_progress(monkeypatch, change):
    calls = []
    checking = asyncio.Event()
    client = SimpleNamespace(initialize_result={"agentCapabilities": {"loadSession": True}},
                             notifications=asyncio.Queue(), notify=AsyncMock())

    def commands(owner, names):
        client.notifications.put_nowait({"method": "session/update", "params": {
            "sessionId": owner, "update": {"sessionUpdate": "available_commands_update",
                "availableCommands": [{"name": name} for name in names]}}})

    async def request(method, params, **_):
        calls.append(method)
        if method == "session/load":
            commands("owner", ["compact"])
        if method == "session/prompt":
            assert params == {"sessionId": "owner", "prompt": [{"type": "text", "text": "/compact"}]}
            return {"stopReason": "end_turn"}
        return {}

    async def respond(*args, **kwargs):
        checking.set()
        await asyncio.Future()

    @asynccontextmanager
    async def connect(_):
        client.request, client.respond = request, respond
        yield client

    async def on_started():
        calls.append("progress")
        if change == "scheduled":
            asyncio.get_running_loop().call_soon(commands, "owner", [])
        elif change == "cancel-preflight":
            client.notifications.put_nowait({"id": "setup", "method": "unknown"})
        else:
            commands("foreign" if change == "foreign" else "owner", ["usage"])

    monkeypatch.setattr(acp_runtime, "open_official_agent", connect)
    async with asyncio.timeout(2):
        task = asyncio.create_task(compact_official_session({"provider": "antigravity", "cwd": "."},
            session_id="owner", model="", on_started=on_started))
        if change == "cancel-preflight":
            await checking.wait()
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
        elif change == "foreign":
            assert (await task)["status"] == "completed"
        else:
            with pytest.raises(NativeCompactionUnavailable, match="does not advertise"):
                await task
    assert calls == ["authenticate", "session/load", "progress"] + (["session/prompt"] if change == "foreign" else [])
    client.notify.assert_not_awaited()


@pytest.mark.asyncio
async def test_cancel_while_acp_prompt_pending_notifies_only_original_session(monkeypatch):
    started = asyncio.Event()
    client = SimpleNamespace(initialize_result={"agentCapabilities": {"loadSession": True}},
                             notifications=asyncio.Queue(), notify=AsyncMock())

    async def request(method, params, **_):
        if method == "session/load":
            client.notifications.put_nowait({"method": "session/update", "params": {
                "sessionId": "owner", "update": {"sessionUpdate": "available_commands_update",
                                                 "availableCommands": [{"name": "compact"}]}}})
        if method == "session/prompt":
            started.set()
            await asyncio.Future()
        return {}

    @asynccontextmanager
    async def connect(_):
        client.request = request
        yield client

    monkeypatch.setattr(acp_runtime, "open_official_agent", connect)
    async with asyncio.timeout(2):
        task = asyncio.create_task(compact_official_session({"provider": "antigravity", "cwd": "."},
                                                            session_id="owner", model=""))
        await started.wait()
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    client.notify.assert_awaited_once_with("session/cancel", {"sessionId": "owner"})


@pytest.mark.asyncio
@pytest.mark.parametrize("phase", ["before_ack", "in_turn", "timeout"])
async def test_codex_cancel_targets_only_the_owned_turn_and_preserves_shared_daemon(monkeypatch, phase):
    ready = asyncio.Event()
    client = SimpleNamespace(respond=AsyncMock())
    lease = SimpleNamespace(client=client, notifications=asyncio.Queue(), active_turn_count=lambda: 2,
                            pooled=True, invalidate=AsyncMock(), bind_turn=Mock(side_effect=lambda *_: ready.set()))

    async def request(method, params, **_):
        if method == "thread/resume":
            lease.notifications.put_nowait({"method": "turn/started", "params": {
                "threadId": "owner", "turn": {"id": "stale"}}})
            return {"thread": {"id": "owner"}}
        if method == "thread/compact/start":
            lease.notifications.put_nowait({"method": "item/tool/request", "id": "foreign",
                                            "params": {"threadId": "foreign"}})
            lease.notifications.put_nowait({"method": "turn/started", "params": {
                "threadId": "foreign", "turn": {"id": "wrong"}}})
            if phase != "timeout":
                lease.notifications.put_nowait({"method": "turn/started", "params": {
                    "threadId": "owner", "turn": {"id": "mine"}}})
            if phase == "before_ack":
                ready.set()
                await asyncio.Future()
        return {}

    @asynccontextmanager
    async def connect(_):
        client.request = AsyncMock(side_effect=request)
        yield lease

    monkeypatch.setattr(compaction, "acquire_codex_session", connect)
    async with asyncio.timeout(2):
        spec = {"provider": "codex", "cwd": "."}
        if phase == "timeout":
            monkeypatch.setattr(compaction, "_COMPACTION_TIMEOUT_SECONDS", 0.05)
            with pytest.raises(TimeoutError):
                await compact_official_session(spec, session_id="owner", model="")
            lease.invalidate.assert_awaited_once_with(force=False)
            assert client.request.await_count == 2
        else:
            task = asyncio.create_task(compact_official_session(spec, session_id="owner", model=""))
            await ready.wait()
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
            client.request.assert_awaited_with("turn/interrupt", {"threadId": "owner", "turnId": "mine"}, timeout=3)
            lease.invalidate.assert_not_called()
        client.respond.assert_not_called()
