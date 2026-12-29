from __future__ import annotations

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from backend.artifact.store import ArtifactStore
from backend.config import AppConfig, LLMSettings
from backend.conversations.models import ConversationRecord
from backend.ws.handlers import conversation as conversation_handlers
from backend.ws.handlers import session as session_handlers


async def _finish_or_cancel(awaitable, *, succeed: bool) -> bool:
    if succeed:
        await awaitable
        return True
    cancel = getattr(awaitable, "cancel", None)
    if callable(cancel):
        cancel()
        try:
            await awaitable
        except BaseException:
            pass
    else:
        close = getattr(awaitable, "close", None)
        if callable(close):
            close()
    return False


def test_conversation_create_emits_authoritative_switch_for_the_new_task(
    monkeypatch,
    tmp_path,
    request,
) -> None:
    artifacts = ArtifactStore(storage_dir=tmp_path / "artifacts")
    request.addfinalizer(artifacts.shutdown)
    created = ConversationRecord(
        id="conv-new-task",
        title="New chat",
        transcript=[],
        context_snapshot={},
    )
    ordering: list[str] = []

    async def broadcast(_session) -> list[str]:
        ordering.append("list")
        return []

    async def send_payload(payload, *, log_context):
        ordering.append("switched")
        assert log_context == "conversation.switched"
        assert payload["type"] == "conversation.switched"
        assert payload["conversation_id"] == created.id
        assert payload["conversation"]["id"] == created.id

    async def emit_result(command, message, *, level, data):
        ordering.append("result")
        assert command == "conversation.create"
        assert message == "Conversation created."
        assert level == "success"
        assert data["conversation_id"] == created.id
        assert data["activated"] is True

    session = SimpleNamespace(
        config=AppConfig(llm=LLMSettings(api_key="")),
        active_conversation_id="conv-old-task",
        ws_manager=None,
        # This unit test calls the handler without a durable dispatcher claim.
        event_outbox=SimpleNamespace(client_command_id=""),
        artifact_store=artifacts,
        conversation_repo=SimpleNamespace(
            create_conversation=Mock(return_value=created),
        ),
        session_lifecycle=SimpleNamespace(clear_workspace_runtime=Mock(), foreground_navigation_is_current=lambda: True),
        load_active_conversation_snapshot=Mock(return_value=False),
        sync_permission_mode_with_active_conversation=Mock(),
        send_payload=send_payload,
        emit_command_result=emit_result,
        runtime_snapshot=lambda: {
            "session_id": "session-create",
            "active_conversation_id": created.id,
        },
    )
    monkeypatch.setattr(conversation_handlers, "_broadcast_conversation_lists", broadcast)

    assert asyncio.run(conversation_handlers.handle_conversation_create(
        session,
        {
            "type": "conversation.create",
            "conversation_id": created.id,
            "title": created.title,
            "conversation_type": "main",
        },
    )) is True

    assert session.active_conversation_id == created.id
    assert ordering == ["switched", "list", "result"]


