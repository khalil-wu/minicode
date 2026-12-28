from __future__ import annotations

import asyncio
from copy import deepcopy
from pathlib import Path
from types import SimpleNamespace

import pytest

from backend.artifact.store import ArtifactStore
from backend.attachments.materializer import (
    conversation_uploads_dir,
    materialize_attachment_bytes,
    materialize_conversation_attachment,
)
from backend.attachments.store import AttachmentStore
from backend.config import PermissionSettings
from backend.permissions.checker import PermissionChecker
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.services.chat_api_service import (
    AttachmentUploadContext,
    ChatApiServiceError,
    upload_document_payload,
)
from backend.tools.path_resolution import PathTraversalError, _resolve_path
from backend.ws.handlers.conversation import ensure_conversation_upload_paths


@pytest.fixture
def uploads(tmp_path, monkeypatch):
    from backend.conversations import repository

    monkeypatch.setattr(repository, "CONVERSATION_DATA_DIR", tmp_path / "conversations")
    return tmp_path / "conversations" / "uploads"


def test_real_upload_cold_restore_and_canonical_exec_read_the_same_bytes(tmp_path, uploads):
    from backend.tests.harness.test_harness_request_ownership import (
        _read_with_canonical_command,
    )

    source = "完整内容\nThe same uploaded bytes survive a cold restore.\n"
    artifacts = ArtifactStore(storage_dir=tmp_path / "artifacts")
    attachment_root = tmp_path / "attachments"
    store = AttachmentStore(attachment_root)
    context = AttachmentUploadContext(session_id="upload", conversation_id="audit", conversation=None,
        workspace_root=tmp_path, artifact_store=artifacts, attachment_store=store, release_upload=lambda: None)
    try:
        response = upload_document_payload(context=context, file_name="source.txt", raw_content=source.encode())
        attachment = response["attachment"]
        path = Path(attachment["local_path"])
        assert path.read_bytes() == source.encode()
        assert "data" not in attachment
        stored = store.get_payload(attachment["artifact_id"], conversation_id="audit", workspace_root=str(tmp_path))
        assert stored["metadata"]["attachment"]["local_path"] == str(path)
        path.unlink()
        cold = {"id": "audit", "workspace_root": str(tmp_path), "transcript": [
            {"role": "user", "content": "Inspect", "attachments": [deepcopy(attachment)]},
        ]}
        ensure_conversation_upload_paths(SimpleNamespace(attachment_store=AttachmentStore(attachment_root),
            artifact_store=artifacts), cold)
        recovered = Path(cold["transcript"][0]["attachments"][0]["local_path"])
        assert recovered.read_bytes() == source.encode()
        asyncio.run(_read_with_canonical_command(tmp_path, recovered, source))
    finally:
        artifacts.shutdown()


def test_fork_copies_only_the_attachments_granted_to_the_child(tmp_path, uploads):
    store = AttachmentStore(tmp_path / "attachments")
    references = []
    for artifact_id in ("shared", "private"):
        path = materialize_attachment_bytes(conversation_id="parent", attachment_id=artifact_id,
            file_name=f"{artifact_id}.txt", media_type="text/plain", raw_bytes=artifact_id.encode())
        reference = {"artifact_id": artifact_id, "file_name": f"{artifact_id}.txt", "media_type": "text/plain",
            "local_path": str(path), "path": str(path)}
        store.save(artifact_id=artifact_id, content=artifact_id, metadata={"conversation_id": "parent",
            "workspace_root": str(tmp_path), "attachment": reference})
        references.append(reference)
    assert store.share_for_conversation("parent", "child", tmp_path, artifact_ids={"shared"}) == 1
    child_files = list(conversation_uploads_dir("child").iterdir())
    assert len(child_files) == 1 and child_files[0].read_text() == "shared"
    child_ref = deepcopy(references[0])
    restored = materialize_conversation_attachment(child_ref, conversation_id="child", workspace_root=tmp_path,
        attachment_store=AttachmentStore(tmp_path / "attachments"))
    assert restored == child_files[0]
    assert child_ref["path"] == child_ref["local_path"] == str(restored)
    assert store.get_payload("private", conversation_id="child", workspace_root=str(tmp_path)) is None


