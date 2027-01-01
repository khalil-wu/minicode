"""An official thread remains readable without lending it to an API adapter."""
import asyncio
import threading
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from fastapi import HTTPException

from backend.agent.conversation_query_guard import conversation_query_guards
from backend.api import routes_official_conversations as routes
from backend.app_server.protocol import INVALID_PARAMS, INVALID_REQUEST, JsonRpcError
from backend.app_server.service import AppServerService, has_registered_app_server_turn
from backend.conversations.repository import ConversationRepository
from backend.official_agents.session_store import OfficialSessionStore
from backend.tests.app_server.test_app_server_prompt_and_shell_lifecycle import _isolate_settings_env
from backend.tests.app_server.test_app_server_remote_control_user_verification import connected


def bind(repo, tid):
    store = OfficialSessionStore(repo)
    store.bind(tid, connection_id="owner", provider="antigravity", label="Agent", model="gemini-4-neon")
    store.update(tid, native_session_id="original-session")


@pytest.mark.asyncio
@pytest.mark.parametrize("unreadable", [False, True])
async def test_rpc_official_source_cannot_be_sampled_on_api(tmp_path, monkeypatch, unreadable):
    from backend.tests.app_server.test_app_server_thread_revert_and_resume_guards import _seed_paginated_turns

    _isolate_settings_env(monkeypatch, tmp_path)
    repo = ConversationRepository(tmp_path / "repository")
    factory = Mock(side_effect=AssertionError("unexpected API model allocation"))
    service = AppServerService(repository=repo, default_workspace=tmp_path, llm_factory=factory)
    try:
        async with asyncio.timeout(12), connected(service) as client:
            record = _seed_paginated_turns(service)
            record.transcript[-1]["terminal_status"] = "completed"
            repo.save_conversation(record)
            bind(repo, record.id)
            if unreadable:
                monkeypatch.setattr(OfficialSessionStore, "get", Mock(side_effect=OSError("private diagnostic")))
            response = await client.request("thread/sample", {
                "threadId": record.id, "expectedTurnId": "turn-1", "prompt": "sample",
            })
            assert response["error"]["code"] == INVALID_REQUEST
            assert "private diagnostic" not in str(response)
            assert not service._sample_tasks
            factory.assert_not_called()
    finally:
        await service.shutdown()


@pytest.mark.asyncio
async def test_thread_revert_invalidates_only_the_native_session_of_the_bound_account(tmp_path, monkeypatch):
    from backend.tests.app_server.test_app_server_thread_revert_and_resume_guards import _seed_paginated_turns

    _isolate_settings_env(monkeypatch, tmp_path)
    repo = ConversationRepository(tmp_path / "repository")
    factory = Mock(side_effect=AssertionError("unexpected API model allocation"))
    service = AppServerService(repository=repo, default_workspace=tmp_path, llm_factory=factory)
    try:
        async with asyncio.timeout(12), connected(service) as client:
            tid = _seed_paginated_turns(service).id
            bind(repo, tid)
            before = OfficialSessionStore(repo).get(tid)
            response = await client.request("thread/revert", {"threadId": tid, "beforeTurnId": "turn-1"})
            assert response["result"]["thread"]["id"] == tid
            reopened = ConversationRepository(repo.storage_root)
            assert [item["id"] for item in reopened.get_conversation(tid).transcript] == ["u-0", "a-0"]
            assert OfficialSessionStore(reopened).get(tid) == {**before, "native_session_id": ""}
            blocked = await client.request("turn/start", {"threadId": tid, "input": [{"type": "text", "text": "private"}]})
            assert blocked["error"]["code"] == INVALID_REQUEST
            factory.assert_not_called()
    finally:
        await service.shutdown()


@pytest.mark.asyncio
@pytest.mark.parametrize("unreadable", [False, True])
async def test_bound_thread_is_readable_but_does_not_start_review_or_recover_on_api(tmp_path, monkeypatch, unreadable):
    _isolate_settings_env(monkeypatch, tmp_path)
    repo = ConversationRepository(tmp_path / "repository")
    factory = Mock(side_effect=AssertionError("unexpected API model allocation"))
    service = AppServerService(repository=repo, default_workspace=tmp_path, llm_factory=factory)
    try:
        async with asyncio.timeout(12), connected(service) as client:
            tid = (await client.request("thread/start", {"cwd": str(tmp_path)}))["result"]["thread"]["id"]
            record = repo.get_conversation(tid)
            suspended = {"turn_id": "original-turn", "pending_initial_input": {"prompt": "do not send"}}
            record.context_snapshot = {**(record.context_snapshot or {}), "app_server_suspended_turn": suspended}
            repo.save_conversation(record)
            bind(repo, tid)
            if unreadable:
                monkeypatch.setattr(OfficialSessionStore, "get", Mock(side_effect=ValueError("private diagnostic")))
            for recover in (False, True):
                response = await client.request("thread/resume", {"threadId": tid, "recoverTurn": recover})
                assert response["result"]["thread"]["id"] == tid
                assert "recoveredTurn" not in response["result"]
            assert await service.recover_turn(tid) == {
                "status": "notSubmitted", "reason": "accountUnavailable" if unreadable else "officialAgent",
            }
            before = repo.get_conversation(tid)
            for method, payload in (
                ("turn/start", {"input": [{"type": "text", "text": "do not send"}]}),
                ("review/start", {"target": {"type": "custom", "instructions": "review"}}),
            ):
                response = await client.request(method, {"threadId": tid, **payload})
                assert response["error"]["code"] == INVALID_REQUEST
                assert "private diagnostic" not in str(response)
                assert not has_registered_app_server_turn(repo.store_instance_id(), tid)
            after = repo.get_conversation(tid)
            assert after.context_snapshot["app_server_suspended_turn"] == suspended
            assert after.model_selection == before.model_selection
            assert after.transcript == before.transcript
            factory.assert_not_called()
    finally:
        await service.shutdown()


