"""Real Git mutations retain an explicit workspace owner through the WS outbox."""
from __future__ import annotations

import itertools
import subprocess
from pathlib import Path
from types import SimpleNamespace

import pytest
import pytest_asyncio

from backend.services.workspace_service import resolve_requested_workspace, resolve_workspace_cwd
from backend.ws.event_outbox import EventOutbox
from backend.ws.handler import WORKSPACE_SCOPED_EVENT_TYPES, WebSocketSession, _requires_conversation_owner
from backend.ws.handlers import diff
from backend.ws.session_lifecycle import SessionLifecycle


def git(root, *args):
    result = subprocess.run(["git", "-C", str(root), *args], capture_output=True, text=True, check=True)
    return result.stdout


@pytest_asyncio.fixture
async def git_chain(tmp_path, monkeypatch):
    roots = [tmp_path / name for name in ("a", "b")]
    for root in roots:
        root.mkdir()
        git(root, "init", "-q")
        (root / "tracked.txt").write_text("before\n")
        git(root, "add", "tracked.txt")
        git(root, "-c", "user.name=MiniCode", "-c", "user.email=test@example.invalid",
            "commit", "--no-gpg-sign", "-qm", "initial")
    monkeypatch.setattr("backend.workspace.trust.is_workspace_trusted", lambda root: Path(root).resolve() in roots)

    class Connection:
        def __init__(self):
            self.sent = []

        async def send_json(self, payload):
            self.sent.append(payload)

    session = object.__new__(WebSocketSession)
    session.session_id = "git-workspace-chain"
    session.ws_manager = None
    session.environment_manager = None
    session.config = SimpleNamespace()
    session.conversation_runtime = SimpleNamespace(active_conversation_id="")
    session._conversation_streams = {}
    conversation = SimpleNamespace(id="chat-a", workspace_root=str(roots[0]), execution_cwd="", worktree_path="")
    session.conversation_repo = SimpleNamespace(
        get_conversation_summary=lambda owner: conversation if owner == "chat-a" else None,
        get_conversation=lambda owner: conversation if owner == "chat-a" else None,
    )
    session.session_lifecycle = SessionLifecycle(session)
    session.session_lifecycle.current_workspace_root = lambda: roots[0] if session.active_conversation_id else None
    session.resolve_requested_workspace = lambda value=None: resolve_requested_workspace(roots[0], value)
    session.resolve_workspace_cwd = lambda value=None: resolve_workspace_cwd(roots[0], value)
    connection = Connection()
    session.event_outbox = EventOutbox(
        session_id=session.session_id, websocket=connection, replay_root=tmp_path / "replay", replay_limit=100,
        cleanup_tasks=set(), has_active_run=lambda: False,
        requires_conversation_owner=_requires_conversation_owner,
        workspace_scoped_event_types=WORKSPACE_SCOPED_EVENT_TYPES,
    )
    ids = itertools.count()

    async def invoke(command, root, **data):
        command_id = f"git-command-{next(ids)}"
        payload = {"workspace_root": str(root), "workspace": str(root), "source": "unstaged",
            "snapshot_generation": "standalone", "client_command_id": command_id, **data}
        offset = len(connection.sent)
        with session.event_outbox.bind_client_command(command_id, command,
                owner=(str(payload.get("conversation_id") or ""), str(root))):
            handler = getattr(diff, f"handle_{command.replace('.', '_')}")
            assert await handler(session, payload)
        await session.event_outbox.drain_delivery()
        return connection.sent[offset:]

    try:
        yield SimpleNamespace(session=session, roots=roots, invoke=invoke)
    finally:
        await session.event_outbox.drain_delivery()
        await session.event_outbox.drain_persistence()


def event(events, kind):
    return next(value for value in events if value["type"] == kind)


