from __future__ import annotations

import asyncio
import json
from concurrent.futures import ThreadPoolExecutor
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from backend.conversations.repository import ConversationRepository
from backend.conversations.thread_sections import BUILTIN_PINNED_SECTION_ID
from backend.ws.handler import WebSocketSession
from backend.ws.session_lifecycle import SessionLifecycle
from backend.ws.handlers.conversation import handle_conversation_unarchive
from backend.ws.handlers.sidebar import handle_pin, handle_pin_reorder, handle_sort_mode
from backend.ws.payload_contracts import validate_session_projection_payload


def seed(repository, workspace, names=("alpha", "hidden", "bravo", "charlie")):
    identifiers = []
    for name in names:
        record = repository.create_conversation(conversation_id=f"conv-pin-{name}", title=name, workspace_root=str(workspace),
            execution_cwd=str(workspace), transcript=[{"id": f"user-{name}", "role": "user", "content": f"Original {name}"}],
            context_snapshot={"original": name})
        identifiers.append(record.id)
        repository.set_conversation_pinned(record.id, True)
    return identifiers


def order(repository):
    return repository.get_pinned_order(repository.list_conversations())["pinned_conversation_ids"]


def test_source_reorder_preserves_hidden_slots_cold_metadata_and_all_original_record_bytes(tmp_path):
    repository = ConversationRepository(tmp_path / "conversations")
    alpha, hidden, bravo, charlie = seed(repository, tmp_path)
    repository.set_archived(hidden, True)
    repository.set_conversation_read_state(alpha, True, expected_revision=repository.get_conversation_summary(alpha).read_state["revision"])
    before = {identifier: repository.get_conversation(identifier).to_dict() for identifier in (alpha, hidden, bravo, charlie)}
    files = {path.name: path.read_bytes() for path in repository.storage_root.glob("*.g*")}
    revision = repository.list_conversations_with_revision()[1]
    assert repository.reorder_pinned_conversations(charlie, alpha, [alpha, bravo, charlie]) == [charlie, hidden, alpha, bravo]
    assert repository.list_conversations_with_revision()[1] > revision
    assert {identifier: repository.get_conversation(identifier).to_dict() for identifier in before} == before
    assert {path.name: path.read_bytes() for path in repository.storage_root.glob("*.g*")} == files
    cold = ConversationRepository(repository.storage_root)
    assert order(cold) == [charlie, hidden, alpha, bravo]
    assert cold.get_conversation(alpha).has_unread_turn
    assert cold.get_pinned_order(cold.list_conversations())["pinned_sort_mode"] == "manual"
    cold.set_archived(hidden, False)
    assert order(cold) == [charlie, hidden, alpha, bravo]


def test_source_repin_appends_and_project_move_clears_membership_without_retiming_other_pins(tmp_path):
    repository = ConversationRepository(tmp_path / "conversations")
    alpha, bravo, charlie = seed(repository, tmp_path, ("alpha", "bravo", "charlie"))
    repository.reorder_pinned_conversations(charlie, alpha, [alpha, bravo, charlie])
    charlie_time = repository.get_conversation(charlie).pinned_at
    repository.set_conversation_pinned(alpha, False)
    repository.set_conversation_pinned(alpha, True)
    assert order(repository) == [charlie, bravo, alpha]
    repository.set_conversation_project(charlie, "")
    assert order(repository) == [bravo, alpha]
    assert not repository.get_conversation(charlie).pinned
    assert repository.get_conversation(bravo).pinned_at
    assert charlie_time
    assert ConversationRepository(repository.storage_root).get_conversation(alpha).workspace_root == str(tmp_path)


def test_source_visible_order_becomes_manual_and_preserves_a_new_pin_not_in_the_drag_snapshot(tmp_path):
    repository = ConversationRepository(tmp_path / "conversations")
    alpha, bravo, charlie = seed(repository, tmp_path, ("alpha", "bravo", "charlie"))
    extra = seed(repository, tmp_path, ("extra",))[0]
    assert repository.reorder_pinned_conversations(alpha, None, [charlie, bravo, alpha]) == [charlie, bravo, alpha, extra]
    assert set(order(repository)) == {alpha, bravo, charlie, extra}


