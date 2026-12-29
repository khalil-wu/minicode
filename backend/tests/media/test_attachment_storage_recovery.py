from __future__ import annotations

import asyncio
import errno
import json
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from backend.artifact.store import ArtifactStore
from backend.attachments.store import AttachmentStore
from backend.conversations.repository import ConversationRepository
from backend.services.chat_api_service import attachment_preview_payload
from backend.services.conversation_resources_service import conversation_resource_page


def _resource_context(tmp_path):
    attachments = AttachmentStore(tmp_path / "attachments")
    artifacts = ArtifactStore(storage_dir=tmp_path / "artifacts")
    attachments.save(artifact_id="healthy", content="healthy content", metadata={"conversation_id": "conv_resource_owner", "attachment": {"file_name": "healthy.txt"}})
    attachments.save(artifact_id="broken", content="private foreign content", metadata={"conversation_id": "foreign", "attachment": {"file_name": "private.txt"}})
    broken = tmp_path / "attachments" / "broken.json"
    broken.write_bytes(b"{truncated")
    repo = ConversationRepository(tmp_path / "conversations")
    repo.create_conversation(conversation_id="conv_resource_owner")
    session = SimpleNamespace(conversation_repo=repo, attachment_store=attachments, artifact_store=artifacts,
        session_lifecycle=SimpleNamespace(workspace_root_for_conversation=lambda record: record.workspace_root))
    return attachments, broken, session, SimpleNamespace(get_session=lambda identifier: session)


def _save_attachment(store, identifier, conversation_id="conv_attachment"):
    store.save(artifact_id=identifier, content="Uploaded data", metadata={"conversation_id": conversation_id, "workspace_root": "",
        "attachment": {"artifact_id": identifier, "file_name": identifier + ".txt", "type": "text"}})


def test_corrupt_attachment_inventory_keeps_healthy_items_and_reports_incomplete_scope(tmp_path):
    attachments, broken, session, manager = _resource_context(tmp_path)
    index = tmp_path / "attachments" / "index.json"
    index.unlink()
    session.attachment_store = AttachmentStore(tmp_path / "attachments")
    page = conversation_resource_page(session_id="fixture", conversation_id="conv_resource_owner", ws_manager=manager)
    assert [item["artifact_id"] for item in page["items"]] == ["healthy"]
    assert page["read_errors"][0]["error_type"] == "JSONDecodeError"
    assert not page["read_errors"][0]["artifact_id"]
    assert "broken" not in json.dumps(page["read_errors"]) and "private" not in json.dumps(page["read_errors"])
    assert not index.exists() and broken.read_bytes() == b"{truncated"


def test_corrupt_other_attachment_does_not_break_healthy_alias_resolution(tmp_path):
    attachments, broken, _, _ = _resource_context(tmp_path)
    (tmp_path / "attachments" / "index.json").unlink()
    assert attachments.resolve_content("healthy.txt", conversation_id="conv_resource_owner")[1] == "healthy content"
    with pytest.raises(json.JSONDecodeError):
        attachments.resolve_content("missing.txt", conversation_id="conv_resource_owner")
    assert broken.read_bytes() == b"{truncated"


@pytest.mark.parametrize("invalidate_index", [False, True])
def test_partial_attachment_delete_purges_healthy_owned_bytes_before_real_error(tmp_path, invalidate_index):
    attachments, broken, _, _ = _resource_context(tmp_path)
    if invalidate_index: (tmp_path / "attachments" / "index.json").unlink()
    with pytest.raises(json.JSONDecodeError): attachments.delete_for_conversation("conv_resource_owner")
    assert not (tmp_path / "attachments" / "healthy.json").exists()
    assert broken.read_bytes() == b"{truncated"


def test_multiple_attachment_corruptions_report_aggregate_after_healthy_delete(tmp_path):
    attachments, broken, _, _ = _resource_context(tmp_path)
    (tmp_path / "attachments" / "another-broken.json").write_bytes(b"{also truncated")
    with pytest.raises(ExceptionGroup) as failure: attachments.delete_for_conversation("conv_resource_owner")
    assert len(failure.value.exceptions) == 2
    assert not (tmp_path / "attachments" / "healthy.json").exists() and broken.exists()


@pytest.mark.parametrize("route", ["preview", "raw"])
def test_requested_attachment_corruption_is_http_storage_error_not_missing(tmp_path, monkeypatch, route):
    from backend.api import _state, routes_chat
    attachments, _, session, manager = _resource_context(tmp_path)
    (tmp_path / "attachments" / "healthy.json").write_bytes(b"{bad requested record")
    monkeypatch.setattr(_state, "ws_manager", manager)
    monkeypatch.setattr(routes_chat, "_get_attachment_store", lambda: attachments)
    async def run():
        if route == "preview": await routes_chat.preview_attachment(session_id="fixture", conversation_id="conv_resource_owner", artifact_id="healthy")
        else: await routes_chat.raw_attachment(request=SimpleNamespace(headers={}), session_id="fixture", conversation_id="conv_resource_owner", artifact_id="healthy", asset_token=None, download=False)
    with pytest.raises(HTTPException) as failure: asyncio.run(run())
    assert failure.value.status_code == 500 and "JSONDecodeError" in failure.value.detail
    assert (tmp_path / "attachments" / "healthy.json").exists()


def test_existing_attachment_store_inventory_observes_another_store_upload(tmp_path):
    first = AttachmentStore(tmp_path)
    _save_attachment(first, "att_first")
    second = AttachmentStore(tmp_path)
    _save_attachment(second, "att_second")
    _save_attachment(second, "att_other", "conv_other")
    assert {identifier for identifier, _ in first.list_metadata(conversation_id="conv_attachment", workspace_root="")} == {"att_first", "att_second"}


@pytest.mark.parametrize("failure", ["json", "eacces"])
def test_attachment_read_api_and_delete_preserve_actual_storage_error(tmp_path, monkeypatch, failure):
    store = AttachmentStore(tmp_path / "attachments")
    _save_attachment(store, "att_bad")
    path = tmp_path / "attachments" / "att_bad.json"
    if failure == "json":
        path.write_text("{broken", encoding="utf-8")
        expected = json.JSONDecodeError
    else:
        original_read = Path.read_text

        def read(candidate, *args, **kwargs):
            if candidate == path:
                raise PermissionError(errno.EACCES, "permission denied", str(candidate))
            return original_read(candidate, *args, **kwargs)

        monkeypatch.setattr(Path, "read_text", read)
        expected = PermissionError
    repo = ConversationRepository(tmp_path / "conversations")
    conversation = repo.create_conversation(conversation_id="conv_attachment")
    session = SimpleNamespace(conversation_repo=repo, session_lifecycle=SimpleNamespace(workspace_root_for_conversation=lambda _: ""))
    manager = SimpleNamespace(get_session=lambda _: session)
    with pytest.raises(expected):
        attachment_preview_payload(session_id="audit", conversation_id=conversation.id, artifact_id="att_bad", ws_manager=manager, attachment_store=store)
    with pytest.raises(expected):
        store.delete_for_conversation(conversation.id)
    assert path.exists()