@pytest.mark.asyncio
@pytest.mark.parametrize("action", ["stage", "unstage", "revert"])
@pytest.mark.parametrize("target", ["file", "hunk", "all"])
async def test_no_chat_git_mutation_returns_explicit_owner_after_real_index_or_disk_change(git_chain, action, target):
    chain = git_chain
    root = chain.roots[0]
    (root / "tracked.txt").write_text("changed\n")
    if action == "unstage":
        git(root, "add", "tracked.txt")
    command = f"diff.git_{action}_{target}"
    fields = {"source": "staged" if action == "unstage" else "unstaged", "confirmed": True}
    if target != "all":
        fields["path"] = "tracked.txt"
    if target == "hunk":
        fields["hunk_index"] = 0
    events = await chain.invoke(command, root, **fields)
    action_event = event(events, command)
    result = event(events, "command.result")
    assert action_event["conversation_id"] == result["conversation_id"] == result["data"]["conversation_id"] == ""
    assert action_event["workspace_root"] == result["workspace_root"] == result["data"]["workspace_root"] == str(root)
    assert action_event["execution_cwd"] == str(root)
    assert action_event["client_command_id"] == result["client_command_id"] == result["data"]["client_command_id"]
    assert action_event["request_id"] == action_event["client_command_id"]
    assert action_event["seq"] < result["seq"]
    assert result["level"] == "success" and result["data"]["ok"] is True
    assert git(root, "show", ":tracked.txt") == ("changed\n" if action == "stage" else "before\n")
    assert (root / "tracked.txt").read_text() == ("before\n" if action == "revert" else "changed\n")
    assert git(chain.roots[1], "status", "--porcelain") == ""


@pytest.mark.asyncio
async def test_standalone_owner_does_not_fall_back_to_selected_chat(git_chain):
    chain = git_chain
    chain.session.conversation_runtime.active_conversation_id = "chat-a"
    root = chain.roots[1]
    (root / "tracked.txt").write_text("workspace b\n")
    events = await chain.invoke("diff.git_stage_file", root, path="tracked.txt")
    assert event(events, "diff.git_stage_file")["conversation_id"] == ""
    assert event(events, "command.result")["data"]["conversation_id"] == ""
    assert git(root, "show", ":tracked.txt") == "workspace b\n"
    assert git(chain.roots[0], "status", "--porcelain") == ""


@pytest.mark.asyncio
async def test_chat_snapshot_keeps_its_owner_and_rejects_foreign_root(git_chain):
    chain = git_chain
    chain.session.conversation_runtime.active_conversation_id = "chat-a"
    root = chain.roots[0]
    (root / "tracked.txt").write_text("chat change\n")
    events = await chain.invoke("diff.git_working_tree", root, conversation_id="chat-a")
    snapshot = event(events, "diff.git_working_tree")
    events = await chain.invoke("diff.git_stage_file", root, conversation_id="chat-a", path="tracked.txt",
        snapshot_generation=snapshot["snapshot_generation"])
    assert event(events, "diff.git_stage_file")["conversation_id"] == "chat-a"
    assert event(events, "command.result")["data"]["conversation_id"] == "chat-a"
    foreign = chain.roots[1]
    (foreign / "tracked.txt").write_text("foreign\n")
    events = await chain.invoke("diff.git_stage_file", foreign, conversation_id="chat-a", path="tracked.txt")
    assert event(events, "command.result")["level"] == "error"
    assert git(foreign, "show", ":tracked.txt") == "before\n"


@pytest.mark.asyncio
@pytest.mark.parametrize("fields", [{"hunk_index": -1}, {"hunk_index": 20}, {"path": "../outside.txt"}])
async def test_invalid_action_has_explicit_error_owner_and_preserves_git_state(git_chain, fields):
    root = git_chain.roots[0]
    (root / "tracked.txt").write_text("unchanged index\n")
    events = await git_chain.invoke("diff.git_stage_hunk", root, **{"path": "tracked.txt", "hunk_index": 0, **fields})
    result = event(events, "command.result")
    assert result["level"] == "error"
    assert result["data"]["conversation_id"] == ""
    assert result["data"]["workspace_root"] == str(root)
    assert git(root, "show", ":tracked.txt") == "before\n"
    assert not any(value["type"] == "diff.git_stage_hunk" for value in events)


@pytest.mark.asyncio
async def test_untrusted_root_does_not_apply_git_change(git_chain, monkeypatch):
    root = git_chain.roots[0]
    (root / "tracked.txt").write_text("untrusted\n")
    monkeypatch.setattr("backend.workspace.trust.is_workspace_trusted", lambda root: False)
    result = event(await git_chain.invoke("diff.git_stage_file", root, path="tracked.txt"), "command.result")
    assert result["level"] == "error"
    assert git(root, "show", ":tracked.txt") == "before\n"