@pytest.mark.parametrize(
    ("failed_stage", "expected_reason"),
    [
        (1, "scheduled_run_active"),
        (2, "background_command_active"),
        (3, "workspace_resource_active"),
    ],
)
def test_conversation_delete_keeps_repository_and_worktree_when_cleanup_deadline_fails(
    monkeypatch,
    failed_stage: int,
    expected_reason: str,
) -> None:
    conversation_id = "conv-deadline"
    deadline_calls = 0

    async def bounded(awaitable, *, timeout, label, owner=None):
        nonlocal deadline_calls
        deadline_calls += 1
        return await _finish_or_cancel(awaitable, succeed=deadline_calls != failed_stage)

    scheduler = SimpleNamespace(destroy_for_conversation=AsyncMock(return_value=1))
    monkeypatch.setattr("backend.tasks.scheduler.get_global_scheduler", lambda: scheduler)
    monkeypatch.setattr(conversation_handlers, "await_with_deadline", bounded)
    monkeypatch.setattr(
        "backend.preview.launcher.stop_preview_launches_for_conversation",
        AsyncMock(return_value=1),
    )
    cleanup_worktree = AsyncMock(return_value={"removed": True})
    monkeypatch.setattr(conversation_handlers, "_cleanup_conversation_worktree", cleanup_worktree)

    repository = SimpleNamespace(delete_conversation=Mock(return_value=True))
    owner = SimpleNamespace(
        session_id="owner",
        active_conversation_id=conversation_id,
        background_manager=SimpleNamespace(destroy_for_conversation=AsyncMock(return_value=1)),
        terminal_manager=SimpleNamespace(destroy_sessions_for_conversation=AsyncMock(return_value=1)),
    )
    session = SimpleNamespace(
        ws_manager=None,
        cleanup_tasks=set(),
        conversation_repo=repository,
        emit_command_result=AsyncMock(),
    )
    request = SimpleNamespace(
        conversation_id=conversation_id,
        cleanup_worktree=True,
        force_cleanup=False,
    )

    asyncio.run(conversation_handlers._handle_conversation_delete_after_run_fence(
        session,
        request=request,
        target=SimpleNamespace(id=conversation_id),
        owner_sessions=[owner],
    ))

    repository.delete_conversation.assert_not_called()
    cleanup_worktree.assert_not_awaited()
    result = session.emit_command_result.await_args
    assert result.args[0] == "conversation.delete"
    assert result.kwargs["data"] == {
        "conversation_id": conversation_id,
        "deleted": False,
        "reason": expected_reason,
        "retryable": True,
    }


def test_conversation_runtime_purge_bounds_cancellation_resistant_ui_state_task(
    monkeypatch,
) -> None:
    owner = "conv-resistant-ui-state"
    monkeypatch.setattr(
        conversation_handlers,
        "CANCELLATION_DRAIN_TIMEOUT_SECONDS",
        0.01,
    )
    monkeypatch.setattr(
        "backend.agent.checkpoint.clear_checkpoints_for_conversation",
        lambda _owner: 0,
    )
    monkeypatch.setattr(
        "backend.agent.runtime.default_runtime_if_initialized",
        lambda: SimpleNamespace(purge_conversation=lambda _owner: {
            "run_ids": [],
            "subagent_ids": [],
            "task_ids": [],
            "message_ids": [],
            "team_ids": [],
        }),
    )

    async def scenario() -> tuple[dict[str, int], list[str]]:
        release = asyncio.Event()
        started = asyncio.Event()

        async def cancellation_resistant() -> None:
            started.set()
            while not release.is_set():
                try:
                    await release.wait()
                except asyncio.CancelledError:
                    continue

        ui_task = asyncio.create_task(cancellation_resistant())
        await started.wait()
        fork_registry = SimpleNamespace(
            fork_ids_for_conversation=lambda _owner: [],
            delete_for_conversation_across_sessions=lambda _owner: 0,
        )
        cleanup_tasks: set[asyncio.Task[object]] = set()
        session = SimpleNamespace(
            ws_manager=None,
            cleanup_tasks=cleanup_tasks,
            _ui_agent_state_tasks={owner: ui_task},
            conversation_runtime=SimpleNamespace(forget_code_store=lambda _owner: 0),
            _ui_agent_state_pending={owner: {}},
            _ui_agent_state_cache={owner: {}},
            _conversation_streams={owner: object()},
            _interrupted_conversation_ids={owner},
            fork_registry=fork_registry,
            run_manager=SimpleNamespace(forget_conversation=Mock()),
            tool_registry=SimpleNamespace(
                get_tool=lambda _name: SimpleNamespace(clear_session_todos=Mock())
            ),
            checkpoint_manager=SimpleNamespace(delete_for_conversation=lambda _owner: 0),
            attachment_store=SimpleNamespace(delete_for_conversation=lambda _owner: 0),
            artifact_store=SimpleNamespace(delete_for_conversation=lambda _owner: 0),
            diagnostic_store=SimpleNamespace(delete_for_conversation=lambda _owner: 0),
        )

        try:
            result = await conversation_handlers._purge_conversation_runtime_state(session, owner)
        finally:
            release.set()
            await asyncio.wait_for(ui_task, timeout=1)
            await asyncio.gather(*cleanup_tasks)
        return result

    counts, errors = asyncio.run(scenario())

    assert counts["run_checkpoints"] == 0
    assert "ui_agent_state_task" in errors


