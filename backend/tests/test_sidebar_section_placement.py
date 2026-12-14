from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import UUID

import httpx
import pytest
from fastapi import FastAPI

from backend.api import routes_thread_metadata as routes
from backend.atomic_io import canonical_file_path_key
from backend.conversations.repository import ConversationRepository
from backend.conversations.thread_sections import BUILTIN_PINNED_SECTION_ID
from backend.workspace.recent_projects import RecentProjectStore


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


@pytest.mark.asyncio
async def test_undo_deleted_first_section_restores_logical_id_and_ordered_members_once(tmp_path, monkeypatch):
    monkeypatch.setattr("backend.workspace.recent_projects.DEFAULT_STORE_PATH", tmp_path / "recent.json")
    repo = ConversationRepository(tmp_path / "owner")
    store = repo.thread_sections
    project = tmp_path / "project"
    project.mkdir()
    RecentProjectStore().add(str(project), "Project")
    a, b = repo.create_conversation(), repo.create_conversation()
    repo.set_archived(b.id, True)
    keys = ["thread:" + a.id, "project:" + canonical_file_path_key(str(project)), "thread:" + b.id]
    appearance = {"icon": "folder", "color": "blue"}
    original = store.create("First", appearance=appearance, item_keys=keys)
    following = store.create("Next")
    store.delete(original["id"])
    session = SimpleNamespace(conversation_repo=repo, is_connected=True, send_conversation_list=AsyncMock(), send_payload=AsyncMock())
    monkeypatch.setattr(routes._state, "ws_manager", SimpleNamespace(
        get_session={"owner": session}.get, iter_sessions=lambda: [session]))
    app = FastAPI()
    app.include_router(routes.router)
    params = {"session_id": "owner", "before_section_id": following["id"], "logical_section_id": original["id"]}
    body = {"name": "First", "appearance": appearance, "item_keys": keys}
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://metadata") as client:
        path = "/api/thread-metadata/sections"
        response = await client.post(path, params=params, json=body)
        assert response.status_code == 200, response.text
        restored = response.json()["section"]
        assert restored["id"] == original["id"]
        assert restored["item_keys"] == keys
        assert restored["appearance"] == appearance
        cold = ConversationRepository(repo.storage_root)
        assert cold.directory.inventory()["sidebar_sections"] == [restored, following]
        assert cold.get_conversation_summary(b.id).archived
        before = store.path.read_bytes()
        for identifier, expected in [(original["id"], 409), (BUILTIN_PINNED_SECTION_ID, 409), ("invalid", 422)]:
            result = await client.post(path, params={**params, "logical_section_id": identifier}, json=body)
            assert result.status_code == expected, result.text
            assert store.path.read_bytes() == before
    session.send_conversation_list.assert_awaited_once()
    session.send_payload.assert_awaited_once()


@pytest.mark.parametrize("change", ["move", "pin-thread", "pin-project", "delete-thread"])
def test_restore_does_not_take_back_members_changed_in_another_window(tmp_path, monkeypatch, change):
    monkeypatch.setattr("backend.workspace.recent_projects.DEFAULT_STORE_PATH", tmp_path / "recent.json")
    repo = ConversationRepository(tmp_path / "owner")
    store = repo.thread_sections
    project = tmp_path / "project"
    project.mkdir()
    registry = RecentProjectStore()
    registry.add(str(project), "Project")
    thread = repo.create_conversation()
    keys = ["thread:" + thread.id, "project:" + canonical_file_path_key(str(project))]
    original = store.create("First", item_keys=keys)
    other = store.create("Other")
    store.delete(original["id"])
    peer = ConversationRepository(repo.storage_root)
    if change == "move":
        peer.thread_sections.move_thread(thread.id, other["id"])
    elif change == "pin-thread":
        peer.thread_sections.move_thread(thread.id, "pinned")
    elif change == "pin-project":
        registry.update(str(project), {"pinned": True})
    else:
        peer.delete_conversation(thread.id)
    before = store.path.read_bytes()
    with pytest.raises(ValueError, match="changed before undo|Conversation not found"):
        store.create("First", logical_section_id=UUID(original["id"]), item_keys=keys, before_section_id=other["id"])
    assert store.path.read_bytes() == before
    cold = ConversationRepository(repo.storage_root)
    assert cold.thread_sections.list()[0]["item_keys"] == ([keys[0]] if change == "move" else [])
    record = cold.get_conversation_summary(thread.id)
    assert (record is None) if change == "delete-thread" else record.pinned == (change == "pin-thread")
    assert bool(RecentProjectStore().list()[0].pinned) == (change == "pin-project")
