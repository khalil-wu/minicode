from __future__ import annotations

import pytest

from backend.artifact.store import ArtifactStore
from backend.attachments.store import AttachmentStore
from backend.conversations.import_export import import_conversation_tree
from backend.conversations.repository import ConversationRepository


def _import_context(tmp_path):
    original_workspace = str(tmp_path / "original")
    target_workspace = str(tmp_path / "target")
    repo = ConversationRepository(tmp_path / "conversations")
    attachments = AttachmentStore(tmp_path / "attachments")
    artifacts = ArtifactStore(storage_dir=tmp_path / "artifacts")
    owner = "conv_original"
    attachments.save(artifact_id="att_visible", content="visible original", metadata={"conversation_id": owner, "workspace_root": original_workspace, "attachment": {"file_name": "visible.txt"}})
    attachments.save(artifact_id="att_hidden", content="unreferenced private original", metadata={"conversation_id": owner, "workspace_root": original_workspace, "attachment": {"file_name": "hidden.txt"}})
    artifact_id = artifacts.save("real tool output", source="fixture", conversation_id=owner, workspace_root=original_workspace)
    source = repo.create_conversation(conversation_id=owner, workspace_root=original_workspace, permission_mode="bypass", transcript=[
        {"id": "input", "role": "user", "content": "Read it", "attachmentRefs": [{"artifactId": "att_visible", "name": "visible.txt", "kind": "document", "mediaType": "text/plain"}]},
        {"id": "answer", "role": "assistant", "content": "Done", "artifacts": [{"artifactId": artifact_id, "kind": "file"}]},
    ])
    return repo, attachments, artifacts, source, artifact_id, target_workspace


def test_import_restores_only_trusted_referenced_resources_in_new_composite_scope(tmp_path):
    repo, attachments, artifacts, source, artifact_id, target = _import_context(tmp_path)
    result = import_conversation_tree(repo, repo.export_conversation_tree(source.id), target, attachment_store=attachments, artifact_store=artifacts)
    owner = result["conversation_id"]
    assert not result["unavailable_artifacts"]
    assert attachments.get("att_visible", conversation_id=owner, workspace_root=target) == "visible original"
    assert artifacts.get(artifact_id, conversation_id=owner, workspace_root=target) == "real tool output"
    assert attachments.get("att_hidden", conversation_id=owner, workspace_root=target) is None
    assert attachments.get("att_visible", conversation_id=owner, workspace_root=source.workspace_root) is None
    assert repo.get_conversation(owner).permission_mode == "confirm" and repo.get_conversation(source.id).permission_mode == "bypass"
    assert attachments.get("att_visible", conversation_id=source.id, workspace_root=source.workspace_root) == "visible original"


@pytest.mark.parametrize("forgery", ["workspace", "unreferenced", "unknown-source"])
def test_external_import_json_cannot_mint_unverified_attachment_grants(tmp_path, forgery):
    repo, attachments, artifacts, source, artifact_id, target = _import_context(tmp_path)
    payload = repo.export_conversation_tree(source.id)
    if forgery == "workspace": payload["conversations"][0]["workspace_root"] = str(tmp_path / "forged-workspace")
    elif forgery == "unknown-source":
        payload["conversations"][0]["id"] = "conv_external"
        payload["selected_conversation_id"] = "conv_external"
    else: payload["conversations"][0]["transcript"][0]["attachmentRefs"].append({"artifactId": "att_hidden", "name": "hidden.txt", "kind": "document"})
    result = import_conversation_tree(repo, payload, target, attachment_store=attachments, artifact_store=artifacts)
    owner = result["conversation_id"]
    forbidden = "att_hidden" if forgery == "unreferenced" else "att_visible"
    assert attachments.get(forbidden, conversation_id=owner, workspace_root=target) is None
    assert any(item["artifact_id"] == forbidden and item["reason"] == "source_unverified" for item in result["unavailable_artifacts"])


def test_import_marks_actual_missing_durable_tool_body(tmp_path):
    repo, attachments, artifacts, source, artifact_id, target = _import_context(tmp_path)
    (tmp_path / "artifacts" / f"{artifact_id}.txt").unlink()
    artifacts = ArtifactStore(storage_dir=tmp_path / "artifacts")
    result = import_conversation_tree(repo, repo.export_conversation_tree(source.id), target, attachment_store=attachments, artifact_store=artifacts)
    assert {item["artifact_id"]: item["reason"] for item in result["unavailable_artifacts"]} == {artifact_id: "original_unavailable"}


@pytest.mark.parametrize("fail_after_commit", [False, True])
def test_failed_import_rolls_back_new_grants_and_histories_without_touching_originals(tmp_path, monkeypatch, fail_after_commit):
    repo, attachments, artifacts, source, artifact_id, target = _import_context(tmp_path)
    child = repo.create_conversation(conversation_id="conv_child_fixture", parent_conversation_id=source.id, workspace_root=source.workspace_root)
    payload = repo.export_conversation_tree(source.id)
    original_save = repo.save_conversation
    saves = []
    def save(record):
        saves.append(record.id)
        if len(saves) == 2:
            if fail_after_commit: original_save(record)
            raise OSError("owned disk-full injection")
        return original_save(record)
    monkeypatch.setattr(repo, "save_conversation", save)
    with pytest.raises(OSError, match="disk-full"):
        import_conversation_tree(repo, payload, target, attachment_store=attachments, artifact_store=artifacts)
    assert {item.id for item in repo.list_conversations()} == {source.id, child.id}
    for owner in saves:
        assert attachments.get("att_visible", conversation_id=owner, workspace_root=target) is None
        assert artifacts.get(artifact_id, conversation_id=owner, workspace_root=target) is None
    assert attachments.get("att_visible", conversation_id=source.id, workspace_root=source.workspace_root) == "visible original"


def test_import_uses_persisted_worktree_owner_before_resetting_git_binding(tmp_path):
    repo, attachments, artifacts, source, artifact_id, target = _import_context(tmp_path)
    worktree = str(tmp_path / "owned-worktree")
    source.worktree_path = worktree
    source.execution_cwd = worktree
    source.git_isolated = True
    repo.save_conversation(source)
    attachments.save(artifact_id="att_visible", content="visible worktree original", metadata={
        "conversation_id": source.id, "workspace_root": worktree, "attachment": {"file_name": "visible.txt"},
    })
    artifacts.share_for_conversation(source.id, source.id, worktree, artifact_ids={artifact_id}, source_workspace_root=source.workspace_root)
    result = import_conversation_tree(repo, repo.export_conversation_tree(source.id), target, attachment_store=attachments, artifact_store=artifacts)
    assert not result["unavailable_artifacts"]
    assert attachments.get("att_visible", conversation_id=result["conversation_id"], workspace_root=target) == "visible worktree original"
    imported = repo.get_conversation(result["conversation_id"])
    assert not imported.worktree_path and not imported.git_isolated
    assert imported.execution_cwd == target
