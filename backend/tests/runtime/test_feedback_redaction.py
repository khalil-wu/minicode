"""Synthetic feedback only. Exercise the HTTP and application-server ZIP writers."""

from __future__ import annotations

import json
from types import SimpleNamespace
from unittest.mock import AsyncMock
import zipfile

from fastapi import FastAPI
import httpx
import pytest

from backend.api import routes_health
from backend.app_server.extended_handlers import AppServerExtendedHandlersMixin
from backend.services import doctor_service, feedback_archive as feedback


def _read_report(path):
    with zipfile.ZipFile(path) as archive:
        assert archive.testzip() is None
        entries = {name: archive.read(name).decode("utf-8") for name in archive.namelist()}
    assert "only-fixture" not in json.dumps(entries)
    return json.loads(entries.pop("report.json")), json.loads(entries.pop("manifest.json")), entries


@pytest.mark.parametrize("prefix", ["", "ordinary-line\n" * 100], ids=["short", "batched"])
@pytest.mark.parametrize("message", [
    "Authorization: Basic header-only-fixture requestId=req-4",
    "Cookie: sid=cookie-only-fixture; value=more-only-fixture\nrequestId=req-4",
    "requestId=req-4 AWS_BEARER_TOKEN_BEDROCK=bedrock-only-fixture",
    "requestId=req-4\n-----BEGIN PRIVATE KEY-----\nblock-only-fixture\n-----END PRIVATE KEY-----",
    "https://user-only-fixture:pass-only-fixture@local.invalid/?access%5Ftoken=url-only-fixture&requestId=req-4",
    "https://local.invalid/model?sig=sig-only-fixture&key=key-only-fixture&requestId=req-4",
    'requestId=req-4 {"image_api_key":"image-only-fixture","secretAccessKey":"secret-only-fixture"}',
    "requestId=req-4 credentials_path='file name-only-fixture' SessionToken=short-only-fixture",
])
def test_feedback_ring_masks_before_buffering(prefix, message):
    ring = feedback.FeedbackRingLogBuffer(max_bytes=1024)
    ring.append(prefix + message)
    result = ring.snapshot_bytes().decode("utf-8")
    assert "only-fixture" not in result
    assert "req-4" in result


@pytest.mark.parametrize("transport", ["http", "rpc"])
@pytest.mark.parametrize("logs", [False, True])
@pytest.mark.asyncio
async def test_feedback_export_keeps_only_requested_context_and_no_login_material(tmp_path, monkeypatch, transport, logs):
    doctor = AsyncMock(return_value=None)
    monkeypatch.setattr(doctor_service, "generate_doctor_feedback_report", doctor)
    monkeypatch.setattr(routes_health, "get_active_workspace_root", lambda *_: tmp_path)
    monkeypatch.setattr(feedback, "guardian_review_failures", lambda *_: {})
    monkeypatch.setattr(feedback, "snapshot_ring_logs", lambda: b"Cookie: sid=ring-only-fixture\nstatus=503\n")
    monkeypatch.setattr(feedback, "collect_connectivity_diagnostics", lambda: b"connected=false\n")

    target = tmp_path / "diagnostics.zip"
    params = {
        "savePath": str(target),
        "classification": "bug",
        "reason": "setup failed requestId=demo\nAuthorization: Basic reason-only-fixture",
        "includeLogs": logs,
        "tags": {
            "model": "fixture-model", "credential_id": "reference-only-fixture",
            "accessKeyId": "access-only-fixture", "X-Goog-Api-Key": "api-only-fixture",
            "prompt_hash": "ignored", "prompt_version": "ignored",
        },
    }
    if logs:
        extra = tmp_path / "api_key=name-only-fixture.log"
        extra.write_text("secretAccessKey=log-only-fixture code=401", encoding="utf-8")
        params["extraLogFiles"] = [str(extra)]
    if transport == "http":
        app = FastAPI()
        app.include_router(routes_health.router)
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
            response = await client.post("/api/feedback/save", json=params)
            assert response.status_code == 200
            result = response.json()
            assert (await client.post("/api/feedback/save", json=params)).status_code == 409
    else:
        rpc = AppServerExtendedHandlersMixin()
        result = await rpc.handle_feedback_save(params, SimpleNamespace())
    assert result["savedPath"] == str(target)
    report, manifest, entries = _read_report(target)
    assert report["promptHash"] == result["promptHash"]
    assert report["tags"] == {"model": "fixture-model"}
    assert "requestId=demo" in report["reason"]
    if logs:
        assert "status=503" in "".join(entries.values())
        assert "code=401" in "".join(entries.values())
        assert len(entries) == len(manifest) == 3
        doctor.assert_awaited_once()
    else:
        assert manifest == []
        assert entries == {}
        doctor.assert_not_awaited()


def test_guardian_feedback_is_redacted_before_storage_and_request_repr_hides_summary(tmp_path, monkeypatch):
    monkeypatch.setattr(feedback, "_GUARDIAN_FAILURES", feedback._GuardianFailureMemoryBuffer())
    record = feedback.record_guardian_review_failure(
        "thread-7", {"secretAccessKey": "review-only-fixture", "message": "Cookie: sid=body-only-fixture"},
        state_dir=tmp_path,
    )
    assert b"only-fixture" not in record.raw_json_bytes
    assert b"only-fixture" not in feedback._guardian_failures_store_path(tmp_path).read_bytes()
    request = routes_health.FeedbackSaveHttpRequest(
        savePath=str(tmp_path / "feedback.zip"), reason="reason-only-fixture", tags={"auth": "tag-only-fixture"},
    )
    assert "only-fixture" not in repr(request)
    assert request.model_dump()["reason"] == "reason-only-fixture"


def test_feedback_retries_without_overwriting_or_leaving_partial_archives(tmp_path, monkeypatch):
    target = tmp_path / "diagnostics.zip"
    target.write_bytes(b"original")
    with pytest.raises(FileExistsError):
        feedback.save_feedback_archive(target, {})
    assert target.read_bytes() == b"original"
    target.unlink()
    with pytest.raises(ValueError, match="size limit"):
        feedback.save_feedback_archive(target, {"reason": "details"}, max_bytes=1)
    assert not list(tmp_path.iterdir())
    with monkeypatch.context() as failure:
        def fail_flush(_fd):
            raise OSError("injected failure")

        failure.setattr(feedback.os, "fsync", fail_flush)
        with pytest.raises(OSError, match="injected failure"):
            feedback.save_feedback_archive(target, {})
    assert not list(tmp_path.iterdir())
    feedback.save_feedback_archive(target, {"classification": "bug"})
    assert _read_report(target)[0]["classification"] == "bug"


def test_feedback_json_attachments_stay_parseable_and_keep_ordinary_error_fields(tmp_path):
    target = tmp_path / "feedback.zip"
    document = {
        "details": {"message": "Cookie: sid=json-only-fixture", "requestId": "demo"},
        "authentication": {"X-API-Key": "nested-only-fixture"},
        "status": 409,
    }
    encoded = json.dumps(document).encode("utf-8")
    attachments = [
        feedback.FeedbackAttachment("context.json", encoded, "application/json"),
        feedback.FeedbackAttachment("failures.jsonl", encoded + b"\n" + encoded, "application/x-ndjson"),
    ]
    feedback.save_feedback_archive(target, {}, attachments)
    _, _, entries = _read_report(target)
    saved = json.loads(entries["attachments/0000/context.json"])
    assert saved["details"]["requestId"] == "demo"
    assert saved["status"] == 409
    assert [json.loads(line) for line in entries["attachments/0001/failures.jsonl"].splitlines()] == [saved, saved]
