from __future__ import annotations

import subprocess
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from backend.services import conversation_worktree_handoff_service as handoff
from backend.ws.handlers import conversation as conversation_handlers


@pytest.mark.asyncio
async def test_handoff_reports_stash_restore_failure_during_rollback(tmp_path, monkeypatch):
    conversation = SimpleNamespace(id="handoff", worktree_path=str(tmp_path / "worktree"), workspace_root=str(tmp_path), git_branch="feature")
    emit = AsyncMock()
    session = SimpleNamespace(main_worktree_root=lambda path: tmp_path, emit_command_result=emit)
    monkeypatch.setattr(handoff, "stash_workspace_changes", lambda *args, **kwargs: (True, "a" * 40))
    monkeypatch.setattr(handoff, "switch_main_checkout", lambda *args: (False, "switch failed"))
    monkeypatch.setattr(handoff, "restore_workspace_stash", lambda *args: (False, "restore failed"))
    monkeypatch.setattr("backend.workspace.worktree.WorktreeManager", lambda root: SimpleNamespace(
        has_local_changes=lambda *args, **kwargs: False,
        safe_remove_worktree=lambda *args, **kwargs: SimpleNamespace(removed=True, snapshot=None, head="", error=None),
        create_worktree=lambda *args, **kwargs: True))
    monkeypatch.setattr(conversation_handlers, "_release_active_sessions_from_conversation_workspace", AsyncMock(return_value=[]))
    monkeypatch.setattr(conversation_handlers, "_switch_active_sessions_to_conversation_workspace", AsyncMock(return_value=[]))
    await conversation_handlers._handle_conversation_worktree_handoff_claimed(session, conversation=conversation,
        conversation_id=conversation.id, target_kind="local", dirty_action="stash", preflight={"source": {"path": conversation.worktree_path}, "main_checkout": {"branch": "main", "head": "h"}})
    assert "restore_workspace_stash:restore failed" in emit.await_args.kwargs["data"]["rollback_errors"]


@pytest.mark.asyncio
async def test_handoff_reports_recovery_when_recreating_the_removed_worktree_raises(tmp_path, monkeypatch):
    conversation = SimpleNamespace(id="handoff", worktree_path=str(tmp_path / "worktree"),
                                   workspace_root=str(tmp_path), git_branch="feature")
    emit = AsyncMock()
    session = SimpleNamespace(main_worktree_root=lambda path: tmp_path, emit_command_result=emit)
    stash_ref = "b" * 40
    monkeypatch.setattr(handoff, "stash_workspace_changes", lambda *args, **kwargs: (True, stash_ref))
    monkeypatch.setattr(handoff, "switch_main_checkout", lambda *args: (False, "checkout locked"))
    restore = Mock()
    monkeypatch.setattr(handoff, "restore_workspace_stash", restore)
    def fail_create(*args, **kwargs):
        raise OSError("worktree creation failed")
    monkeypatch.setattr("backend.workspace.worktree.WorktreeManager", lambda root: SimpleNamespace(
        has_local_changes=lambda *args, **kwargs: False,
        safe_remove_worktree=lambda *args, **kwargs: SimpleNamespace(removed=True, snapshot=None, head="", error=None),
        create_worktree=fail_create))
    monkeypatch.setattr(conversation_handlers, "_release_active_sessions_from_conversation_workspace", AsyncMock(return_value=[]))
    project = AsyncMock(return_value=[])
    monkeypatch.setattr(conversation_handlers, "_switch_active_sessions_to_conversation_workspace", project)

    await conversation_handlers._handle_conversation_worktree_handoff_claimed(session, conversation=conversation,
        conversation_id=conversation.id, target_kind="local", dirty_action="stash", preflight={"source": {"path": conversation.worktree_path}, "main_checkout": {"branch": "main", "head": "h"}})

    result = emit.await_args.kwargs["data"]
    assert result["reason"] == "checkout_switch_failed"
    assert result["stash_ref"] == stash_ref and result["recovery_required"] is True
    assert result["rollback_completed"] is False
    assert "create_worktree:worktree creation failed" in result["rollback_errors"]
    assert stash_ref in emit.await_args.args[1]
    restore.assert_not_called()
    project.assert_not_awaited()


def test_handoff_stash_keeps_its_identity_when_another_stash_is_created(tmp_path):
    def git(*args):
        return subprocess.run(["git", *args], cwd=tmp_path, capture_output=True, text=True, check=True).stdout.strip()
    git("init", "-q")
    (tmp_path / "file").write_text("base\n")
    git("add", "file")
    git("-c", "user.name=Audit", "-c", "user.email=audit@example.invalid", "commit", "-qm", "base")
    (tmp_path / "file").write_text("owned\n")
    ok, revision = handoff.stash_workspace_changes(tmp_path, label="owned")
    assert ok and len(revision) == 40
    (tmp_path / "file").write_text("other\n")
    git("stash", "push", "-m", "other")
    assert handoff.restore_workspace_stash(tmp_path, revision)[0]
    assert (tmp_path / "file").read_text() == "owned\n"