@pytest.mark.parametrize("moved,before,visible", [
    ("conv-pin-missing", None, ["conv-pin-alpha"]),
    ("conv-pin-alpha", "conv-pin-missing", ["conv-pin-alpha"]),
    ("conv-pin-alpha", None, ["conv-pin-alpha", "conv-pin-alpha"]),
])
def test_changed_or_invalid_pinned_membership_reports_failure_and_keeps_saved_order(tmp_path, moved, before, visible):
    repository = ConversationRepository(tmp_path / "conversations")
    seed(repository, tmp_path, ("alpha", "bravo"))
    original, revision = order(repository), repository.list_conversations_with_revision()[1]
    with pytest.raises(ValueError, match="pinned threads changed"):
        repository.reorder_pinned_conversations(moved, before, visible)
    assert order(repository) == original
    assert repository.list_conversations_with_revision()[1] == revision


def test_reorder_and_read_metadata_writer_share_existing_store_without_losing_unread(tmp_path):
    repository = ConversationRepository(tmp_path / "conversations")
    alpha, bravo = seed(repository, tmp_path, ("alpha", "bravo"))
    writer = ConversationRepository(repository.storage_root)
    with ThreadPoolExecutor(max_workers=2) as pool:
        operations = [pool.submit(repository.reorder_pinned_conversations, bravo, alpha, [alpha, bravo]),
                      pool.submit(writer.set_conversation_read_state, alpha, True, expected_revision=writer.get_conversation_summary(alpha).read_state["revision"])]
        for operation in operations:
            operation.result(timeout=5)
    assert order(repository) == [bravo, alpha]
    assert repository.get_conversation(alpha).has_unread_turn


class Session:
    def __init__(self, repository, name):
        self.conversation_repo = repository
        self.session_id = name
        self.active_conversation_id = "unchanged-reader"
        self.is_connected = True
        self.ws_manager = None
        self.events, self.results = [], []

    async def send_conversation_list(self):
        self.events.append(self.conversation_repo.get_pinned_order(self.conversation_repo.list_conversations()))
        return True

    async def emit_command_result(self, command, message, **fields):
        self.results.append({"command": command, **fields})

    async def send_event(self, event):
        self.events.append(event.to_ws_message())


@pytest.mark.asyncio
async def test_pinned_sort_broadcasts_only_a_mode_change_and_recovers_the_saved_manual_slots(tmp_path):
    repository = ConversationRepository(tmp_path / "conversations")
    alpha, hidden, bravo = seed(repository, tmp_path, ("alpha", "hidden", "bravo"))
    repository.set_archived(hidden, True)
    manual = repository.reorder_pinned_conversations(bravo, alpha, [alpha, bravo])
    repository.set_sidebar_sort_mode("manual", {})
    sidebar = repository._sidebar_order_path.read_bytes()
    owner, peer = Session(repository, "owner"), Session(ConversationRepository(repository.storage_root), "peer")
    owner.ws_manager = peer.ws_manager = SimpleNamespace(iter_sessions=lambda: [owner, peer])
    revision = repository.list_conversations_with_revision()[1]
    command = {"scope": "pinned", "mode": "updated_at"}
    await handle_sort_mode(owner, command)
    assert owner.results[0]["level"] == "success"
    assert owner.events == peer.events == [{"pinned_conversation_ids": manual, "pinned_sort_mode": "updated_at"}]
    changed = repository.list_conversations_with_revision()[1]
    assert changed > revision
    await handle_sort_mode(owner, command)
    assert repository.list_conversations_with_revision()[1] == changed
    cold = ConversationRepository(repository.storage_root)
    assert cold.get_pinned_order(cold.list_conversations()) == owner.events[0]
    await handle_sort_mode(peer, {"scope": "pinned", "mode": "manual"})
    assert owner.events[-1] == peer.events[-1] == {"pinned_conversation_ids": [bravo, hidden, alpha], "pinned_sort_mode": "manual"}
    assert repository._sidebar_order_path.read_bytes() == sidebar
    assert owner.active_conversation_id == peer.active_conversation_id == "unchanged-reader"


