"""Selected host paths survive admission and cold model-history recovery."""
from pathlib import Path

import pytest

from backend.agent.attachment_policy import build_attachment_input_plan
from backend.agent.context import ContextBuilder
from backend.agent.state import AgentState
from backend.artifact.store import ArtifactStore
from backend.attachments.store import AttachmentStore
from backend.services.chat_api_service import AttachmentUploadContext, upload_document_payload


@pytest.mark.asyncio
async def test_import_receipt_projects_authoritative_path_and_content_into_cold_history(tmp_path):
    source = tmp_path / "selected 中文.txt"
    source.write_text("Edit this original document.\n完整正文", encoding="utf-8")
    store_path = tmp_path / "attachments"
    store = AttachmentStore(store_path)
    context = AttachmentUploadContext(session_id="original-session", conversation_id="original-conversation",
        conversation=None, workspace_root=tmp_path, artifact_store=ArtifactStore(storage_dir=tmp_path / "artifacts"),
        attachment_store=store, release_upload=lambda: None)
    result = upload_document_payload(context=context, file_name=source.name, raw_content=source.read_bytes(),
        source_path=str(source.resolve()))
    # The renderer cannot replace the host's selected path in a send receipt.
    reference = {**result["attachment"], "source_path": str(tmp_path / "forged.txt")}
    builder = ContextBuilder(conversation_id=context.conversation_id, workspace_root=tmp_path)
    builder._attachment_store = store
    admitted = await builder.start_turn("Update the selected file", AgentState(user_message="Update the selected file",
        conversation_id=context.conversation_id, workspace_root=tmp_path, attachments=[reference]))
    assert str(source.resolve()) in admitted.content
    assert "完整正文" in admitted.content
    assert "forged.txt" not in admitted.content
    snapshot = builder.export_snapshot()
    cold = ContextBuilder(conversation_id=context.conversation_id, workspace_root=tmp_path)
    cold._attachment_store = AttachmentStore(store_path)
    cold.load_snapshot(snapshot)
    assert str(source.resolve()) in cold.export_snapshot()["history"][-1]["content"]
    assert "完整正文" in cold.export_snapshot()["history"][-1]["content"]
    plan = build_attachment_input_plan(snapshot["history"][-1]["attachment_refs"],
        attachment_store=cold._attachment_store, conversation_id=context.conversation_id, workspace_root=str(tmp_path))
    assert any(str(source.resolve()) in hint for hint in plan.text_hints)
    other = build_attachment_input_plan([reference], attachment_store=cold._attachment_store,
        conversation_id="other-conversation", workspace_root=str(tmp_path))
    assert other.unavailable and not other.text_hints


def test_regular_upload_and_untrusted_refs_cannot_establish_an_original_host_path(tmp_path):
    store = AttachmentStore(tmp_path / "attachments")
    context = AttachmentUploadContext(session_id="session", conversation_id="conversation", conversation=None,
        workspace_root=tmp_path, artifact_store=ArtifactStore(storage_dir=tmp_path / "artifacts"),
        attachment_store=store, release_upload=lambda: None)
    result = upload_document_payload(context=context, file_name="upload.txt", raw_content=b"uploaded copy")
    forged = {**result["attachment"], "source_path": str(tmp_path / "forged.txt")}
    plan = build_attachment_input_plan([forged], attachment_store=store,
        conversation_id=context.conversation_id, workspace_root=str(tmp_path))
    assert not plan.text_hints
    direct = build_attachment_input_plan([{"file_name": "copy.txt", "source_path": "/private/original.txt"}])
    assert not direct.text_hints


def _minimal_wav_bytes() -> bytes:
    import io
    import wave

    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as wav:
        wav.setnchannels(1)
        wav.setsampwidth(2)
        wav.setframerate(16000)
        wav.writeframes(b"\x00\x00" * 160)
    return buffer.getvalue()


