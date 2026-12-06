from __future__ import annotations

import itertools
from pathlib import Path
from types import SimpleNamespace

import pytest
import pytest_asyncio

from backend.services.workspace_service import resolve_requested_workspace, resolve_workspace_cwd
from backend.terminal.session import TerminalSession, TerminalSessionManager
from backend.ws.event_outbox import EventOutbox
from backend.ws.handler import WORKSPACE_SCOPED_EVENT_TYPES, WebSocketSession, _requires_conversation_owner
from backend.ws.handlers.terminal import HANDLERS
from backend.ws.session_lifecycle import SessionLifecycle


@pytest_asyncio.fixture
async def terminal_chain(tmp_path, monkeypatch):
    roots = [tmp_path / name for name in ('a', 'b')]
    for root in roots:
        root.mkdir()
    monkeypatch.setattr('backend.workspace.trust.is_workspace_trusted', lambda root: Path(root).resolve() in roots)
    pids = itertools.count(40000)

    class Stdin:
        def __init__(self):
            self.writes = []

        def write(self, value):
            self.writes.append(value)

        async def drain(self):
            pass

    async def start(terminal):
        terminal._process = SimpleNamespace(pid=next(pids), returncode=None, stdin=Stdin())

    async def kill(terminal):
        terminal._process.returncode = 0
        return True

    monkeypatch.setattr(TerminalSession, 'start', start)
    monkeypatch.setattr(TerminalSession, 'kill', kill)
    resized = []
    monkeypatch.setattr('backend.services.terminal_service.apply_terminal_resize',
                        lambda terminal, **size: resized.append((terminal.session_id, size)) or True)

    class Connection:
        def __init__(self):
            self.sent = []

        async def send_json(self, payload):
            self.sent.append(payload)

    session = object.__new__(WebSocketSession)
    session.session_id = 'terminal-workspace-chain'
    session.ws_manager = None
    session.conversation_runtime = SimpleNamespace(active_conversation_id='')
    session._conversation_streams = {}
    session.active_terminal_session_id = None
    session.terminal_manager = TerminalSessionManager()
    conversation = SimpleNamespace(id='chat-a', workspace_root=str(roots[0]), execution_cwd='', worktree_path='')
    session.conversation_repo = SimpleNamespace(
        get_conversation_summary=lambda owner: conversation if owner == 'chat-a' else None,
        get_conversation=lambda owner: conversation if owner == 'chat-a' else None,
    )
    session.session_lifecycle = SessionLifecycle(session)
    session.session_lifecycle.current_workspace_root = lambda: roots[0] if session.active_conversation_id else None
    session.resolve_requested_workspace = lambda value=None: resolve_requested_workspace(roots[0], value)
    session.resolve_workspace_cwd = lambda value=None: resolve_workspace_cwd(roots[0], value)
    connection = Connection()
    session.event_outbox = EventOutbox(
        session_id=session.session_id, websocket=connection, replay_root=tmp_path/'replay', replay_limit=100,
        cleanup_tasks=set(), has_active_run=lambda: False,
        requires_conversation_owner=_requires_conversation_owner,
        workspace_scoped_event_types=WORKSPACE_SCOPED_EVENT_TYPES,
    )
    ids = itertools.count()

    async def invoke(command, root, **data):
        payload = {'conversation_id': '', 'workspace_root': str(root), **data}
        offset = len(connection.sent)
        with session.event_outbox.bind_client_command(f'command-{next(ids)}', command,
                owner=(str(payload.get('conversation_id') or ''), str(root))):
            assert await HANDLERS[command](session, payload)
        await session.event_outbox.drain_delivery()
        return connection.sent[offset:]

    try:
        yield SimpleNamespace(session=session, connection=connection, roots=roots, invoke=invoke, resized=resized)
    finally:
        await session.terminal_manager.destroy_all()
        await session.event_outbox.drain_delivery()
        await session.event_outbox.drain_persistence()


def event(events, kind):
    return next(value for value in events if value['type'] == kind)


async def create(chain, root, **data):
    events = await chain.invoke('terminal.create', root, **data)
    return event(events, 'terminal.created')['session_id'], events


@pytest.mark.asyncio
async def test_no_chat_create_input_resize_clear_snapshot_and_kill_use_one_workspace_owner(terminal_chain):
    chain = terminal_chain
    root = chain.roots[0]
    session_id, events = await create(chain, root)
    created = event(events, 'terminal.created')
    assert created['conversation_id'] == ''
    assert created['workspace_root'] == str(root)
    terminal = chain.session.terminal_manager.get_session(session_id)
    assert terminal.conversation_id == f'workspace:{root}'
    terminal._append_output('retained output')

    await chain.invoke('terminal.input', root, session_id=session_id, data='echo hello\n')
    assert terminal._process.stdin.writes == [b'echo hello\n']
    events = await chain.invoke('terminal.resize', root, session_id=session_id, cols=120, rows=40)
    assert chain.resized == [(session_id, {'cols': 120, 'rows': 40})]
    assert event(events, 'terminal.resized')['workspace_root'] == str(root)
    events = await chain.invoke('terminal.snapshot.request', root, session_id=session_id)
    assert event(events, 'terminal.snapshot')['output'] == 'retained output'
    events = await chain.invoke('terminal.clear', root, session_id=session_id)
    assert event(events, 'terminal.snapshot')['output'] == ''
    assert terminal.is_alive
    events = await chain.invoke('terminal.kill', root, session_id=session_id)
    assert event(events, 'terminal.killed')['workspace_root'] == str(root)
    assert chain.session.terminal_manager.get_session(session_id) is None
    assert chain.session.active_terminal_session_id is None


