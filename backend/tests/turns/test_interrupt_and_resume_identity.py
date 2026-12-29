import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from backend.agent.context import ContextBuilder
from backend.agent.query_recovery import prepare_query_recovery
from backend.agent.state import AgentState
from backend.ws.handlers.interrupt import handle_interrupt_command


@pytest.mark.asyncio
async def test_interrupt_replay_cannot_stop_a_different_turn():
    current_run = asyncio.create_task(asyncio.Event().wait())
    session = SimpleNamespace(
        active_conversation_id='conversation',
        ws_manager=None,
        _conversation_streams={'conversation': {'turn_id': 'new-turn', 'message_id': 'new-message'}},
        run_manager=SimpleNamespace(
            run_task_ids={'conversation': 'new-task'},
            run_tasks={},
            context_for=lambda conversation_id: None,
            set_user_queue_paused=lambda *args: None,
            queued_user_message_snapshot=lambda conversation_id: [],
        ),
        command_dispatcher=SimpleNamespace(interrupt_user_message_admission=AsyncMock(return_value=False)),
        cancel_agent_runs=AsyncMock(),
        running_agent_task_for=lambda cid: current_run if cid == 'conversation' else None,
    )
    try:
        await handle_interrupt_command(session, {'conversation_id': 'conversation', 'message_id': 'old-message'})
        await handle_interrupt_command(session, {'conversation_id': 'conversation'})
        session.cancel_agent_runs.assert_not_awaited()
        await handle_interrupt_command(session, {'conversation_id': 'conversation', 'message_id': 'new-message'})
        session.cancel_agent_runs.assert_awaited_once_with(conversation_id='conversation', reason='user_interrupted')
    finally:
        current_run.cancel()
        await asyncio.gather(current_run, return_exceptions=True)


def test_resume_rejects_a_checkpoint_replaced_after_selection(monkeypatch):
    from backend.agent import query_recovery
    monkeypatch.setattr(query_recovery, 'load_latest_checkpoint', lambda *args, **kwargs: SimpleNamespace(run_id='replacement'))
    context = ContextBuilder()
    with pytest.raises(ValueError, match='no longer current'):
        prepare_query_recovery(session_id='session', conversation_id='conversation', metadata={'resume_from_checkpoint': True, 'resume_checkpoint_run_id': 'selected'}, state=AgentState(user_message='resume'), context_builder=context, max_iterations_budget=10, current_run_id='new-run')
    assert context.history_length == 0