@pytest.mark.asyncio
@pytest.mark.parametrize("payload", [
    {"scope": "pinned", "mode": "priority"},
    {"scope": "pinned", "mode": "updated_at", "project_thread_seeds": {}},
    {"scope": "unknown", "mode": "manual", "project_thread_seeds": {}},
])
async def test_ambiguous_or_invalid_sort_does_not_write_or_broadcast(tmp_path, payload):
    repository = ConversationRepository(tmp_path / "conversations")
    seed(repository, tmp_path, ("alpha",))
    original = repository._pinned_order_path.read_bytes()
    owner, peer = Session(repository, "owner"), Session(repository, "peer")
    owner.ws_manager = peer.ws_manager = SimpleNamespace(iter_sessions=lambda: [owner, peer])
    revision = repository.list_conversations_with_revision()[1]
    await handle_sort_mode(owner, payload)
    assert owner.events[0]["level"] == "error" and peer.events == []
    assert repository._pinned_order_path.read_bytes() == original
    assert not repository._sidebar_order_path.exists()
    assert repository.list_conversations_with_revision()[1] == revision


def test_legacy_pinned_priority_reads_as_updated_and_reordering_restores_manual(tmp_path):
    repository = ConversationRepository(tmp_path / "conversations")
    alpha, bravo = seed(repository, tmp_path, ("alpha", "bravo"))
    repository._pinned_order_path.write_text(json.dumps({"thread_ids": [alpha, bravo], "sort_mode": "priority"}))
    assert repository.get_pinned_order(repository.list_conversations())["pinned_sort_mode"] == "updated_at"
    repository.reorder_pinned_conversations(bravo, alpha, [alpha, bravo])
    assert repository.get_pinned_order(repository.list_conversations()) == {
        "pinned_conversation_ids": [bravo, alpha], "pinned_sort_mode": "manual"}


@pytest.mark.parametrize("target", ["pinned", BUILTIN_PINNED_SECTION_ID])
def test_create_in_pinned_commits_once_preserves_manual_order_and_cannot_repin_on_retry(tmp_path, target):
    repository = ConversationRepository(tmp_path / "conversations")
    alpha, bravo = seed(repository, tmp_path, ("alpha", "bravo"))
    repository.reorder_pinned_conversations(bravo, alpha, [alpha, bravo])
    repository.set_pinned_sort_mode("updated_at")
    args = {"sidebar_section_id": target, "creation_command_id": "window:submit-1"}
    created = repository.create_conversation(**args)
    assert created.pinned and created.pinned_at and not created.workspace_root
    assert repository.thread_sections.list() == []
    cold = ConversationRepository(repository.storage_root)
    assert cold.create_conversation(**args).id == created.id
    assert cold.get_pinned_order(cold.list_conversations()) == {
        "pinned_conversation_ids": [bravo, alpha, created.id], "pinned_sort_mode": "updated_at"}
    cold.set_conversation_pinned(created.id, False)
    assert not cold.create_conversation(**args).pinned
    assert order(cold) == [bravo, alpha]
    assert not cold.create_conversation(sidebar_section_id=target, ephemeral=True).pinned
    assert order(cold) == [bravo, alpha]


def test_failed_pinned_creation_leaves_no_membership_and_can_be_retried(tmp_path, monkeypatch):
    repository = ConversationRepository(tmp_path / "conversations")
    alpha, = seed(repository, tmp_path, ("alpha",))
    original = repository._pinned_order_path.read_bytes()
    args = {"sidebar_section_id": "pinned", "creation_command_id": "window:submit-2"}
    with monkeypatch.context() as patch:
        patch.setattr(repository, "_commit_record", Mock(side_effect=OSError("disk full")))
        with pytest.raises(OSError, match="disk full"):
            repository.create_conversation(**args)
    assert repository._pinned_order_path.read_bytes() == original
    assert order(repository) == [alpha]
    created = repository.create_conversation(**args)
    assert order(repository) == [alpha, created.id]


@pytest.mark.asyncio
async def test_real_reorder_handler_broadcasts_canonical_order_to_peer_without_switching_reader(tmp_path):
    repository = ConversationRepository(tmp_path / "conversations")
    alpha, bravo = seed(repository, tmp_path, ("alpha", "bravo"))
    owner, peer = Session(repository, "owner"), Session(ConversationRepository(repository.storage_root), "peer")
    manager = SimpleNamespace(iter_sessions=lambda: [owner, peer])
    owner.ws_manager = peer.ws_manager = manager
    await handle_pin_reorder(owner, {"moved_conversation_id": bravo, "before_conversation_id": alpha, "visible_conversation_ids": [alpha, bravo]})
    assert owner.results[0]["level"] == "success"
    assert owner.events == peer.events == [{"pinned_conversation_ids": [bravo, alpha], "pinned_sort_mode": "manual"}]
    assert owner.active_conversation_id == peer.active_conversation_id == "unchanged-reader"


