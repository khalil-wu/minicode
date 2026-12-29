from __future__ import annotations

import asyncio
import subprocess
import sys

import pytest

from backend.agent.run_context import RunContext
from backend.tests.support.queued_input import queued_command
from backend.tests.turns.test_turn_interruption_and_queue_pausing import session as session
from backend.ws.handler import WebSocketSession
from backend.ws.handlers.interrupt import handle_interrupt_command


@pytest.mark.asyncio
async def test_stop_of_local_run_without_client_id_before_runner_first_step(session):
    from backend.agent.conversation_query_guard import conversation_query_guards

    entered, stops = [], []
    async def runner(*args, **kwargs):
        entered.append(True)
        await asyncio.Event().wait()
    async def stop():
        context = session.run_manager.context_for('conv_stop_owner')
        assert context.start_request is session.capture_agent_run_request.return_value
        assert context.turn_owner_task is session.running_agent_task_for('conv_stop_owner')
        assert conversation_query_guards().owns(context.reserved_query_claim)
        await handle_interrupt_command(session,
            {'conversation_id': 'conv_stop_owner', 'message_id': 'assistant_input'})
    def create(kind, coro):
        from types import SimpleNamespace
        stops.append(asyncio.create_task(stop()))
        return SimpleNamespace(id='local-run', task=asyncio.create_task(coro))
    session._run_agent = runner
    session.task_manager.create = create
    result = await WebSocketSession.start_agent_run(session, 'local resume',
        conversation_id='conv_stop_owner', metadata={'assistant_message_id': 'assistant_input'})
    await asyncio.gather(*stops)
    session.capture_agent_run_request.assert_called_once_with('conv_stop_owner')
    await asyncio.gather(*session.execution_cleanup_tasks)
    assert conversation_query_guards().active_claim('conv_stop_owner') is None
    assert result == 'local-run' and entered == []
    assert [(event.type, event.data.get('status')) for event in session.events if event.type == 'done'] == [('done', 'cancelled')]
    assert not [event for event in session.events if event.type == 'command.result']


