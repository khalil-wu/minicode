from __future__ import annotations

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

from backend.artifact.store import ArtifactStore
from backend.conversations.models import ConversationRecord
from backend.tools.toolsets import ToolsetPolicy
from backend.ws.handlers import conversation as conversation_handlers
from backend.ws.handlers import session as session_handlers


def test_usage_snapshot_emits_budget_and_context_without_visible_silent_result(
    monkeypatch,
) -> None:
    from backend.llm.cost_tracker import CostTracker

    monkeypatch.setattr(
        CostTracker,
        "get_instance",
        staticmethod(lambda: SimpleNamespace(get_summary=lambda _session_id: {
            "scope": "session",
            "input_tokens": 12,
            "output_tokens": 3,
            "total_cost_usd": 0.0,
        })),
    )
    session = SimpleNamespace(
        session_id="session-usage",
        active_conversation_id="conv-usage",
        provider="custom",
        selected_model="fixture",
        session_lifecycle=SimpleNamespace(current_workspace_root=lambda: None),
        last_agent_state=None,
        refresh_tool_registry_if_mcp_changed=Mock(),
        tool_registry=SimpleNamespace(get_schemas=Mock(return_value=[])),
        runtime_toolset_policy=Mock(return_value=ToolsetPolicy.default()),
        config=SimpleNamespace(token_budget=SimpleNamespace(tool_schemas=6_000)),
        permission_checker=SimpleNamespace(),
        permission_context=SimpleNamespace(),
        context_builder=SimpleNamespace(
            context_sampling_usage=Mock(return_value=None),
            get_budget_snapshot=Mock(return_value={"used": 0, "total": 128_000, "breakdown": {}}),
            context_ledger=Mock(return_value=None),
        ),
        send_event=AsyncMock(),
        emit_command_result=AsyncMock(),
    )

    asyncio.run(session_handlers.handle_session_usage_inspect(session, {"silent": True}))

    assert [call.args[0].type for call in session.send_event.await_args_list] == [
        "budget_update",
        "context_usage",
    ]
    context_event = session.send_event.await_args_list[1].args[0]
    assert context_event.data["used"] == 0
    assert context_event.data["limit"] == 128_000
    session.emit_command_result.assert_not_awaited()


def test_truncate_remains_successful_when_usage_refresh_fails(
    monkeypatch,
    tmp_path,
    request,
) -> None:
    artifacts = ArtifactStore(storage_dir=tmp_path / "artifacts")
    request.addfinalizer(artifacts.shutdown)
    conversation_id = "conv-truncate"
    current = ConversationRecord(
        id=conversation_id,
        title="Recall",
        transcript=[],
        context_snapshot={},
    )
    replay_outbox = SimpleNamespace(
        replay_path=tmp_path / "replay" / "owner.jsonl",
        replay_root=tmp_path / "replay",
        delete_conversation_events=AsyncMock(return_value=0),
    )
    owner = SimpleNamespace(
        session_id="owner",
        artifact_store=artifacts,
        active_conversation_id=conversation_id,
        conversation_repo=SimpleNamespace(get_conversation=lambda _conversation_id: current),
        load_active_conversation_snapshot=Mock(),
        sync_permission_mode_with_active_conversation=Mock(),
        send_payload=AsyncMock(),
        runtime_snapshot=lambda: {},
        cleanup_tasks=set(),
        event_outbox=replay_outbox,
        run_manager=SimpleNamespace(
            queued_user_message_snapshot=lambda _conversation_id: (),
            clear_user_message_queue=lambda _conversation_id: None,
        ),
    )
    session = SimpleNamespace(
        ws_manager=None,
        cleanup_tasks=set(),
        event_outbox=replay_outbox,
        conversation_runtime=SimpleNamespace(rewind_to_user_turn=Mock(return_value=current)),
        emit_command_result=AsyncMock(),
    )
    monkeypatch.setattr(conversation_handlers, "_all_resource_sessions", lambda _session: [owner])
    monkeypatch.setattr(conversation_handlers, "_all_live_sessions", lambda _session: [owner])
    monkeypatch.setattr(conversation_handlers, "_schedule_long_term_memory_forgetting", Mock())
    monkeypatch.setattr(conversation_handlers, "_broadcast_conversation_lists", AsyncMock(return_value=[]))
    monkeypatch.setattr(
        session_handlers,
        "emit_session_usage_snapshot",
        AsyncMock(side_effect=RuntimeError("usage refresh failed")),
    )
    truncate_request = SimpleNamespace(conversation_id=conversation_id, message_id="user-1")

    asyncio.run(conversation_handlers._handle_conversation_truncate_claimed(
        session,
        truncate_request,
        current,
    ))

    result = session.emit_command_result.await_args
    assert result.args[0] == "conversation.truncate"
    assert result.kwargs["level"] == "info"
    assert result.kwargs["data"]["conversation_id"] == conversation_id
