from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest
from fastapi import FastAPI

from backend.api import routes_thread_metadata as routes
from backend.conversations.repository import ConversationRepository


@pytest.mark.asyncio
@pytest.mark.parametrize(("anchor", "expected"), [
    ("First", ["New", "First", "Middle", "Last"]),
    ("Middle", ["First", "New", "Middle", "Last"]),
    ("Last", ["First", "Middle", "New", "Last"]),
    ("removed", ["First", "Middle", "Last", "New"]),
])
async def test_create_before_uses_latest_order_in_one_write(tmp_path, monkeypatch, anchor, expected):
    repo = ConversationRepository(tmp_path / "owner")
    store = repo.thread_sections
    ids = {name: store.create(name)["id"] for name in ("First", "Middle", "Last", "removed")}
    store.delete(ids["removed"])
    session = SimpleNamespace(conversation_repo=repo, is_connected=True, send_conversation_list=AsyncMock())
    monkeypatch.setattr(routes._state, "ws_manager", SimpleNamespace(
        get_session={"owner": session}.get, iter_sessions=lambda: [session]))
    app = FastAPI()
    app.include_router(routes.router)
    writes = []
    write = store._write

    def observe(sections):
        writes.append([section["name"] for section in sections])
        write(sections)

    monkeypatch.setattr(store, "_write", observe)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://metadata") as client:
        response = await client.post("/api/thread-metadata/sections",
            params={"session_id": "owner", "before_section_id": ids[anchor]}, json={"name": "New"})
    assert response.status_code == 200, response.text
    assert writes == [expected]
    session.send_conversation_list.assert_awaited_once()
    cold = ConversationRepository(repo.storage_root)
    sections = cold.directory.inventory()["sidebar_sections"]
    assert [section["name"] for section in sections] == expected
    assert sections[expected.index("New")] == response.json()["section"]


def test_create_refuses_two_anchors_without_writing(tmp_path):
    store = ConversationRepository(tmp_path / "owner").thread_sections
    first, last = store.create("First"), store.create("Last")
    with pytest.raises(ValueError):
        store.create("Conflict", before_section_id=first["id"], after_section_id=last["id"])
    assert store.list() == [first, last]
