"""Codex 37103d7f thread_lifecycle.rs and v2/thread_unsubscribe.rs."""
from __future__ import annotations

import asyncio
import json
from contextlib import asynccontextmanager

import pytest

from backend.app_server.service import AppServerService
from backend.conversations.repository import ConversationRepository
from backend.tests.app_server.test_app_server_prompt_and_shell_lifecycle import (
    _isolate_settings_env, _PromptCapturingLLM, _RpcHarness,
)


@asynccontextmanager
async def _connections(tmp_path, monkeypatch, *, delay=None, model=None):
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    if delay is not None:
        settings.write_text(json.dumps({"thread_unload_delay_secs": delay}))
    service = AppServerService(repository=ConversationRepository(tmp_path / "store"), default_workspace=tmp_path,
                               llm_factory=lambda _: model or _PromptCapturingLLM([]))
    owner = _RpcHarness(service)
    other = _RpcHarness(service)
    try:
        await owner.init()
        await other.init()
        yield service, owner, other
    finally:
        await owner.close()
        await other.close()
        await service.shutdown()


def _events(rpc, mark):
    return [(e["method"], e["params"]) for e in rpc.transport.all_messages[mark:] if "method" in e]


@pytest.mark.asyncio
async def test_turn_is_delivered_to_current_subscribers_and_status_to_everyone(tmp_path, monkeypatch):
    async with _connections(tmp_path, monkeypatch) as (_, owner, other):
        tid = (await owner.rpc(2, "thread/start", {"cwd": str(tmp_path)}))["thread"]["id"]
        base = {"threadId": tid}
        await owner.wait_for_notification("thread/started")
        await other.rpc(2, "thread/resume", base)
        turn = {**base, "input": [{"type": "text", "text": "Live"}]}
        await owner.rpc(3, "turn/start", turn)
        await owner.wait_for_notification("turn/completed")
        await other.wait_for_notification("turn/completed", timeout=2)
        methods = {"turn/started", "turn/completed", "item/started", "item/completed", "item/agentMessage/delta"}
        observed = [[e for e in _events(rpc, 0) if e[0] in methods] for rpc in (owner, other)]
        assert observed[0] == observed[1] and {e[0] for e in observed[0]} == methods
        assert await owner.rpc(4, "thread/unsubscribe", base) == {"status": "unsubscribed"}
        assert await owner.rpc(5, "thread/unsubscribe", base) == {"status": "notSubscribed"}
        await other.rpc(3, "thread/read", base)
        marks = [len(rpc.transport.all_messages) for rpc in (owner, other)]
        await owner.rpc(6, "turn/start", turn)
        await other.wait_for_notification("turn/completed", after_index=marks[1])
        assert [payload["status"]["type"] for method, payload in _events(owner, marks[0])
                if method == "thread/status/changed"] == ["active", "idle"]
        assert not any(method in methods for method, _ in _events(owner, marks[0]))
        assert await other.rpc(4, "thread/unsubscribe", base) == {"status": "unsubscribed"}
        assert (await owner.rpc(7, "thread/loaded/list", {}))["data"] == [tid]
        mark = len(owner.transport.all_messages)
        await owner.rpc(8, "turn/start", turn)
        await owner.wait_for_notification("thread/status/changed", after_index=mark,
                                          predicate=lambda e: e["params"]["status"]["type"] == "idle")
        assert [e[0] for e in _events(owner, mark)] == [
            "thread/status/changed", "thread/readState/changed", "thread/status/changed",
        ]
        assert len((await owner.rpc(9, "thread/resume", base))["thread"]["turns"]) == 3


