from pathlib import Path
import subprocess
from types import SimpleNamespace
import pytest

from fastapi import Response

from backend.agent.worktree import create_agent_worktree, cleanup_agent_worktree, resume_agent_worktree
from backend.api.routes_worktree_settings import get_worktree_settings, put_worktree_settings
from backend.conversations.repository import ConversationRepository
from backend.services.conversation_payload_service import create_isolated_worktree_binding, cleanup_isolated_worktree
from backend.services.worktree_settings_service import (
    WorktreePreferences, cleanup_managed_worktrees, is_managed_worktree_path,
    list_managed_worktrees, managed_worktree_root, update_worktree_preferences,
)
from backend.services.workspace_service import main_worktree_root, worktree_has_local_changes
from backend.workspace.worktree import WorktreeManager


@pytest.fixture(autouse=True)
def trusted_repositories(tmp_path, monkeypatch):
    monkeypatch.setattr("backend.workspace.trust.TRUSTED_WORKSPACES_FILE", tmp_path / "trusted-workspaces.json")


def git(root, *args):
    result = subprocess.run(["git", *args], cwd=root, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, encoding="utf-8")
    return result.stdout


def repository(root):
    root.mkdir()
    git(root, "init")
    git(root, "config", "user.email", "offline@example.invalid")
    git(root, "config", "user.name", "Offline fixture")
    (root / "tracked.txt").write_text("original content\n", encoding="utf-8")
    git(root, "add", ".")
    git(root, "commit", "-m", "Initial fixture")
    from backend.workspace.trust import trust_created_task_directory
    trust_created_task_directory(root)
    return root


def test_root_preference_reaches_real_conversation_and_agent_creation_and_survives_a_root_change(tmp_path):
    repo = repository(tmp_path / "repo")
    defaults = get_worktree_settings(Response())
    assert {key: defaults[key] for key in ("worktree_root", "auto_cleanup_enabled", "keep_count", "upstream_refresh_mode")} == {
        "worktree_root": "", "auto_cleanup_enabled": True, "keep_count": 15, "upstream_refresh_mode": "never"}
    configured = tmp_path / "managed pool"
    put_worktree_settings(WorktreePreferences(worktree_root=str(configured), keep_count=7), Response())
    put_worktree_settings(WorktreePreferences(auto_cleanup_enabled=False), Response())
    saved = get_worktree_settings(Response())
    assert saved["keep_count"] == 7 and saved["worktree_root"] == str(configured)
    assert saved["auto_cleanup_enabled"] is False
    conversations = ConversationRepository(tmp_path / "conversations")
    conversation = conversations.create_conversation(workspace_root=str(repo), git_isolated=True)
    creation = create_isolated_worktree_binding(conversation, current_workspace_root=repo, main_worktree_root=main_worktree_root)
    assert creation.created, creation.error_event
    assert Path(creation.worktree_path).parent == configured
    child, error = create_agent_worktree("subagent-child", repo)
    assert not error and child.worktree_path.parent == configured
    put_worktree_settings(WorktreePreferences(worktree_root=str(tmp_path / "next-pool")), Response())
    assert is_managed_worktree_path(Path(creation.worktree_path), repo)
    resumed = resume_agent_worktree(child.worktree_path, expected_repo_root=repo, expected_subagent_id="subagent-child",
        expected_worktree_branch=child.temporary_branch, expected_head_commit=child.head_commit)
    assert resumed == child
    assert cleanup_agent_worktree(resumed) == (False, "")
    bound = conversations.update_workspace_binding(conversation.id, workspace_root=creation.workspace_root,
        worktree_path=creation.worktree_path, git_branch=creation.git_branch, git_isolated=True)
    cleanup = cleanup_isolated_worktree(bound, current_workspace_root=repo, main_worktree_root=main_worktree_root,
        is_path_within=lambda path, root: path.is_relative_to(root), worktree_has_local_changes=worktree_has_local_changes)
    assert cleanup["removed"], cleanup
    assert list_managed_worktrees(repository=conversations) == []
    legacy = repo / ".minicode" / "worktrees" / "existing-user-tree"
    git(repo, "worktree", "add", "-b", "existing-user-tree", str(legacy))
    existing = conversations.create_conversation(workspace_root=str(legacy), git_isolated=True)
    conversations.update_workspace_binding(existing.id, workspace_root=str(legacy), worktree_path=str(legacy), git_isolated=True)
    row = list_managed_worktrees(repository=conversations)[0]
    assert row["path"] == str(legacy) and row["auto_cleanup_eligible"] is False
    update_worktree_preferences(WorktreePreferences(auto_cleanup_enabled=True, keep_count=1))
    assert cleanup_managed_worktrees(repository=conversations) == []
    assert legacy.exists()