@pytest.mark.asyncio
async def test_workspace_list_and_implicit_snapshot_recover_only_the_requested_root(terminal_chain):
    chain = terminal_chain
    root_a, root_b = chain.roots
    id_a, _ = await create(chain, root_a)
    id_b, _ = await create(chain, root_b)
    chain.session.terminal_manager.get_session(id_a)._append_output('a output')
    chain.session.terminal_manager.get_session(id_b)._append_output('b output')
    chain.session.active_terminal_session_id = id_a
    events = await chain.invoke('terminal.list', root_b)
    listed = event(events, 'terminal.list')
    assert [item['session_id'] for item in listed['sessions']] == [id_b]
    assert listed['sessions'][0]['conversation_id'] == ''
    assert listed['sessions'][0]['workspace_root'] == str(root_b)
    events = await chain.invoke('terminal.snapshot.request', root_b)
    snapshot = event(events, 'terminal.snapshot')
    assert (snapshot['session_id'], snapshot['output'], snapshot['workspace_root']) == (id_b, 'b output', str(root_b))
    events = await chain.invoke('terminal.snapshot.request', root_b, session_id=id_a)
    rejected = event(events, 'terminal.snapshot')
    assert rejected['output'] == '' and rejected['error']
    assert rejected['workspace_root'] == str(root_b)


@pytest.mark.asyncio
@pytest.mark.parametrize('command', ['terminal.input', 'terminal.resize', 'terminal.kill', 'terminal.restart', 'terminal.clear'])
async def test_foreign_workspace_cannot_mutate_an_addressed_terminal(terminal_chain, command):
    chain = terminal_chain
    id_a, _ = await create(chain, chain.roots[0])
    terminal = chain.session.terminal_manager.get_session(id_a)
    events = await chain.invoke(command, chain.roots[1], session_id=id_a, data='foreign')
    assert event(events, 'command.result')['level'] == 'error'
    assert chain.session.terminal_manager.get_session(id_a) is terminal
    assert terminal._process.stdin.writes == []
    assert terminal.is_alive


@pytest.mark.asyncio
async def test_explicit_empty_owner_is_independent_of_active_chat_and_chat_requests_stay_strict(terminal_chain):
    chain = terminal_chain
    chain.session.conversation_runtime.active_conversation_id = 'chat-a'
    id_b, _ = await create(chain, chain.roots[1])
    assert chain.session.terminal_manager.get_session(id_b).conversation_id == f'workspace:{chain.roots[1]}'
    id_chat, events = await create(chain, chain.roots[0], conversation_id='chat-a')
    assert event(events, 'terminal.created')['conversation_id'] == 'chat-a'
    assert chain.session.terminal_manager.get_session(id_chat).conversation_id == 'chat-a'
    for fields in [dict(conversation_id='old-chat'), dict(conversation_id='chat-a', workspace_root=str(chain.roots[1]))]:
        events = await chain.invoke('terminal.input', chain.roots[0], session_id=id_chat, data='stale', **fields)
        assert event(events, 'command.result')['level'] == 'error'
    assert chain.session.terminal_manager.get_session(id_chat)._process.stdin.writes == []


@pytest.mark.asyncio
async def test_untrusted_workspace_is_not_admitted(terminal_chain, monkeypatch):
    chain = terminal_chain
    monkeypatch.setattr('backend.workspace.trust.is_workspace_trusted', lambda _root: False)
    for command in ['terminal.create', 'terminal.list', 'terminal.snapshot.request']:
        events = await chain.invoke(command, chain.roots[0])
        assert event(events, 'command.result')['level'] == 'error'
    assert chain.session.terminal_manager.list_sessions_for_conversation(f'workspace:{chain.roots[0]}') == []


@pytest.mark.asyncio
async def test_restart_and_late_output_keep_the_original_workspace(terminal_chain):
    chain = terminal_chain
    root = chain.roots[1]
    original_id, _ = await create(chain, root)
    original = chain.session.terminal_manager.get_session(original_id)
    chain.session.conversation_runtime.active_conversation_id = 'chat-a'
    offset = len(chain.connection.sent)
    await original._on_output(original_id, 'late', 0, 4)
    await original._on_exit(original_id, 0)
    for payload in chain.connection.sent[offset:]:
        assert payload['conversation_id'] == '' and payload['workspace_root'] == str(root)
    events = await chain.invoke('terminal.restart', root, session_id=original_id)
    replacement = event(events, 'terminal.created')
    assert replacement['session_id'] != original_id
    assert replacement['workspace_root'] == str(root)
    assert chain.session.terminal_manager.get_session(original_id) is None
    assert chain.session.terminal_manager.get_session(replacement['session_id']).conversation_id == f'workspace:{root}'


@pytest.mark.asyncio
async def test_failed_kill_or_restart_preserves_the_recovery_handle(terminal_chain, monkeypatch):
    chain = terminal_chain
    root = chain.roots[0]
    session_id, _ = await create(chain, root)
    terminal = chain.session.terminal_manager.get_session(session_id)

    async def not_stopped(_terminal):
        return False

    with monkeypatch.context() as blocked:
        blocked.setattr(TerminalSession, 'kill', not_stopped)
        for command in ['terminal.kill', 'terminal.restart']:
            events = await chain.invoke(command, root, session_id=session_id)
            assert event(events, 'command.result')['level'] == 'error'
            assert chain.session.terminal_manager.get_session(session_id) is terminal
            assert not any(payload['type'] == 'terminal.created' for payload in events)