def test_conversation_clear_uses_the_same_bounded_background_cleanup(
    monkeypatch,
) -> None:
    conversation_id = "conv-clear-deadline"

    async def deadline_failure(awaitable, *, timeout, label, owner=None):
        return await _finish_or_cancel(awaitable, succeed=False)

    target = SimpleNamespace(id=conversation_id, context_snapshot={})
    repository = SimpleNamespace(
        get_conversation=lambda _conversation_id: target,
        clear_conversation=Mock(),
    )
    session = SimpleNamespace(
        session_id="owner",
        ws_manager=None,
        cleanup_tasks=set(),
        active_conversation_id=conversation_id,
        conversation_repo=repository,
        background_manager=SimpleNamespace(destroy_for_conversation=AsyncMock(return_value=1)),
        terminal_manager=SimpleNamespace(destroy_sessions_for_conversation=AsyncMock(return_value=1)),
        emit_command_result=AsyncMock(),
    )
    monkeypatch.setattr(conversation_handlers, "_all_live_sessions", lambda _session: [session])
    monkeypatch.setattr(conversation_handlers, "_stop_conversation_run", AsyncMock(return_value=True))
    monkeypatch.setattr(conversation_handlers, "_try_claim_conversation_mutation", lambda *_args, **_kwargs: object())
    monkeypatch.setattr(conversation_handlers, "_release_conversation_mutation", lambda _claim: None)
    monkeypatch.setattr(conversation_handlers, "await_with_deadline", deadline_failure)

    asyncio.run(conversation_handlers.handle_conversation_clear(
        session,
        {"conversation_id": conversation_id},
    ))

    repository.clear_conversation.assert_not_called()
    result = session.emit_command_result.await_args
    assert result.args[0] == "clear"
    assert result.kwargs["data"] == {
        "conversation_id": conversation_id,
        "reason": "background_command_active",
        "retryable": True,
    }