@pytest.mark.asyncio
async def test_stop_signals_execution_and_keeps_loop_responsive_during_real_foreign_file_lock(session, tmp_path):
    from backend.atomic_io import _mutation_lock_root, canonical_file_path_key
    import hashlib
    queue = session.run_manager.durable_client_commands
    original = queued_command()
    original.data["conversation_id"] = "conv_stop_owner"
    queue.persist_client_command(original)
    lockname = hashlib.sha256(canonical_file_path_key(queue.path).encode('utf-8')).hexdigest() + '.lock'
    child_source = "from filelock import FileLock; import sys; lock=FileLock(sys.argv[1]); lock.acquire(); print('LOCKED', flush=True); sys.stdin.readline(); lock.release()"
    process = subprocess.Popen([sys.executable, '-u', '-c', child_source, str(_mutation_lock_root() / lockname)],
        cwd=tmp_path, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    stopping = None
    worker = None
    try:
        assert await asyncio.wait_for(asyncio.to_thread(process.stdout.readline), 10) == 'LOCKED\n'
        stopped = asyncio.Event()
        async def work():
            try:
                await asyncio.Event().wait()
            finally:
                stopped.set()
        worker = asyncio.create_task(work())
        await asyncio.sleep(0)
        run_context = RunContext(record_user_cancelled=lambda reason: queue.cancel_client_command(original, reason=reason))
        session.run_manager.register(conversation_id='conv_stop_owner', task=worker, task_id='lock-owned-run',
            cancel_event=asyncio.Event(), active_conversation_id='conv_stop_owner', run_context=run_context)
        session._conversation_streams['conv_stop_owner'] = {'message_id': 'assistant_input'}
        stopping = asyncio.create_task(session.run_manager.cancel(conversation_id='conv_stop_owner', reason='user_interrupted'))
        await asyncio.wait_for(stopped.wait(), 3)
        assert worker.cancelled() and not stopping.done()
        assert run_context.user_cancel_persistence is not None and not run_context.user_cancel_persistence.done()
        heartbeat = []
        for index in range(4):
            await asyncio.sleep(0)
            heartbeat.append(index)
        assert heartbeat == [0, 1, 2, 3]
        process.stdin.write('\n')
        process.stdin.flush()
        await asyncio.wait_for(stopping, 10)
        assert await asyncio.to_thread(process.wait, 5) == 0
        assert queue.cancelled_client_command('cancelled-input-0')['command']['data']['content'] == original.data['content']
    finally:
        if process.poll() is None:
            process.stdin.write('\n')
            process.stdin.flush()
            await asyncio.to_thread(process.wait, 5)
        if stopping is not None:
            await asyncio.gather(stopping, return_exceptions=True)
        if worker is not None:
            worker.cancel()
            await asyncio.gather(worker, return_exceptions=True)
        for stream in (process.stdin, process.stdout, process.stderr):
            stream.close()


@pytest.mark.asyncio
async def test_stop_write_error_is_visible_after_execution_has_actually_stopped(session, monkeypatch):
    queue = session.run_manager.durable_client_commands
    original = queued_command()
    original.data["conversation_id"] = "conv_stop_owner"
    queue.persist_client_command(original)
    async def work():
        await asyncio.Event().wait()
    worker = asyncio.create_task(work())
    await asyncio.sleep(0)
    def cannot_save(reason):
        raise OSError('isolated Stop disk failure')
    run_context = RunContext(record_user_cancelled=cannot_save)
    cancel_event = asyncio.Event()
    session.run_manager.register(conversation_id='conv_stop_owner', task=worker, task_id='write-failed-run',
        cancel_event=cancel_event, active_conversation_id='conv_stop_owner', run_context=run_context)
    session._conversation_streams['conv_stop_owner'] = {'message_id': 'assistant_input'}
    with pytest.raises(ExceptionGroup, match='settling execution') as caught:
        await session.run_manager.cancel(conversation_id='conv_stop_owner', reason='user_interrupted')
    assert worker.cancelled()
    assert 'isolated Stop disk failure' in str(caught.value.exceptions[0])
    assert not [event for event in session.events if event.type == 'command.result']
    assert queue.pending_client_commands()[0].data['content'] == original.data['content']
    session._cleanup_agent_run(conversation_id='conv_stop_owner', task=worker,
        task_id='write-failed-run', cancel_event=cancel_event)
    assert queue.pending_client_commands()[0].data['content'] == original.data['content']


@pytest.mark.parametrize("write_fails", [False, True])
@pytest.mark.asyncio
async def test_stop_caller_cancel_and_shutdown_keep_one_durable_writer_owner(session, write_fails):
    import threading
    entered = threading.Event()
    release = threading.Event()
    writes = []
    queue = session.run_manager.durable_client_commands
    original = queued_command()
    original.data["conversation_id"] = "conv_stop_owner"
    queue.persist_client_command(original)
    async def work():
        await asyncio.Event().wait()
    worker = asyncio.create_task(work())
    await asyncio.sleep(0)
    def save(reason):
        writes.append(reason)
        entered.set()
        release.wait()
        if write_fails:
            raise OSError("isolated shared writer failure")
        queue.cancel_client_command(original, reason=reason)
    run_context = RunContext(record_user_cancelled=save)
    cancel_event = asyncio.Event()
    session.run_manager.register(conversation_id="conv_stop_owner", task=worker, task_id="shared-writer-run",
        cancel_event=cancel_event, active_conversation_id="conv_stop_owner", run_context=run_context)
    session._conversation_streams["conv_stop_owner"] = {"message_id": "assistant_input"}
    stopping = asyncio.create_task(session.run_manager.cancel(conversation_id="conv_stop_owner", reason="user_interrupted"))
    shutdown = None
    try:
        assert await asyncio.wait_for(asyncio.to_thread(entered.wait, 5), 6)
        persistence = run_context.user_cancel_persistence
        assert persistence is not None and worker.cancelled()
        stopping.cancel()
        shutdown = asyncio.create_task(session.run_manager.cancel(conversation_id="conv_stop_owner", reason="session_shutdown"))
        await asyncio.sleep(0)
        assert not persistence.cancelled() and not persistence.done()
        assert run_context.cancel_reason == "user_interrupted"
        release.set()
        results = await asyncio.gather(stopping, shutdown, return_exceptions=True)
        assert writes == ["user_interrupted"]
        assert not persistence.cancelled()
        if write_fails:
            assert all(isinstance(result, ExceptionGroup) for result in results)
            assert all("isolated shared writer failure" in str(result.exceptions[0]) for result in results)
            assert queue.pending_client_commands()[0].data["content"] == original.data["content"]
        else:
            assert results == [True, True]
            assert queue.cancelled_client_command("cancelled-input-0")["command"]["data"]["content"] == original.data["content"]
    finally:
        release.set()
        await asyncio.gather(stopping, *([shutdown] if shutdown is not None else []), return_exceptions=True)
        worker.cancel()
        await asyncio.gather(worker, return_exceptions=True)
        session._cleanup_agent_run(conversation_id="conv_stop_owner", task=worker,
            task_id="shared-writer-run", cancel_event=cancel_event)
    if write_fails:
        assert queue.pending_client_commands()[0].data["content"] == original.data["content"]