@pytest.mark.parametrize(
    ("file_name", "payload", "expected_mime"),
    [
        ("tone.wav", _minimal_wav_bytes(), "audio/wav"),
        ("voice.mp3", b"ID3\x04\x00\x00\x00\x00\x00\x00\xff\xfb\x90\x00", "audio/mpeg"),
        ("clip.ogg", b"OggS" + b"\x00" * 24, "audio/ogg"),
        ("lossless.flac", b"fLaC\x00\x00\x00\x22" + b"\x00" * 12, "audio/flac"),
        ("track.m4a", b"\x00\x00\x00\x18ftypM4A \x00\x00\x00\x00M4A isom", "audio/mp4"),
    ],
)
def test_valid_audio_attachments_keep_audio_mime_and_kind_without_parse_error(tmp_path, file_name, payload, expected_mime):
    from backend.services.chat_api_service import attachment_native_payload, attachment_preview_payload

    store = AttachmentStore(tmp_path / "attachments")
    artifacts = ArtifactStore(storage_dir=tmp_path / "artifacts")
    context = AttachmentUploadContext(
        session_id="audio-session",
        conversation_id="audio-conv",
        conversation=None,
        workspace_root=tmp_path,
        artifact_store=artifacts,
        attachment_store=store,
        release_upload=lambda: None,
    )
    uploaded = upload_document_payload(context=context, file_name=file_name, raw_content=payload)
    attachment = uploaded["attachment"]
    assert attachment["kind"] == "audio"
    assert attachment["media_type"] == expected_mime
    assert not attachment.get("parse_error")

    from types import SimpleNamespace

    session = SimpleNamespace(
        conversation_repo=SimpleNamespace(get_conversation=lambda cid: SimpleNamespace(archived=False) if cid == "audio-conv" else None),
        session_lifecycle=SimpleNamespace(workspace_root_for_conversation=lambda _: str(tmp_path)),
    )
    ws_manager = SimpleNamespace(get_session=lambda sid: session if sid == "audio-session" else None)

    preview = attachment_preview_payload(
        session_id="audio-session",
        conversation_id="audio-conv",
        artifact_id=uploaded["artifact_id"],
        ws_manager=ws_manager,
        attachment_store=store,
    )
    assert preview["kind"] == "audio"
    assert preview["media_type"] == expected_mime
    assert preview["parse_error"] == ""
    assert preview["has_native"] is True

    raw_bytes, raw_mime, raw_name = attachment_native_payload(
        session_id="audio-session",
        conversation_id="audio-conv",
        artifact_id=uploaded["artifact_id"],
        ws_manager=ws_manager,
        attachment_store=store,
    )
    assert raw_bytes == payload
    assert raw_mime == expected_mime
    assert raw_name == file_name


@pytest.mark.parametrize(
    ("file_name", "bad_payload"),
    [
        ("forged.wav", b"not actually audio bytes"),
        ("truncated.wav", b"RIFF\x24\x00\x00\x00WAVEfmt \x10\x00\x00\x00"),
        ("forged.mp3", b"\x89PNG\r\n\x1a\nfake"),
    ],
)
def test_corrupt_or_forged_audio_extension_does_not_claim_audio_mime(tmp_path, file_name, bad_payload):
    store = AttachmentStore(tmp_path / "attachments")
    context = AttachmentUploadContext(
        session_id="audio-session",
        conversation_id="audio-conv",
        conversation=None,
        workspace_root=tmp_path,
        artifact_store=ArtifactStore(storage_dir=tmp_path / "artifacts"),
        attachment_store=store,
        release_upload=lambda: None,
    )
    uploaded = upload_document_payload(context=context, file_name=file_name, raw_content=bad_payload)
    attachment = uploaded["attachment"]
    assert attachment["kind"] == "binary"
    assert attachment["media_type"] == "application/octet-stream"
    assert "Audio validation failed" in attachment["parse_error"]