def test_auto_cleanup_uses_real_snapshots_and_skips_pinned_loaded_and_dirty_worktrees(tmp_path):
    repo = repository(tmp_path / "repo")
    manager = WorktreeManager(repo)
    pool = managed_worktree_root()
    pool.mkdir(parents=True)
    conversations = ConversationRepository(tmp_path / "conversations")
    paths = {}
    for name in ("pinned", "loaded", "clean", "dirty"):
        path = pool / name
        assert manager.create_worktree(path, branch=f"codex/{name}", new_branch=True)
        paths[name] = path
    pinned = conversations.create_conversation(workspace_root=str(paths["pinned"]), git_isolated=True)
    conversations.set_conversation_pinned(pinned.id, True)
    loaded = conversations.create_conversation(workspace_root=str(paths["loaded"]), git_isolated=True)
    clean = conversations.create_conversation(workspace_root=str(paths["clean"]), git_isolated=True)
    conversations.update_workspace_binding(clean.id, workspace_root=str(paths["clean"]), worktree_path=str(paths["clean"]), git_isolated=True)
    (paths["dirty"] / "unsaved-on-disk.txt").write_text("Keep user work\n", encoding="utf-8")
    paths["newest"] = pool / "newest"
    assert manager.create_worktree(paths["newest"], branch="codex/newest", new_branch=True)
    ws_manager = SimpleNamespace(execution_contexts=SimpleNamespace(contexts=lambda: [SimpleNamespace(conversation_id=loaded.id)]),
        resource_sessions=lambda: ())
    update_worktree_preferences(WorktreePreferences(keep_count=1))
    results = cleanup_managed_worktrees(repository=conversations, ws_manager=ws_manager)
    removed = next(result for result in results if result["path"] == str(paths["clean"]))
    assert removed["removed"] and removed["snapshot_id"]
    snapshot = manager.list_snapshots()[0]
    assert git(repo, "show", f"{snapshot.snapshot_sha}:tracked.txt").strip() == "original content"
    assert not paths["clean"].exists()
    assert all(paths[name].exists() for name in ("pinned", "loaded", "dirty", "newest"))
    assert conversations.get_conversation(clean.id).worktree_path == ""
    assert conversations.get_conversation(clean.id).workspace_root == str(repo)
    assert any(result["path"] == str(paths["dirty"]) and result["error"] == "Worktree has local changes" for result in results)
    update_worktree_preferences(WorktreePreferences(auto_cleanup_enabled=False, keep_count=1))
    assert cleanup_managed_worktrees(repository=conversations, ws_manager=ws_manager) == []


def test_upstream_refresh_setting_reaches_creation_with_real_local_remote(tmp_path):
    repo = repository(tmp_path / "repo")
    branch = git(repo, "branch", "--show-current").strip()
    remote = tmp_path / "origin.git"
    remote.mkdir()
    git(remote, "init", "--bare")
    git(repo, "remote", "add", "origin", str(remote))
    git(repo, "push", "--set-upstream", "origin", branch)
    contributor = tmp_path / "contributor"
    git(tmp_path, "clone", str(remote), str(contributor))
    git(contributor, "config", "user.email", "offline@example.invalid")
    git(contributor, "config", "user.name", "Offline fixture")
    (contributor / "new-upstream.txt").write_text("Actual newer remote commit\n", encoding="utf-8")
    git(contributor, "add", ".")
    git(contributor, "commit", "-m", "New upstream work")
    git(contributor, "push", "origin", branch)
    previous = git(repo, "rev-parse", f"refs/remotes/origin/{branch}")
    manager = WorktreeManager(repo)
    pool = managed_worktree_root()
    assert manager.create_worktree(pool / "without-refresh", branch="codex/without-refresh", new_branch=True)
    assert git(repo, "rev-parse", f"refs/remotes/origin/{branch}") == previous
    update_worktree_preferences(WorktreePreferences(upstream_refresh_mode="best-effort"))
    assert manager.create_worktree(pool / "with-refresh", branch="codex/with-refresh", new_branch=True)
    assert git(repo, "rev-parse", f"refs/remotes/origin/{branch}") == git(contributor, "rev-parse", "HEAD")