def test_clear_and_empty_truncate_mark_switched_payload_authoritative_empty(
    monkeypatch,
    tmp_path,
    request,
) -> None:
    from backend.services.conversation_payload_service import build_conversation_switched_payload

    artifacts = ArtifactStore(storage_dir=tmp_path / "artifacts")
    request.addfinalizer(artifacts.shutdown)
    conversation_id = "conv-auth-empty"
    existing = ConversationRecord(
        id=conversation_id,
        title="Existing",
        transcript=[{"id": "u1", "role": "user", "content": "hi"}],
        revision=1,
        context_snapshot={},
    )
    cleared = ConversationRecord(
        id=conversation_id,
        title="Existing",
        transcript=[],
        revision=2,
        context_snapshot={},
    )
    non_empty_truncated = ConversationRecord(
        id=conversation_id,
        title="Existing",
        transcript=[{"id": "u0", "role": "user", "content": "kept"}],
        revision=3,
        context_snapshot={},
    )
    sent_payloads: list[dict] = []

    async def capture_payload(payload: dict, **_kwargs) -> None:
        sent_payloads.append(payload)

    state = {"current": existing}
    session = SimpleNamespace(
        session_id="owner",
        is_connected=True,
        ws_manager=None,
        cleanup_tasks=set(),
        active_conversation_id=conversation_id,
        artifact_store=artifacts,
        conversation_repo=SimpleNamespace(
            get_conversation=lambda _cid: state["current"],
            clear_conversation=lambda _cid, context_snapshot=None, clean_memory_mode="enabled": (
                state.__setitem__("current", cleared) or cleared
            ),
        ),
        conversation_runtime=SimpleNamespace(
            rewind_to_user_turn=lambda **_kwargs: state["current"],
        ),
        background_manager=SimpleNamespace(destroy_for_conversation=AsyncMock(return_value=0)),
        terminal_manager=SimpleNamespace(destroy_sessions_for_conversation=AsyncMock(return_value=0)),
        event_outbox=SimpleNamespace(
            replay_path=tmp_path / "replay" / "owner.jsonl",
            replay_root=tmp_path / "replay",
            delete_conversation_events=AsyncMock(return_value=0),
        ),
        run_manager=SimpleNamespace(
            queued_user_message_snapshot=lambda _conversation_id: (),
            clear_user_message_queue=lambda _conversation_id: None,
        ),
        load_active_conversation_snapshot=Mock(),
        sync_permission_mode_with_active_conversation=Mock(),
        send_payload=AsyncMock(side_effect=capture_payload),
        runtime_snapshot=lambda: {},
        emit_command_result=AsyncMock(),
    )
    monkeypatch.setattr(conversation_handlers, "_all_resource_sessions", lambda _s: [session])
    monkeypatch.setattr(conversation_handlers, "_all_live_sessions", lambda _s: [session])
    monkeypatch.setattr(conversation_handlers, "_conversation_has_active_run", lambda *_a: False)
    monkeypatch.setattr(conversation_handlers, "_stop_conversation_run", AsyncMock(return_value=True))
    monkeypatch.setattr(conversation_handlers, "_try_claim_conversation_mutation", lambda *_a, **_kw: object())
    monkeypatch.setattr(conversation_handlers, "_release_conversation_mutation", lambda _c: None)
    monkeypatch.setattr(conversation_handlers, "_schedule_long_term_memory_forgetting", Mock())
    monkeypatch.setattr(conversation_handlers, "_purge_conversation_runtime_state", AsyncMock(return_value=({}, [])))
    monkeypatch.setattr(conversation_handlers, "_clear_context_builder", Mock())
    monkeypatch.setattr(conversation_handlers, "_broadcast_conversation_lists", AsyncMock(return_value=[]))
    monkeypatch.setattr("backend.preview.launcher.stop_preview_launches_for_conversation", AsyncMock(return_value=0))
    monkeypatch.setattr(session_handlers, "emit_session_usage_snapshot", AsyncMock())

    asyncio.run(conversation_handlers.handle_conversation_clear(session, {"conversation_id": conversation_id}))
    assert len(sent_payloads) == 1
    assert sent_payloads[0]["type"] == "conversation.switched"
    assert sent_payloads[0]["authoritative_empty"] is True
    assert sent_payloads[0]["conversation"]["transcript"] == []

    # Truncating all messages emits authoritative_empty=True; partial truncate omits it.
    sent_payloads.clear()
    state["current"] = cleared
    asyncio.run(conversation_handlers._handle_conversation_truncate_claimed(
        session, SimpleNamespace(conversation_id=conversation_id, message_id="u1"), existing,
    ))
    assert sent_payloads[0].get("authoritative_empty") is True

    sent_payloads.clear()
    state["current"] = non_empty_truncated
    asyncio.run(conversation_handlers._handle_conversation_truncate_claimed(
        session, SimpleNamespace(conversation_id=conversation_id, message_id="u2"), existing,
    ))
    assert "authoritative_empty" not in sent_payloads[0]

    # Ordinary switch payload leaves authoritative_empty unset so partial hydration still guards cache.
    ordinary_switch = build_conversation_switched_payload(cleared, is_hydrating=True, runtime_snapshot={})
    assert "authoritative_empty" not in ordinary_switch
