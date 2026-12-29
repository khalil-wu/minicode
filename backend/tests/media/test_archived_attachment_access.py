from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace

import pytest


def test_svc004_archived_conversation_allows_owner_attachment_preview_and_raw_only(tmp_path: Path):
    import base64

    from backend.attachments.store import AttachmentStore
    from backend.conversations.repository import ConversationRepository
    from backend.services.chat_api_service import (
        ChatApiServiceError,
        attachment_native_payload,
        attachment_preview_payload,
        delete_uploaded_attachment_payload,
    )

    ws_a = tmp_path / "ws_a"
    ws_b = tmp_path / "ws_b"
    ws_a.mkdir()
    ws_b.mkdir()

    repo = ConversationRepository(base_dir=tmp_path / "conversations")
    store = AttachmentStore(base_dir=tmp_path / "attachments")
    conv_a = repo.create_conversation(title="Archived Thread", workspace_root=str(ws_a))
    conv_other = repo.create_conversation(title="Other Thread", workspace_root=str(ws_a))

    txt_id = "att_txt_001"
    store.save(
        artifact_id=txt_id,
        content="Archived attachment hello world",
        metadata={
            "conversation_id": conv_a.id,
            "workspace_root": str(ws_a.resolve()),
            "committed": True,
            "attachment": {
                "file_name": "notes.txt",
                "media_type": "text/plain",
                "kind": "text",
                "size_bytes": 32,
            },
        },
        native_data=base64.b64encode(b"Archived attachment hello world\n").decode("ascii"),
    )
    png_bytes = b"\x89PNG\r\n\x1a\n" + b"\x00" * 16
    img_id = "att_img_002"
    store.save(
        artifact_id=img_id,
        content="",
        metadata={
            "conversation_id": conv_a.id,
            "workspace_root": str(ws_a.resolve()),
            "committed": True,
            "attachment": {
                "file_name": "shot.png",
                "media_type": "image/png",
                "kind": "image",
                "size_bytes": len(png_bytes),
            },
        },
        native_data=base64.b64encode(png_bytes).decode("ascii"),
    )

    repo.set_archived(conv_a.id, True)
    rev_before = repo.get_conversation(conv_a.id).revision

    session_a = SimpleNamespace(
        conversation_repo=repo,
        session_id="sess-a",
        session_lifecycle=SimpleNamespace(workspace_root_for_conversation=lambda _c: str(ws_a.resolve())),
    )
    session_b = SimpleNamespace(
        conversation_repo=repo,
        session_id="sess-b",
        session_lifecycle=SimpleNamespace(workspace_root_for_conversation=lambda _c: str(ws_b.resolve())),
    )
    ws_manager = SimpleNamespace(get_session=lambda sid: session_a if sid == "sess-a" else session_b)

    preview = attachment_preview_payload(
        session_id="sess-a",
        conversation_id=conv_a.id,
        artifact_id=txt_id,
        ws_manager=ws_manager,
        attachment_store=store,
    )
    assert "Archived attachment hello world" in preview["content"]
    assert preview["artifact_id"] == txt_id

    raw_bytes, media_type, filename = attachment_native_payload(
        session_id="sess-a",
        conversation_id=conv_a.id,
        artifact_id=img_id,
        ws_manager=ws_manager,
        attachment_store=store,
    )
    assert raw_bytes == png_bytes
    assert media_type == "image/png"
    assert filename == "shot.png"

    # Reading does NOT unarchive or mutate revision
    after = repo.get_conversation(conv_a.id)
    assert after.archived is True
    assert after.revision == rev_before

    # Cross-conversation and cross-workspace reads stay rejected with 404
    with pytest.raises(ChatApiServiceError) as exc_other_conv:
        attachment_preview_payload(
            session_id="sess-a",
            conversation_id=conv_other.id,
            artifact_id=txt_id,
            ws_manager=ws_manager,
            attachment_store=store,
        )
    assert exc_other_conv.value.status_code == 404

    with pytest.raises(ChatApiServiceError) as exc_other_ws:
        attachment_native_payload(
            session_id="sess-b",
            conversation_id=conv_a.id,
            artifact_id=img_id,
            ws_manager=ws_manager,
            attachment_store=store,
        )
    assert exc_other_ws.value.status_code == 404

    # Deleting uploaded attachments on archived conversations stays blocked with 404
    with pytest.raises(ChatApiServiceError) as exc_del:
        delete_uploaded_attachment_payload(
            session_id="sess-a",
            conversation_id=conv_a.id,
            artifact_id=txt_id,
            workspace_root=str(ws_a),
            ws_manager=ws_manager,
            attachment_store=store,
        )
    assert exc_del.value.status_code == 404