def test_list_managed_worktrees_skips_removed_records_and_resolves_alias_paths(tmp_path):
    import json
    from backend.services import worktree_settings_service as wt_service

    repo = repository(tmp_path / "repo")
    manager = WorktreeManager(repo)
    pool = managed_worktree_root()
    pool.mkdir(parents=True)
    active_tree = pool / "pinned-via-alias"
    removed_tree = pool / "marked-removed"
    assert manager.create_worktree(active_tree, branch="codex/alias-keep", new_branch=True)
    assert manager.create_worktree(removed_tree, branch="codex/marked-removed", new_branch=True)

    # Mark one entry removed in the registry even if its directory still exists.
    wt_service.unregister_managed_worktree(removed_tree)

    # Introduce a symlink alias in the registry record path and verify conversation
    # pinning protection still resolves and matches the canonical checkout path.
    alias_parent = tmp_path / "pool-alias"
    try:
        alias_parent.symlink_to(pool, target_is_directory=True)
    except OSError as exc:
        pytest.skip(f"directory symlinks are unavailable: {exc}")

    records = json.loads(wt_service._managed_worktrees_file().read_text(encoding="utf-8"))
    for record in records:
        if Path(record["path"]).resolve() == active_tree.resolve():
            record["path"] = str(alias_parent / "pinned-via-alias")
    wt_service._managed_worktrees_file().write_text(json.dumps(records), encoding="utf-8")

    conversations = ConversationRepository(tmp_path / "conversations")
    pinned = conversations.create_conversation(workspace_root=str(active_tree.resolve()), git_isolated=True)
    conversations.set_conversation_pinned(pinned.id, True)

    listed = list_managed_worktrees(repository=conversations)
    assert [Path(item["path"]).resolve() for item in listed] == [active_tree.resolve()]
    assert listed[0]["pinned"] is True
    assert listed[0]["can_remove"] is False
    assert listed[0]["protection_reason"] == "pinned"


