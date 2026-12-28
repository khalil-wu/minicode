from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
import os
import sys
import threading

import pytest

from backend.agent.message import AgentEvent
from backend.agent.runtime import default_runtime
from backend.api import routes_official_conversations as routes
from backend.official_agents.session_store import OfficialSessionStore
from backend.services.official_agents_service import OfficialAgentsService
from backend.tests.official_agents.test_official_agents_service import NativeClient, factory_for
from backend.tests.ws.test_ws_cold_connection import _connection
from backend.ws.manager import WebSocketManager


class ConversationAccountClient(NativeClient):
    async def request(self, method, params=None, timeout=30):
        if method == "model/list":
            self.calls.append((method, params))
            return {"data": [{"model": "model-fixture", "displayName": "Model"},
                {"model": "next", "displayName": "Next"}], "nextCursor": None}
        return await super().request(method, params, timeout)


def test_official_binding_follows_copy_merge_and_delete_without_sharing_native_session(tmp_path):
    from backend.conversations.repository import ConversationRepository

    repo = ConversationRepository(tmp_path / "conversations")
    parent = repo.create_conversation()
    bindings = OfficialSessionStore(repo)
    bindings.bind(parent.id, connection_id="codex-account", provider="codex", label="Codex", model="gpt")
    bindings.update(parent.id, native_session_id="parent-native")
    child = repo.clone_conversation(parent.id)
    copied = bindings.get(child.id)
    assert copied["connection_id"] == "codex-account"
    assert copied["native_session_id"] == ""
    bindings.update(child.id, native_session_id="child-native")
    repo.append_transcript_message(child.id, {"id": "child-user", "role": "user", "content": "child prompt"})
    _, _, status = repo.merge_conversation_fast_forward(child.id, parent.id)
    assert status == "merged"
    assert bindings.get(parent.id)["native_session_id"] == ""
    assert bindings.get(child.id)["native_session_id"] == "child-native"
    repo.delete_conversation(child.id)
    assert bindings.get(child.id) is None
    assert bindings.get(parent.id) is not None

    another = repo.clone_conversation(parent.id)
    bindings.delete(another.id)
    bindings.bind(another.id, connection_id="different", provider="claude", label="Claude", model="")
    assert repo.merge_conversation_fast_forward(another.id, parent.id)[2] == "official_agent_mismatch"


@asynccontextmanager
async def official_session(tmp_path, monkeypatch):
    manager = WebSocketManager()
    connection = _connection(tmp_path / "owner", "official-owner")
    host, _ = await manager.connect(**connection)
    service = OfficialAgentsService(state_dir=tmp_path / "agents", client_factory=factory_for(ConversationAccountClient()))
    created = await service.create({"provider": "codex", "binary_path": sys.executable})
    cid = created["connection"]["id"]
    monkeypatch.setattr("backend.official_agents.session_runner.get_official_agents_service", lambda: service)
    monkeypatch.setattr(routes, "get_official_agents_service", lambda: service)
    monkeypatch.setattr(routes._state, "ws_manager", manager)
    monkeypatch.setattr(host, "_conversation_tool_registry", lambda *args, **kwargs: host.tool_registry)
    conversation = host.conversation_repo.create_conversation()
    host.active_conversation_id = conversation.id
    binding = OfficialSessionStore(host.conversation_repo)
    binding.bind(conversation.id, connection_id=cid, provider="codex", label="Codex", model="model-fixture")
    try:
        yield host, connection["websocket"], service, cid, conversation.id
    finally:
        await service.close()
        await manager.shutdown(reason="official-runtime-test")


@pytest.mark.asyncio
async def test_real_scheduler_admits_persists_resumes_and_keeps_api_adapter_unused(tmp_path, monkeypatch):
    async with official_session(tmp_path, monkeypatch) as (host, socket, service, cid, conversation_id):
        native_ids = []
        async def driver(spec, *, prompt, session_id, model, emit, approve, save_session):
            native_ids.append(session_id)
            assert model == "model-fixture"
            await save_session("native-persistent-thread")
            await emit(AgentEvent.agent_message_started(item_id="answer"))
            await emit(AgentEvent.agent_message_delta("native reply", item_id="answer"))
            await emit(AgentEvent.agent_message_completed("native reply", item_id="answer"))
            return {"status": "completed", "usage": {"input_tokens": 8, "output_tokens": 3}}
        monkeypatch.setattr("backend.official_agents.session_runner.run_official_turn", driver)
        for number in range(2):
            await host.start_agent_run(f"message {number}", conversation_id=conversation_id,
                metadata={"assistant_message_id": f"answer-{number}", "user_message_id": f"input-{number}"})
            task = host.run_manager.run_tasks[conversation_id]
            await asyncio.wait_for(asyncio.shield(task), 10)
            # The scheduler completion callback owns releasing the run map.
            async with asyncio.timeout(5):
                while conversation_id in host.run_manager.run_tasks:
                    await asyncio.sleep(.01)
        assert native_ids == ["", "native-persistent-thread"]
        fresh = type(host.conversation_repo)(host.conversation_repo.storage_root)
        messages = fresh.get_conversation(conversation_id).transcript
        assert [m["role"] for m in messages] == ["user", "assistant", "user", "assistant"]
        assert messages[-1]["content"] == "native reply"
        assert messages[-1]["terminal_status"] == "completed"
        assert messages[-1]["usage"]["output_tokens"] == 3
        assert default_runtime().latest_main_run(conversation_id).status == "completed"
        assert OfficialSessionStore(fresh).get(conversation_id)["native_session_id"] == "native-persistent-thread"
        assert len([e for e in socket.sent if e.get("type") == "done"]) == 2


