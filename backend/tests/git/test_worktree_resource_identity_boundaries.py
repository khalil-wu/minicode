from __future__ import annotations

import os
from pathlib import Path

import pytest

from backend.atomic_io import canonical_file_path_key
from backend.conversations.repository import ConversationRepository
from backend.conversations.thread_resources import resource_reference, validate_resource_identity, worktree_identity


def _long_worktree(tmp_path, name):
    path = tmp_path / ("中" * 45) / ("文" * 45) / name
    path.mkdir(parents=True)
    assert len(canonical_file_path_key(path).encode("utf-8")) > 256
    return path


def test_long_utf8_worktree_membership_preserves_paths_cold_clone_and_opaque_owner_lookup(tmp_path):
    root = _long_worktree(tmp_path, "checkout")
    repository = ConversationRepository(tmp_path / "conversations")
    short = Path("/") / "minicode-short-worktree-identity"
    assert worktree_identity(short) == canonical_file_path_key(short)
    with pytest.raises(ValueError, match="256 bytes"):
        validate_resource_identity("worktree", canonical_file_path_key(root), {})

    original = repository.create_conversation(workspace_root=str(root), worktree_path=str(root), git_isolated=True)
    reference = repository.thread_resources.list(original.id)["data"][0]
    identity = reference["identity_key"]
    assert identity != canonical_file_path_key(root)
    assert len(identity.encode("utf-8")) <= 256
    assert reference["payload"] == {"root": str(root), "workspaceRoot": str(root), "backend": "git"}
    clone = repository.clone_conversation(original.id)
    cold = ConversationRepository(repository.storage_root)
    original_refs = cold.thread_resources.list(original.id)["data"]
    clone_refs = cold.thread_resources.list(clone.id)["data"]
    assert original_refs == [reference]
    assert clone_refs[0]["identity_key"] == identity
    assert clone_refs[0]["payload"] == reference["payload"]
    assert clone_refs[0]["id"] != reference["id"]
    owners = cold.thread_resources.owners("worktree", identity)["data"]
    assert {owner["thread_id"] for owner in owners} == {original.id, clone.id}
    assert cold.thread_resources.remove(original.id, "worktree", identity) == reference
    assert cold.thread_resources.owners("worktree", identity)["data"] == [{"thread_id": clone.id, "archived": False}]
    assert cold.thread_resources.list(clone.id)["data"] == clone_refs


def test_long_registered_worktree_aliases_deduplicate_and_unregister_the_emitted_identity(tmp_path):
    root = _long_worktree(tmp_path, "registered")
    nested = root / "alias-parent"
    nested.mkdir()
    alias = nested / ".."
    repository = ConversationRepository(tmp_path / "conversations")
    record = repository.create_conversation()
    repository.register_worktree(record.id, path=str(root), backend="git", workspace_root=str(root))
    first = repository.thread_resources.list(record.id)["data"][0]
    repository.register_worktree(record.id, path=str(alias), backend="git", workspace_root=str(root))
    assert repository.thread_resources.list(record.id)["data"] == [first]
    assert worktree_identity(alias) == first["identity_key"]
    if os.name == "posix":
        linked = tmp_path / "actual-symlink-alias"
        linked.symlink_to(root, target_is_directory=True)
        repository.register_worktree(record.id, path=str(linked), backend="git", workspace_root=str(root))
        assert repository.thread_resources.list(record.id)["data"] == [first]
        assert worktree_identity(linked) == first["identity_key"]
    assert len(repository.get_conversation(record.id).worktree_registrations) == 1
    cold = ConversationRepository(repository.storage_root)
    cold.unregister_worktree(record.id, path=str(alias))
    assert cold.thread_resources.list(record.id)["data"] == []
    assert cold.get_conversation(record.id).worktree_registrations == []


def test_long_workspace_rebinding_removes_previous_reference_and_preserves_relative_execution_cwd(tmp_path):
    previous = _long_worktree(tmp_path, "previous")
    next_root = _long_worktree(tmp_path, "next")
    (previous / "package").mkdir()
    (next_root / "package").mkdir()
    repository = ConversationRepository(tmp_path / "conversations")
    record = repository.create_conversation(workspace_root=str(previous), worktree_path=str(previous),
        execution_cwd=str(previous / "package"), git_isolated=True)
    previous_identity = repository.thread_resources.list(record.id)["data"][0]["identity_key"]
    bound = repository.update_workspace_binding(record.id, workspace_root=str(next_root), worktree_path=str(next_root), git_isolated=True)
    reference = repository.thread_resources.list(record.id)["data"][0]
    assert bound.execution_cwd == str(next_root / "package")
    assert reference["identity_key"] != previous_identity
    assert reference["payload"]["root"] == str(next_root)
    assert repository.thread_resources.owners("worktree", previous_identity)["data"] == []
    repository.update_workspace_binding(record.id, workspace_root=str(next_root), worktree_path="", git_isolated=False)
    assert ConversationRepository(repository.storage_root).thread_resources.list(record.id)["data"] == []


def test_existing_legacy_path_membership_is_migrated_without_consuming_capacity_or_replacing_its_owner(tmp_path):
    root = _long_worktree(tmp_path, "legacy")
    repository = ConversationRepository(tmp_path / "conversations")
    record = repository.create_conversation()
    legacy = resource_reference("worktree", canonical_file_path_key(root),
        {"root": str(root), "workspaceRoot": str(root), "backend": "git"})
    legacy_identity = legacy["identity_key"]
    references = [resource_reference("note", f"note-{index}", {"index": index}) for index in range(99)] + [legacy]
    repository._mutate_meta(record.id, lambda current: setattr(current, "resource_references", references))
    repository.register_worktree(record.id, path=str(root), backend="git", workspace_root=str(root))
    actual = repository.thread_resources.list(record.id)["data"]
    migrated = next(item for item in actual if item["attachment_type"] == "worktree")
    assert len(actual) == 100
    assert migrated["identity_key"] != legacy_identity
    assert migrated["identity_key"] == worktree_identity(root)
    assert {key: migrated[key] for key in ("id", "created_at", "payload")} == {key: legacy[key] for key in ("id", "created_at", "payload")}
    with pytest.raises(ValueError, match="256 bytes"):
        repository.thread_resources.add(record.id, "note", canonical_file_path_key(root), {})
    with pytest.raises(ValueError, match="at most 100"):
        repository.thread_resources.add(record.id, "note", "overflow", {})


@pytest.mark.parametrize("operation", ["clear_binding", "unregister"])
def test_legacy_long_path_reference_remains_removable_by_workspace_lifecycle(tmp_path, operation):
    root = _long_worktree(tmp_path, "retired")
    repository = ConversationRepository(tmp_path / "conversations")
    record = repository.create_conversation()
    legacy = resource_reference("worktree", canonical_file_path_key(root),
        {"root": str(root), "workspaceRoot": str(root), "backend": "git"})

    def recovered(current):
        current.worktree_path = str(root)
        current.workspace_root = str(root)
        current.resource_references = [legacy]
        current.worktree_registrations = [{"path": str(root), "backend": "git", "workspace_root": str(root)}]

    repository._mutate_meta(record.id, recovered)
    if operation == "clear_binding":
        repository.update_workspace_binding(record.id, workspace_root=str(root), worktree_path="", git_isolated=False)
    else:
        repository.unregister_worktree(record.id, path=str(root))
    assert ConversationRepository(repository.storage_root).thread_resources.list(record.id)["data"] == []