def test_remove_worktree_archives_linked_chats_evicts_memory_and_keeps_snapshot_and_peers(
    tmp_path, monkeypatch,
):
    import asyncio
    from unittest.mock import AsyncMock
    from backend.api import _state as api_state, routes_worktree_settings
    from backend.memory.file_memory import FileMemory
    from backend.memory.job_store import MEMORY_DB_NAME, MemoryJobStore
    from backend.memory.settings import MemoryVersion
    from backend.services import worktree_settings_service as wt_service

    monkeypatch.setattr("backend.memory.file_memory.DATA_ROOT", tmp_path / "memory-data")
    monkeypatch.setattr("backend.memory.file_memory.MEMORY_DIR", tmp_path / "memory-data" / "memory")
    monkeypatch.setattr(wt_service, "WORKTREE_PREFERENCES_FILE", tmp_path / "worktree-preferences.json")
    monkeypatch.setattr(wt_service, "MANAGED_WORKTREES_FILE", tmp_path / "managed-worktrees.json")

    repo = repository(tmp_path / "repo")
    manager = WorktreeManager(repo)
    pool = wt_service.managed_worktree_root()
    pool.mkdir(parents=True)
    clean_tree = pool / "clean-linked"
    dirty_tree = pool / "dirty-linked"
    assert manager.create_worktree(clean_tree, branch="codex/clean-linked", new_branch=True)
    assert manager.create_worktree(dirty_tree, branch="codex/dirty-linked", new_branch=True)
    # Unique committed file on clean worktree branch (not on main).
    (clean_tree / "worktree-only.txt").write_text("only in clean worktree\n", encoding="utf-8")
    git(clean_tree, "add", "worktree-only.txt")
    git(clean_tree, "commit", "-m", "Worktree unique commit")
    expected_blob = git(clean_tree, "rev-parse", "HEAD:worktree-only.txt").strip()
    (dirty_tree / "uncommitted.txt").write_text("dirty change\n", encoding="utf-8")

    wt_service.register_managed_worktree(clean_tree, repo, branch="codex/clean-linked")
    wt_service.register_managed_worktree(dirty_tree, repo, branch="codex/dirty-linked")

    conversations = ConversationRepository(tmp_path / "conversations")
    main_chat = conversations.create_conversation(workspace_root=str(repo), title="Main chat")
    linked_chat = conversations.create_conversation(workspace_root=str(clean_tree), git_isolated=True, title="Linked clean chat")
    conversations.update_workspace_binding(
        linked_chat.id, workspace_root=str(clean_tree), worktree_path=str(clean_tree), git_branch="codex/clean-linked", git_isolated=True,
    )
    dirty_chat = conversations.create_conversation(workspace_root=str(dirty_tree), git_isolated=True, title="Linked dirty chat")
    conversations.update_workspace_binding(
        dirty_chat.id, workspace_root=str(dirty_tree), worktree_path=str(dirty_tree), git_branch="codex/dirty-linked", git_isolated=True,
    )

    recent = int(__import__("time").time())
    mem = FileMemory.for_workspace(repo, version=MemoryVersion.V2)
    store = MemoryJobStore(mem.memory_dir / MEMORY_DB_NAME, reset_lock=mem.reset_lock, version=MemoryVersion.V2)
    for tid in (linked_chat.id, main_chat.id):
        claim = store.claim_stage1(thread_id=tid, source_revision=1, worker_id="w1", lease_seconds=60, retry_limit=1, max_running_jobs=8, now=recent)
        assert claim is not None
        assert store.complete_stage1(claim, raw_memory=tid, rollout_summary=tid, rollout_slug=tid[:6], source_updated_at=recent, now=recent + 1)

    send_list = AsyncMock()
    ws_manager = SimpleNamespace(
        execution_contexts=SimpleNamespace(contexts=lambda: []),
        resource_sessions=lambda: (),
        iter_sessions=lambda: (SimpleNamespace(session_id="ws-1", is_connected=True, send_conversation_list=send_list),),
    )

    # 1. Dirty worktree removal fails and keeps dirty_chat unarchived & directory intact.
    orig_remove_managed = wt_service.remove_managed_worktree
    monkeypatch.setattr(routes_worktree_settings, "remove_managed_worktree",
        lambda path, *, ws_manager=None, archive_conversations=False: orig_remove_managed(
            path, repository=conversations, ws_manager=ws_manager, archive_conversations=archive_conversations,
        ))
    monkeypatch.setattr(api_state, "ws_manager", ws_manager)

    dirty_result = asyncio.run(routes_worktree_settings.remove_worktree(
        routes_worktree_settings.WorktreeRemovalRequest(path=str(dirty_tree))
    ))
    assert dirty_result["removed"] is False
    assert dirty_result["error"] == "Worktree has local changes"
    assert dirty_tree.exists()
    assert conversations.get_conversation(dirty_chat.id).archived is False
    send_list.assert_not_awaited()

    # 2. Clean worktree removal deletes dir, archives linked_chat, keeps snapshot readable, evicts memory, broadcasts WS list, leaves main & dirty unarchived.
    clean_result = asyncio.run(routes_worktree_settings.remove_worktree(
        routes_worktree_settings.WorktreeRemovalRequest(path=str(clean_tree))
    ))
    assert clean_result["removed"] is True
    assert clean_result["archived_conversation_ids"] == [linked_chat.id]
    assert not clean_tree.exists()
    archived_linked = conversations.get_conversation(linked_chat.id)
    assert archived_linked is not None and archived_linked.archived is True
    assert archived_linked.worktree_path == ""
    assert archived_linked.workspace_root == str(repo)
    assert conversations.get_conversation(main_chat.id).archived is False
    assert conversations.get_conversation(dirty_chat.id).archived is False
    summaries = {item.id: item for item in conversations.list_conversations()}
    assert summaries[linked_chat.id].archived is True
    assert summaries[main_chat.id].archived is False
    assert summaries[dirty_chat.id].archived is False
    # Snapshot can still read back unique file hash.
    snap = next(item for item in manager.list_snapshots() if item.id == clean_result["snapshot_id"])
    assert git(repo, "rev-parse", f"{snap.snapshot_sha}:worktree-only.txt").strip() == expected_blob
    # Memory outputs for linked_chat evicted while main_chat retained.
    assert [o.thread_id for o in store.list_stage1_outputs(limit=None, max_unused_days=30)] == [main_chat.id]
    send_list.assert_awaited_once()


def test_put_worktree_settings_oserror_hides_filesystem_path(monkeypatch):
    from fastapi import HTTPException, Response
    from backend.api import routes_worktree_settings
    from backend.services.worktree_settings_service import WorktreePreferences

    def fail_update(_req):
        raise IsADirectoryError(21, "Is a directory", "/tmp/secret-user/worktree-settings.json")

    monkeypatch.setattr(routes_worktree_settings, "update_worktree_preferences", fail_update)
    with pytest.raises(HTTPException) as exc:
        routes_worktree_settings.put_worktree_settings(WorktreePreferences(keep_count=12), Response())
    assert exc.value.status_code == 500
    assert exc.value.detail == "Failed to save worktree preferences"
    assert "/tmp/secret-user" not in str(exc.value.detail)