@pytest.mark.asyncio
@pytest.mark.parametrize("change", ["bound", "transition"])
async def test_account_change_between_preflight_and_registration_prevents_api_launch(tmp_path, monkeypatch, change):
    _isolate_settings_env(monkeypatch, tmp_path)
    repo = ConversationRepository(tmp_path / "repository")
    service = AppServerService(repository=repo, default_workspace=tmp_path)
    guards = conversation_query_guards()
    transition = None
    original = service._start_registered_thread_turn

    async def switch(*args, record, **kwargs):
        nonlocal transition
        if change == "bound":
            bind(repo, record.id)
        else:
            transition = guards.try_transition(record.id, owner_id="official_model_selection")
            assert transition is not None
        return await original(*args, record=record, **kwargs)

    monkeypatch.setattr(service, "_start_registered_thread_turn", switch)
    try:
        async with asyncio.timeout(12), connected(service) as client:
            tid = (await client.request("thread/start", {"cwd": str(tmp_path)}))["result"]["thread"]["id"]
            response = await client.request("turn/start", {"threadId": tid, "input": [{"type": "text", "text": "hello"}]})
            assert response["error"]["code"] == (INVALID_REQUEST if change == "bound" else INVALID_PARAMS)
            assert not has_registered_app_server_turn(repo.store_instance_id(), tid)
            assert not repo.get_conversation(tid).transcript
    finally:
        if transition:
            guards.release_transition(transition)
        await service.shutdown()


@pytest.mark.asyncio
async def test_model_mutations_cannot_cross_registered_rpc_turn_before_runner_starts(tmp_path, monkeypatch):
    _isolate_settings_env(monkeypatch, tmp_path)
    repo = ConversationRepository(tmp_path / "repository")
    service = AppServerService(repository=repo, default_workspace=tmp_path)
    monkeypatch.setattr(routes, "_session", lambda _: SimpleNamespace(conversation_repo=repo))
    rejected = []

    async def mutate_before_settings(params, session):
        tid = params["threadId"]
        assert has_registered_app_server_turn(repo.store_instance_id(), tid)
        for mutation in (
            routes.rebind_official_conversation(tid, routes.OfficialConversationBinding(connection_id="other"), session_id="ws"),
            routes.unbind_official_conversation(tid, session_id="ws"),
            routes.set_official_conversation_model(tid, routes.OfficialConversationModel(model="new"), session_id="ws"),
        ):
            with pytest.raises(HTTPException) as error:
                await mutation
            rejected.append(error.value.status_code)
            assert not conversation_query_guards().has_transition(tid)
        raise JsonRpcError(INVALID_PARAMS, "stop before model launch")

    try:
        async with asyncio.timeout(12), connected(service) as client:
            tid = (await client.request("thread/start", {"cwd": str(tmp_path)}))["result"]["thread"]["id"]
            monkeypatch.setattr(service, "_apply_turn_start_settings", mutate_before_settings)
            response = await client.request("turn/start", {"threadId": tid, "input": [{"type": "text", "text": "hello"}]})
            assert response["error"]["message"] == "stop before model launch"
            assert rejected == [409, 409, 409]
            assert not has_registered_app_server_turn(repo.store_instance_id(), tid)
            assert OfficialSessionStore(repo).get(tid) is None
    finally:
        await service.shutdown()


@pytest.mark.asyncio
async def test_cancelled_account_write_keeps_transition_until_worker_settles(tmp_path, monkeypatch):
    _isolate_settings_env(monkeypatch, tmp_path)
    repo = ConversationRepository(tmp_path / "repository")
    tid = repo.create_conversation(title="Account mutation").id
    monkeypatch.setattr(routes, "_session", lambda _: SimpleNamespace(conversation_repo=repo))
    monkeypatch.setattr(routes, "get_official_agents_service", lambda: SimpleNamespace())
    entered, release = asyncio.Event(), threading.Event()
    loop = asyncio.get_running_loop()

    def pause_delete(self, conversation_id):
        loop.call_soon_threadsafe(entered.set)
        assert release.wait(timeout=5)

    monkeypatch.setattr(OfficialSessionStore, "delete", pause_delete)
    task = asyncio.create_task(routes.unbind_official_conversation(tid, session_id="ws"))
    try:
        await asyncio.wait_for(entered.wait(), timeout=3)
        task.cancel()
        await asyncio.sleep(0)
        assert conversation_query_guards().has_transition(tid)
        assert not task.done()
    finally:
        release.set()
        await asyncio.gather(task, return_exceptions=True)
    assert task.cancelled()
    assert not conversation_query_guards().has_transition(tid)
