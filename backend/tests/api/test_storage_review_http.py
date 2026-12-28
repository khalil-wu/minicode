"""Exercise the storage review and measurement API against a temporary conversation store."""
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace

from fastapi import FastAPI
from fastapi.testclient import TestClient

from backend.agent.swarm_store import FileSwarmStore
from backend.api import routes_storage
from backend.conversations.repository import ConversationRepository


def _chat(repo: ConversationRepository, title: str, *, archived: bool, updated_at: datetime):
    conversation = repo.create_conversation(title=title, thread_source="user")

    def update(record):
        record.updated_at = updated_at.isoformat()
        record.archived = archived

    repo._mutate_meta(conversation.id, update, touch_updated_at=False)
    return conversation


def test_storage_review_http_contract_uses_only_temp_repo_and_scoped_measurement(monkeypatch, tmp_path):
    """Exercise the actual FastAPI routes without opening the configured user data root."""
    repo = ConversationRepository(tmp_path / "conversations")
    store = FileSwarmStore(tmp_path / "swarm")
    now = datetime(2026, 12, 14, 12, 0, tzinfo=UTC)
    archived_old = _chat(repo, "Archived old fixture", archived=True, updated_at=now - timedelta(days=200))
    unarchived_old = _chat(repo, "Unarchived old fixture", archived=False, updated_at=now - timedelta(days=200))
    archived_recent = _chat(repo, "Recent fixture", archived=True, updated_at=now - timedelta(days=45))

    session = SimpleNamespace(conversation_repo=repo)
    monkeypatch.setattr(routes_storage._state, "ws_manager", SimpleNamespace(
        get_session=lambda session_id: session if session_id == "audit-temp-session" else None,
    ))
    real_review = routes_storage.review_storage
    real_measure = routes_storage.measure_cleanup_bytes
    monkeypatch.setattr(routes_storage, "review_storage", lambda target_repo, **kwargs: real_review(
        target_repo, store=store, now=now, **kwargs,
    ))
    monkeypatch.setattr(routes_storage, "measure_cleanup_bytes", lambda target_repo, conversation_ids, **kwargs: real_measure(
        target_repo, conversation_ids, store=store, **kwargs,
    ))

    before = {item.id: repo.get_conversation(item.id) for item in (archived_old, unarchived_old, archived_recent)}
    app = FastAPI()
    app.include_router(routes_storage.router)
    with TestClient(app) as client:
        archived = client.get("/api/settings/storage/review", params={
            "session_id": "audit-temp-session", "days": 90, "archived_only": "true",
        })
        assert archived.status_code == 200
        assert archived.headers["cache-control"] == "no-store"
        payload = archived.json()
        assert payload["days"] == 90 and payload["archived_only"] is True
        assert [item["id"] for item in payload["chats"]] == [archived_old.id]
        assert {item["id"] for item in payload["inventory"]} == {
            archived_old.id, unarchived_old.id, archived_recent.id,
        }
        assert payload["chats"][0]["snapshot"]["revision"] >= 0
        assert payload["chats"][0]["snapshot"]["runs"] == []
        assert payload["chats"][0]["snapshot"]["subagents"] == []

        all_old = client.get("/api/settings/storage/review", params={
            "session_id": "audit-temp-session", "days": 90, "archived_only": "false",
        })
        assert all_old.status_code == 200
        assert {item["id"] for item in all_old.json()["chats"]} == {
            archived_old.id, unarchived_old.id,
        }

        measured = client.post("/api/settings/storage/measure", json={
            "session_id": "audit-temp-session",
            "conversation_ids": [archived_old.id, archived_old.id],
        })
        assert measured.status_code == 200
        assert measured.headers["cache-control"] == "no-store"
        assert measured.json()["conversation_ids"] == [archived_old.id]
        assert isinstance(measured.json()["bytes"], int) and measured.json()["bytes"] >= 0

        assert client.get("/api/settings/storage/review", params={
            "session_id": "missing-session", "days": 90,
        }).status_code == 404
        assert client.get("/api/settings/storage/review", params={
            "session_id": "audit-temp-session", "days": 91,
        }).status_code == 422
        assert client.post("/api/settings/storage/measure", json={
            "session_id": "audit-temp-session", "conversation_ids": ["../outside"],
        }).status_code == 422

    # Route reads and byte measurement must not delete or rewrite any reviewed fixture.
    assert {cid: repo.get_conversation(cid) for cid in before} == before