def test_fork_restores_original_binary_copy_when_store_only_has_extracted_text(tmp_path, uploads):
    raw = b"original document bytes"
    path = materialize_attachment_bytes(conversation_id="parent", attachment_id="document",
        file_name="document.docx", raw_bytes=raw)
    reference = {"artifact_id": "document", "file_name": "document.docx", "kind": "document",
        "media_type": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "local_path": str(path), "path": str(path)}
    store = AttachmentStore(tmp_path / "attachments")
    store.save(artifact_id="document", content="Extracted document text", metadata={
        "conversation_id": "parent", "workspace_root": str(tmp_path), "attachment": reference})
    assert store.share_for_conversation("parent", "child", tmp_path, artifact_ids={"document"}) == 1
    child = deepcopy(reference)
    restored = materialize_conversation_attachment(child, conversation_id="child", workspace_root=tmp_path,
        attachment_store=AttachmentStore(tmp_path / "attachments"))
    assert restored.parent == conversation_uploads_dir("child")
    assert restored.read_bytes() == raw
    assert child["path"] == child["local_path"] == str(restored)


def test_upload_paths_stay_owner_scoped_even_with_a_broad_readable_root(tmp_path, uploads):
    path = materialize_attachment_bytes(conversation_id="owner", attachment_id="source", file_name="source.txt",
        media_type="text/plain", raw_bytes=b"owned bytes")
    checker = PermissionChecker(PermissionSettings(), tmp_path)
    owner = PermissionContext(conversation_id="owner", workspace_root=tmp_path)
    foreign = PermissionContext(conversation_id="other", workspace_root=tmp_path,
        filesystem_constraints={"readable_roots": [str(uploads)]})
    assert checker.validate_file_operation(str(path), "read", context=owner)[0]
    assert not checker.validate_file_operation(str(path), "write", context=owner)[0]
    assert not checker.validate_file_operation(str(path), "read", context=foreign)[0]
    for permission in (owner, foreign):
        context = ToolExecutionContext(permission=permission, conversation_id=permission.conversation_id, workspace_root=tmp_path)
        if permission is owner:
            assert _resolve_path(str(path), context, allow_declared_read_root=True) == path
        else:
            with pytest.raises(PathTraversalError):
                _resolve_path(str(path), context, allow_workspace_escape=True)


def test_same_length_content_replaces_the_cached_upload_and_symlinks_are_rejected(tmp_path, uploads):
    args = {"conversation_id": "owner", "attachment_id": "source", "file_name": "source.txt", "media_type": "text/plain"}
    path = materialize_attachment_bytes(**args, raw_bytes=b"first")
    assert materialize_attachment_bytes(**args, raw_bytes=b"later") == path
    assert path.read_bytes() == b"later"
    target = path.parent / "target.txt"
    target.write_bytes(b"target")
    path.unlink()
    path.symlink_to(target)
    assert materialize_attachment_bytes(**args, raw_bytes=b"later") is None
    assert target.read_bytes() == b"target"


def test_binary_attachment_without_original_bytes_is_not_replaced_with_extracted_text(tmp_path, uploads):
    store = AttachmentStore(tmp_path / "attachments")
    reference = {"artifact_id": "pdf", "file_name": "source.pdf", "media_type": "application/pdf", "kind": "document"}
    store.save(artifact_id="pdf", content="Extracted text is not a PDF file.",
        metadata={"conversation_id": "owner", "workspace_root": str(tmp_path), "attachment": reference})
    assert materialize_conversation_attachment(reference, conversation_id="owner", workspace_root=tmp_path,
        attachment_store=store) is None
    assert "local_path" not in reference