def test_real_inventory_producer_projects_pinned_order_and_revision_after_cold_read(tmp_path):
    repository = ConversationRepository(tmp_path / "conversations")
    alpha, bravo = seed(repository, tmp_path, ("alpha", "bravo"))
    repository.reorder_pinned_conversations(bravo, alpha, [alpha, bravo])
    session = object.__new__(WebSocketSession)
    session._directory_known_ids = set()
    session._directory_inventory_revision = 0
    session.conversation_runtime = SimpleNamespace(active_conversation_id=None, active_conversation=None)
    session.session_lifecycle = SessionLifecycle(session)
    session.ws_manager = None
    session.runtime_snapshot = lambda **_: {"session_id": "real-inventory"}
    session.send_payload = AsyncMock(return_value=True)
    session.conversation_repo = ConversationRepository(repository.storage_root)
    assert asyncio.run(session.send_conversation_list()) is True
    payload = session.send_payload.await_args.args[0]
    validate_session_projection_payload(payload)
    assert payload["pinned_conversation_ids"] == [bravo, alpha]
    assert payload["pinned_sort_mode"] == "manual"
    assert payload["inventory_revision"] == repository.list_conversations_with_revision()[1]


@pytest.mark.asyncio
async def test_pin_and_unarchive_handlers_restore_neighbor_order_custom_section_and_pin_membership(tmp_path):
    repository = ConversationRepository(tmp_path / "conversations")
    alpha, bravo, charlie = seed(repository, tmp_path, ("alpha", "bravo", "charlie"))
    owner = Session(repository, "owner")

    await handle_pin(owner, {"conversation_id": bravo, "pinned": False})
    assert order(repository) == [alpha, charlie]
    await handle_pin(owner, {"conversation_id": bravo, "pinned": True, "before_conversation_id": charlie})
    assert order(repository) == [alpha, bravo, charlie]

    custom_section = repository.thread_sections.create("Custom Work")
    tail = repository.create_conversation(conversation_id="conv-pin-tail", title="tail", workspace_root=str(tmp_path),
        execution_cwd=str(tmp_path), sidebar_section_id=custom_section["id"])
    repository.set_conversation_pinned(tail.id, False)
    repository.thread_sections.move_thread(alpha, custom_section["id"], before_item_key=f"thread:{tail.id}")
    assert not repository.get_conversation(alpha).pinned

    await handle_pin(owner, {"conversation_id": alpha, "pinned": True})
    assert owner.results[-1]["data"]["previous_section_id"] == custom_section["id"]
    prev_keys = owner.results[-1]["data"]["previous_section_item_keys"]
    assert f"thread:{alpha}" in prev_keys

    await handle_pin(owner, {
        "conversation_id": alpha,
        "pinned": False,
        "restore_section_id": custom_section["id"],
        "previous_section_item_keys": prev_keys,
    })
    assert not repository.get_conversation(alpha).pinned
    sections = repository.thread_sections.list()
    assert sections[0]["item_keys"] == [f"thread:{alpha}", f"thread:{tail.id}"]

    repository.set_archived(bravo, True)
    await handle_conversation_unarchive(owner, {"conversation_id": bravo, "restore_pin": True, "before_conversation_id": charlie})
    assert not repository.get_conversation(bravo).archived
    assert repository.get_conversation(bravo).pinned
    assert order(repository) == [bravo, charlie]

    unpinned_archived = repository.create_conversation(conversation_id="conv-unpinned-archived", title="plain", workspace_root=str(tmp_path))
    repository.set_archived(unpinned_archived.id, True)
    await handle_conversation_unarchive(owner, {"conversation_id": unpinned_archived.id, "restore_pin": True})
    assert not repository.get_conversation(unpinned_archived.id).archived
    assert not repository.get_conversation(unpinned_archived.id).pinned