@pytest.mark.asyncio
async def test_stop_finishes_native_borrower_and_persists_one_cancelled_terminal(tmp_path, monkeypatch):
    async with official_session(tmp_path, monkeypatch) as (host, socket, service, cid, conversation_id):
        ready, released = asyncio.Event(), asyncio.Event()
        async def driver(spec, **kwargs):
            try:
                await kwargs["emit"](AgentEvent.agent_message_started(item_id="a"))
                await kwargs["emit"](AgentEvent.agent_message_delta("partial", item_id="a"))
                ready.set()
                await asyncio.Event().wait()
            finally:
                released.set()
        monkeypatch.setattr("backend.official_agents.session_runner.run_official_turn", driver)
        await host.start_agent_run("stop me", conversation_id=conversation_id, metadata={"assistant_message_id": "cancel-answer"})
        await asyncio.wait_for(ready.wait(), 5)
        task = host.run_manager.run_tasks[conversation_id]
        await host.run_manager.cancel(conversation_id=conversation_id, reason="user_cancelled")
        await asyncio.wait_for(asyncio.gather(task, return_exceptions=True), 5)
        assert released.is_set()
        latest = host.conversation_repo.get_conversation(conversation_id).transcript[-1]
        assert latest["terminal_status"] == "cancelled"
        assert latest["content"] == "partial"
        assert default_runtime().latest_main_run(conversation_id).status == "cancelled"
        assert len([e for e in socket.sent if e.get("type") == "done"]) == 1


@pytest.mark.asyncio
async def test_official_model_binding_is_store_scoped_and_rejects_active_model_changes(tmp_path, monkeypatch):
    async with official_session(tmp_path, monkeypatch) as (host, socket, service, cid, conversation_id):
        await service.start(cid, "refresh")
        await service._tasks[cid]
        result = await routes.set_official_conversation_model(conversation_id, routes.OfficialConversationModel(model="next"), session_id=host.session_id)
        assert result["binding"]["model"] == "next"
        from backend.agent.conversation_query_guard import conversation_query_guards
        from fastapi import HTTPException
        registry = conversation_query_guards()
        claim = registry.try_start(conversation_id, owner_id="test")
        try:
            with pytest.raises(HTTPException) as error:
                await routes.set_official_conversation_model(conversation_id, routes.OfficialConversationModel(model="model-fixture"), session_id=host.session_id)
            assert error.value.status_code == 409
        finally:
            registry.end(claim)
        other = type(host.conversation_repo)(tmp_path / "other-store")
        assert OfficialSessionStore(other).get(conversation_id) is None


@pytest.mark.asyncio
async def test_conversation_status_uses_current_account_name_and_keeps_api_binding_separate(tmp_path, monkeypatch):
    async with official_session(tmp_path, monkeypatch) as (host, socket, service, cid, conversation_id):
        await service.start(cid, "refresh")
        await service._tasks[cid]
        await service.update(cid, {"name": "Current account name"})
        from fastapi import Response
        response = Response()
        snapshot = await routes.get_official_conversation(conversation_id, response, session_id=host.session_id)
        assert response.headers["cache-control"] == "no-store"
        assert snapshot["binding"]["label"] == "Current account name"
        assert snapshot["connection"]["state"] == "ready"
        assert snapshot["unavailable_reason"] is None
        assert [model["id"] for model in snapshot["models"]] == ["model-fixture", "next"]
        reloaded = OfficialAgentsService(state_dir=service.state_dir)
        assert reloaded.get_connection(cid)["connection"]["state"] == "unverified"
        await reloaded.close()
        ordinary = host.conversation_repo.create_conversation()
        assert await routes.get_official_conversation(ordinary.id, Response(), session_id=host.session_id) == {
            "binding": None, "models": [], "connection": None, "unavailable_reason": None}