def test_artifact_fallback_never_retries_without_owner_scope(tmp_path, uploads):
    calls = []

    class Store:
        def get(self, artifact_id, **owner):
            calls.append(owner)
            if owner:
                raise TypeError("unavailable owner-aware store")
            return {"content": "another conversation's bytes", "media_type": "text/plain"}

    reference = {"artifact_id": "private", "file_name": "private.txt", "media_type": "text/plain"}
    assert materialize_conversation_attachment(reference, conversation_id="owner", workspace_root=tmp_path,
        artifact_store=Store()) is None
    assert calls == [{"conversation_id": "owner", "workspace_root": str(tmp_path)}]


def test_upload_does_not_report_success_when_local_staging_fails(tmp_path, uploads, monkeypatch):
    from backend.attachments import materializer

    monkeypatch.setattr(materializer, "_write_staged_bytes", lambda *args: None)
    rollbacks = []
    artifacts = ArtifactStore(storage_dir=tmp_path / "artifacts")
    context = AttachmentUploadContext(session_id="upload", conversation_id="audit", conversation=None,
        workspace_root=tmp_path, artifact_store=artifacts, attachment_store=AttachmentStore(tmp_path / "attachments"),
        release_upload=lambda: None, rollback_created_conversation=lambda: rollbacks.append(True))
    try:
        with pytest.raises(ChatApiServiceError, match="Failed to stage") as error:
            upload_document_payload(context=context, file_name="source.txt", raw_content=b"upload bytes")
        assert error.value.status_code == 500
        assert rollbacks == [True]
        assert list((tmp_path / "attachments").glob("art_*.json")) == []
    finally:
        artifacts.shutdown()


def test_directory_symlink_cannot_alias_another_conversations_uploads(tmp_path, uploads):
    path = materialize_attachment_bytes(conversation_id="owner", attachment_id="source", file_name="source.txt",
        media_type="text/plain", raw_bytes=b"owner's bytes")
    alias = uploads / "alias"
    alias.symlink_to(path.parent, target_is_directory=True)
    assert conversation_uploads_dir("alias") is None
    assert materialize_attachment_bytes(conversation_id="alias", attachment_id="source", file_name="source.txt",
        media_type="text/plain", raw_bytes=b"replacement") is None
    reference = {"local_path": str(alias / path.name), "path": str(alias / path.name)}
    assert materialize_conversation_attachment(reference, conversation_id="alias") is None
    checker = PermissionChecker(PermissionSettings(), tmp_path)
    permission = PermissionContext(conversation_id="alias", workspace_root=tmp_path)
    assert not checker.validate_file_operation(str(alias / path.name), "read", context=permission)[0]
    assert path.read_bytes() == b"owner's bytes"


def test_explicit_bytes_update_existing_path_and_empty_content_is_retained(tmp_path, uploads):
    reference = {"artifact_id": "source", "file_name": "source.txt", "media_type": "text/plain"}
    path = materialize_conversation_attachment(reference, conversation_id="owner", raw_bytes=b"first")
    assert materialize_conversation_attachment(reference, conversation_id="owner", raw_bytes=b"later") == path
    assert path.read_bytes() == b"later"
    assert materialize_conversation_attachment(reference, conversation_id="owner", raw_bytes=b"") == path
    assert path.is_file() and path.read_bytes() == b""
    assert materialize_conversation_attachment(reference, conversation_id="owner") == path


def test_empty_upload_keeps_the_existing_ingestion_error_instead_of_staging_500(tmp_path, uploads):
    artifacts = ArtifactStore(storage_dir=tmp_path / "artifacts")
    context = AttachmentUploadContext(session_id="upload", conversation_id="audit", conversation=None,
        workspace_root=tmp_path, artifact_store=artifacts, attachment_store=AttachmentStore(tmp_path / "attachments"),
        release_upload=lambda: None)
    try:
        with pytest.raises(ChatApiServiceError, match="Uploaded file is empty") as error:
            upload_document_payload(context=context, file_name="empty.txt", raw_content=b"")
        assert error.value.status_code == 400
    finally:
        artifacts.shutdown()