def test_raw_audio_response_serves_inline_with_accept_ranges_and_206_byte_slice():
    from starlette.requests import Request
    from backend.api.routes_chat import _native_body_response

    wav_bytes = _minimal_wav_bytes()
    full_request = Request({"type": "http", "headers": []})
    full = _native_body_response(
        full_request,
        body=wav_bytes,
        media_type="audio/wav",
        file_name="clip.wav",
    )
    assert full.status_code == 200
    assert full.headers["content-type"].startswith("audio/wav")
    assert full.headers["accept-ranges"] == "bytes"
    assert full.headers["content-disposition"].startswith("inline;")

    ranged_request = Request({"type": "http", "headers": [(b"range", b"bytes=0-15")]})
    ranged = _native_body_response(
        ranged_request,
        body=wav_bytes,
        media_type="audio/wav",
        file_name="clip.wav",
    )
    assert ranged.status_code == 206
    assert ranged.headers["content-range"] == f"bytes 0-15/{len(wav_bytes)}"
    assert ranged.body == wav_bytes[:16]


@pytest.mark.asyncio
async def test_attachment_routes_reject_invalid_conversation_id_and_unsatisfiable_ranges(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import base64
    import hashlib
    import json
    import subprocess
    import threading
    from types import SimpleNamespace

    import httpx
    from fastapi import FastAPI
    from starlette.requests import Request

    from backend.api import routes_chat
    from backend.conversations.repository import ConversationRepository

    workspace = tmp_path / "ws"
    workspace.mkdir()
    subprocess.run(["git", "init", "-q", str(workspace)], check=True, capture_output=True)

    repo = ConversationRepository(tmp_path / "conversations")
    conversation = repo.create_conversation(title="Attachments boundary", workspace_root=str(workspace))
    artifacts = ArtifactStore(storage_dir=tmp_path / "artifacts")
    attachments = AttachmentStore(tmp_path / "attachments")

    wav_bytes = _minimal_wav_bytes()
    generated_id = artifacts.save(
        base64.b64encode(wav_bytes).decode("ascii"),
        source="test",
        type="audio",
        media_type="audio/wav",
        conversation_id=conversation.id,
        workspace_root=workspace,
    )

    session = SimpleNamespace(
        _attachment_upload_lock=threading.RLock(),
        active_conversation_id=conversation.id,
        conversation_repo=repo,
        artifact_store=artifacts,
        session_lifecycle=SimpleNamespace(
            bind_execution_for_operation=lambda conv: conv,
            workspace_root_for_conversation=lambda conv: str(getattr(conv, "workspace_root", "") or ""),
        ),
    )

    class _Manager:
        def get_session(self, sid: str):
            return session if sid == "session-att" else None

        def reserve_attachment_upload(self, cid: str):
            return f"tok:{cid}"

        def release_attachment_upload(self, _tok: str):
            return None

    monkeypatch.setattr(routes_chat._state, "ws_manager", _Manager(), raising=False)
    monkeypatch.setattr(routes_chat, "_get_attachment_store", lambda: attachments)

    app = FastAPI()
    app.include_router(routes_chat.router)

    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app),
        base_url="http://testserver",
    ) as client:
        base_params = {
            "session_id": "session-att",
            "conversation_id": conversation.id,
            "workspace_root": str(workspace),
        }
        uploaded = await client.post(
            "/api/uploads",
            params=base_params,
            files={"file": ("clip.wav", wav_bytes, "audio/wav")},
        )
        assert uploaded.status_code == 200, uploaded.text
        artifact_id = uploaded.json()["artifact_id"]
        att_query = {
            "session_id": "session-att",
            "conversation_id": conversation.id,
            "artifact_id": artifact_id,
        }

        def attachment_hashes() -> dict[str, str]:
            return {
                str(p): hashlib.sha256(p.read_bytes()).hexdigest()
                for p in sorted((tmp_path / "attachments").rglob("*.json"))
            }

        before_hashes = attachment_hashes()

        for bad_id in ("owned-no-conversation", "../owned", "conv_bad:id"):
            up = await client.post(
                "/api/uploads",
                params={**base_params, "conversation_id": bad_id},
                files={"file": ("bad.txt", b"ignored", "text/plain")},
            )
            assert up.status_code == 400, (bad_id, up.text)
            prev = await client.get("/api/attachments/preview", params={**att_query, "conversation_id": bad_id})
            assert prev.status_code == 400, (bad_id, prev.text)
            raw = await client.get("/api/attachments/raw", params={**att_query, "conversation_id": bad_id})
            assert raw.status_code == 400, (bad_id, raw.text)
            gen = await client.get(
                "/api/artifacts/raw",
                params={"session_id": "session-att", "conversation_id": bad_id, "artifact_id": generated_id},
            )
            assert gen.status_code == 400, (bad_id, gen.text)

        blank_prev = await client.get("/api/attachments/preview", params={**att_query, "conversation_id": "   "})
        assert blank_prev.status_code == 400

        # Valid syntax but missing conversation must still return 404.
        missing_id = "conv_owned_missing"
        assert (
            await client.post(
                "/api/uploads",
                params={**base_params, "conversation_id": missing_id},
                files={"file": ("missing.txt", b"ignored", "text/plain")},
            )
        ).status_code == 404
        assert (
            await client.get("/api/attachments/preview", params={**att_query, "conversation_id": missing_id})
        ).status_code == 404
        assert (
            await client.get("/api/attachments/raw", params={**att_query, "conversation_id": missing_id})
        ).status_code == 404
        assert (
            await client.get(
                "/api/artifacts/raw",
                params={"session_id": "session-att", "conversation_id": missing_id, "artifact_id": generated_id},
            )
        ).status_code == 404

        assert attachment_hashes() == before_hashes

        # Full, satisfiable 206, unsatisfiable 416, and ignored multi/reversed range contracts.
        full_resp = await client.get("/api/attachments/raw", params=att_query)
        assert full_resp.status_code == 200 and full_resp.content == wav_bytes

        total = len(wav_bytes)
        for header, start, end in (
            ("bytes=10-29", 10, 29),
            (f"bytes={total - 10}-", total - 10, total - 1),
            (f"bytes={total - 10}-9999", total - 10, total - 1),
            ("bytes=-12", total - 12, total - 1),
        ):
            r = await client.get("/api/attachments/raw", params=att_query, headers={"range": header})
            assert r.status_code == 206, (header, r.status_code)
            assert r.headers["content-range"] == f"bytes {start}-{end}/{total}"
            assert r.content == wav_bytes[start:end + 1]

        for unsat in (f"bytes={total}-", f"bytes={total}-{total + 5}", "bytes=-0"):
            r = await client.get("/api/attachments/raw", params=att_query, headers={"range": unsat})
            assert r.status_code == 416, (unsat, r.status_code)
            assert r.headers["content-range"] == f"bytes */{total}"
            assert r.headers["content-length"] == "0"
            assert r.content == b""

        gen_unsat = await client.get(
            "/api/artifacts/raw",
            params={"session_id": "session-att", "conversation_id": conversation.id, "artifact_id": generated_id},
            headers={"range": f"bytes={total}-"},
        )
        assert gen_unsat.status_code == 416
        assert gen_unsat.headers["content-range"] == f"bytes */{total}"
        assert gen_unsat.content == b""

        for ignored in ("bytes=0-1,2-3", "bytes=20-5", "items=0-5"):
            r = await client.get("/api/attachments/raw", params=att_query, headers={"range": ignored})
            assert r.status_code == 200 and r.content == wav_bytes

        # Real corrupt attachment JSON must still produce 500 and keep the file intact.
        stored_file = next((tmp_path / "attachments").rglob(f"*{artifact_id}*.json"))
        stored_file.write_text("{corrupt-json", encoding="utf-8")
        corrupt = await client.get("/api/attachments/preview", params=att_query)
        assert corrupt.status_code == 500
        assert json.loads(json.dumps(corrupt.json()))["detail"]
        assert stored_file.exists()

    empty_416 = routes_chat._native_body_response(
        Request({"type": "http", "headers": [(b"range", b"bytes=0-0")]}),
        body=b"",
        media_type="application/octet-stream",
        file_name="empty.bin",
    )
    assert empty_416.status_code == 416
    assert empty_416.headers["content-range"] == "bytes */0"
    assert empty_416.body == b""