@pytest.mark.asyncio
@pytest.mark.parametrize("unavailable", ["unverified", "disabled", "signed_out", "removed"])
async def test_unavailable_official_accounts_remain_visible_and_reject_model_changes(tmp_path, monkeypatch, unavailable):
    from fastapi import HTTPException, Response
    async with official_session(tmp_path, monkeypatch) as (host, socket, service, cid, conversation_id):
        bindings = OfficialSessionStore(host.conversation_repo)
        bindings.update(conversation_id, native_session_id="retained-native-session")
        before = bindings.get(conversation_id)
        if unavailable != "unverified":
            await service.start(cid, "refresh")
            await service._tasks[cid]
        if unavailable == "disabled":
            await service.update(cid, {"enabled": False})
        elif unavailable == "signed_out":
            await service.logout(cid)
        elif unavailable == "removed":
            await service.remove(cid)
        snapshot = await routes.get_official_conversation(conversation_id, Response(), session_id=host.session_id)
        assert snapshot["binding"]["connection_id"] == cid
        assert snapshot["binding"]["model"] == "model-fixture"
        assert snapshot["unavailable_reason"] == unavailable
        assert (snapshot["connection"] is None) == (unavailable == "removed")
        with pytest.raises(HTTPException) as error:
            await routes.set_official_conversation_model(conversation_id, routes.OfficialConversationModel(model="next"), session_id=host.session_id)
        assert error.value.status_code == 409
        assert "模型与账号" in error.value.detail
        assert bindings.get(conversation_id) == before
        with pytest.raises(HTTPException) as new_error:
            await routes.new_official_conversation(cid, routes.NewOfficialConversation(session_id=host.session_id))
        assert new_error.value.status_code == (404 if unavailable == "removed" else 409)


@pytest.mark.asyncio
async def test_account_removal_waits_for_new_conversation_binding_to_finish(tmp_path, monkeypatch):
    async with official_session(tmp_path, monkeypatch) as (host, socket, service, cid, conversation_id):
        await service.start(cid, "refresh")
        await service._tasks[cid]
        entered, release = threading.Event(), threading.Event()
        original_create = host.conversation_repo.create_conversation
        def delayed_create(**kwargs):
            entered.set()
            assert release.wait(5), "Fixture conversation creation was not released"
            return original_create(**kwargs)
        monkeypatch.setattr(host.conversation_repo, "create_conversation", delayed_create)
        creating = asyncio.create_task(routes.new_official_conversation(cid,
            routes.NewOfficialConversation(session_id=host.session_id, model="next")))
        try:
            assert await asyncio.to_thread(entered.wait, 5)
            removal = asyncio.create_task(service.remove(cid))
            await asyncio.sleep(0)
            assert not removal.done()
            assert service.get_connection_config(cid)["enabled"]
        finally:
            release.set()
        created = await creating
        assert (await removal)["removed"]
        new_binding = OfficialSessionStore(host.conversation_repo).get(created["conversation_id"])
        assert new_binding["connection_id"] == cid
        assert new_binding["model"] == "next"
        assert host.conversation_repo.get_conversation_summary(created["conversation_id"]) is not None


@pytest.mark.asyncio
async def test_model_change_rechecks_account_after_waiting_for_disable(tmp_path, monkeypatch):
    from fastapi import HTTPException
    async with official_session(tmp_path, monkeypatch) as (host, socket, service, cid, conversation_id):
        await service.start(cid, "refresh")
        await service._tasks[cid]
        stopping, release, snapshot_seen = asyncio.Event(), asyncio.Event(), asyncio.Event()
        async def stop():
            stopping.set()
            await release.wait()
        service.register_session(cid, stop)
        disabling = asyncio.create_task(service.update(cid, {"enabled": False}))
        await asyncio.wait_for(stopping.wait(), 5)
        original_snapshot = routes._snapshot
        loop = asyncio.get_running_loop()
        def observed_snapshot(session, owner):
            result = original_snapshot(session, owner)
            loop.call_soon_threadsafe(snapshot_seen.set)
            return result
        monkeypatch.setattr(routes, "_snapshot", observed_snapshot)
        changing = asyncio.create_task(routes.set_official_conversation_model(conversation_id,
            routes.OfficialConversationModel(model="next"), session_id=host.session_id))
        try:
            await asyncio.wait_for(snapshot_seen.wait(), 5)
            assert not changing.done()
            assert OfficialSessionStore(host.conversation_repo).get(conversation_id)["model"] == "model-fixture"
        finally:
            release.set()
        await disabling
        with pytest.raises(HTTPException) as error:
            await changing
        assert error.value.status_code == 409
        assert OfficialSessionStore(host.conversation_repo).get(conversation_id)["model"] == "model-fixture"