@pytest.mark.asyncio
@pytest.mark.parametrize("ephemeral", [False, True])
async def test_unsubscribe_keeps_active_turn_and_releases_idle_owner(tmp_path, monkeypatch, ephemeral):
    entered, release = asyncio.Event(), asyncio.Event()

    class Held(_PromptCapturingLLM):
        async def stream_chat(self, *args, **kwargs):
            entered.set()
            await release.wait()
            async for event in super().stream_chat(*args, **kwargs):
                yield event

    async with _connections(tmp_path, monkeypatch, delay=0, model=Held([])) as (service, owner, other):
        tid = (await owner.rpc(2, "thread/start", {"cwd": str(tmp_path), "ephemeral": ephemeral}))["thread"]["id"]
        base = {"threadId": tid}
        params = {**base, "input": [{"type": "text", "text": "Before unsubscribe"}]}
        await owner.rpc(3, "turn/start", params)
        await asyncio.wait_for(entered.wait(), 5)
        mark = len(owner.transport.all_messages)
        assert await owner.rpc(4, "thread/unsubscribe", base) == {"status": "unsubscribed"}
        assert await owner.rpc(5, "thread/unsubscribe", base) == {"status": "notSubscribed"}
        assert (await owner.rpc(6, "thread/loaded/list", {}))["data"] == [tid]
        assert (await owner.rpc(7, "thread/read", base))["thread"]["status"]["type"] == "active"
        release.set()
        await owner.wait_for_notification("thread/closed", after_index=mark, timeout=3)
        await other.wait_for_notification("thread/closed", timeout=1)
        events = _events(owner, mark)
        expected = [] if ephemeral else ["thread/readState/changed"]
        assert [method for method, _ in events] == expected + ["thread/status/changed", "thread/status/changed", "thread/closed"]
        assert [v["status"]["type"] for name, v in events if name == "thread/status/changed"] == ["idle", "notLoaded"]
        assert (await owner.rpc(8, "thread/loaded/list", {}))["data"] == []
        assert await owner.rpc(9, "thread/unsubscribe", base) == {"status": "notLoaded"}
        denied = await owner.rpc_raw(10, "turn/start", params)
        assert denied["error"] == {"code": -32600, "message": f"thread not found: {tid}"}
        assert (service._store_id(), tid) not in service._thread_runtimes
        if ephemeral:
            assert service.repository.get_conversation(tid) is None
            assert (await owner.rpc_raw(11, "thread/resume", base))["error"]["code"] == -32600
        else:
            assert (await owner.rpc(11, "thread/read", base))["thread"]["status"] == {"type": "notLoaded"}
            thread = (await owner.rpc(12, "thread/resume", base))["thread"]
            assert thread["status"] == {"type": "idle"}
            assert len(thread["turns"]) == 1 and thread["turns"][0]["status"] == "completed"


@pytest.mark.asyncio
async def test_resume_cancels_idle_teardown_and_disconnect_rearms_it(tmp_path, monkeypatch):
    async with _connections(tmp_path, monkeypatch, delay=1) as (service, owner, other):
        tid = (await owner.rpc(2, "thread/start", {"cwd": str(tmp_path)}))["thread"]["id"]
        base = {"threadId": tid}
        assert (await owner.rpc_raw(3, "thread/unsubscribe", {}))["error"] == {
            "code": -32600, "message": "Invalid request: missing field `threadId`",
        }
        invalid = await owner.rpc_raw(4, "thread/unsubscribe", {"threadId": "bad"})
        assert invalid["error"] == {"code": -32600,
                                    "message": "invalid thread id: invalid length: expected length 32 for simple format, found 3"}
        unknown = {"threadId": "00000000-0000-0000-0000-000000000000"}
        assert await owner.rpc(5, "thread/unsubscribe", unknown) == {"status": "notLoaded"}
        await owner.rpc(6, "thread/unsubscribe", base)
        saved = service._thread_runtimes[(service._store_id(), tid)]
        await other.rpc(2, "thread/resume", base)
        await asyncio.sleep(1.1)
        assert service._thread_runtimes[(service._store_id(), tid)] is saved
        assert (await owner.rpc(7, "thread/loaded/list", {}))["data"] == [tid]
        assert not any(method == "thread/closed" for method, _ in _events(owner, 0))
        service.unbind(other.session)
        await owner.wait_for_notification("thread/closed", timeout=3)
        assert (await owner.rpc(8, "thread/loaded/list", {}))["data"] == []
