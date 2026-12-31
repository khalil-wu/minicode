from __future__ import annotations

import asyncio
import json
from concurrent.futures import ThreadPoolExecutor
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from backend.conversations.repository import ConversationRepository
from backend.conversations.sidebar_order import project_key
from backend.workspace.recent_projects import RecentProjectStore
from backend.ws.handler import WebSocketSession
from backend.ws.session_lifecycle import SessionLifecycle
from backend.ws.handlers.sidebar import handle_project_reorder, handle_project_thread_reorder, handle_recent_reorder, handle_sort_mode


def seed(repository, workspace, names):
    return [repository.create_conversation(conversation_id=f"conv-sort-{name}", title=name,
        workspace_root=str(workspace), execution_cwd=str(workspace), transcript=[{"id": f"user-{name}", "role": "user", "content": f"Original {name}"}],
        context_snapshot={"original": name}).id for name in names]


def order(repository):
    return repository.get_sidebar_order(repository.list_conversations())["sidebar_order"]


def test_large_order_projection_resolves_each_project_once_and_keeps_saved_slots(tmp_path, monkeypatch):
    from backend.conversations import sidebar_order

    projects = [str(tmp_path / "a"), str(tmp_path / "b")]
    records = [SimpleNamespace(id=f"conv-{index:05}", updated_at=f"{index:05}", conversation_type="main",
        project_id=None, worktree_path="", workspace_root=projects[index % 2]) for index in range(10_000)]
    expected = {root: project_key(root) for root in projects}
    state = sidebar_order.empty_sidebar_order()
    state["recent_thread_ids"] = [records[5].id, records[2].id, "deleted"]
    state["project_thread_orders"] = {expected[projects[0]]: [records[8].id, records[0].id]}
    resolved = []
    resolve = sidebar_order.project_key

    def observe(root):
        resolved.append(root)
        return resolve(root)

    monkeypatch.setattr(sidebar_order, "project_key", observe)
    recent, grouped = sidebar_order.thread_orders(records, state)
    assert sorted(resolved) == sorted(projects)
    assert recent[:2] == [records[5].id, records[2].id]
    assert recent[2:] == [item.id for item in reversed(records) if item.id not in recent[:2]]
    assert grouped[expected[projects[0]]][:2] == [records[8].id, records[0].id]
    assert len(grouped[expected[projects[0]]]) == len(grouped[expected[projects[1]]]) == 5000
    # Every projection observes current membership and filesystem identities.
    resolved.clear()
    records[0].project_id = projects[1]
    _, regrouped = sidebar_order.thread_orders(records, state)
    assert sorted(resolved) == sorted(projects)
    assert records[0].id not in regrouped[expected[projects[0]]]
    assert records[0].id in regrouped[expected[projects[1]]]


def test_source_project_occurrence_reorder_keeps_hidden_slots_and_all_record_bytes(tmp_path):
    repository = ConversationRepository(tmp_path / "conversations")
    project = tmp_path / "Alpha"
    alpha, hidden, bravo, charlie = seed(repository, project, ["alpha", "hidden", "bravo", "charlie"])
    other = seed(repository, tmp_path / "Other", ["other"])[0]
    repository.set_conversation_pinned(other, True)
    repository.set_conversation_read_state(alpha, True, expected_revision=repository.get_conversation_summary(alpha).read_state["revision"])
    repository.set_sidebar_sort_mode("manual", {str(project): [alpha, hidden, bravo, charlie]})
    repository.set_archived(hidden, True)
    before = {item.id: item.to_dict() for item in [repository.get_conversation(identifier) for identifier in [alpha, hidden, bravo, charlie, other]]}
    generation_bytes = {path.name: path.read_bytes() for path in repository.storage_root.glob("*.g*")}
    pinned = repository.get_pinned_order(repository.list_conversations())
    recent = order(repository)["recent_thread_ids"]
    revision = repository.list_conversations_with_revision()[1]
    repository.reorder_sidebar_threads(str(project), charlie, alpha, [alpha, bravo, charlie])
    expected = [charlie, hidden, alpha, bravo]
    assert order(repository)["project_thread_orders"][project_key(str(project))] == expected
    assert order(repository)["recent_thread_ids"] == recent
    assert repository.get_pinned_order(repository.list_conversations()) == pinned
    assert repository.list_conversations_with_revision()[1] > revision
    assert {identifier: repository.get_conversation(identifier).to_dict() for identifier in before} == before
    assert {path.name: path.read_bytes() for path in repository.storage_root.glob("*.g*")} == generation_bytes
    cold = ConversationRepository(repository.storage_root)
    cold.set_archived(hidden, False)
    assert order(cold)["project_thread_orders"][project_key(str(project))] == expected
    assert cold.get_conversation(alpha).has_unread_turn


def test_source_common_sort_menu_restores_manual_order_and_does_not_change_project_or_pinned_order(tmp_path):
    repository = ConversationRepository(tmp_path / "conversations")
    project = tmp_path / "Project"
    alpha, bravo, charlie = seed(repository, project, ["alpha", "bravo", "charlie"])
    assert order(repository)["sort_mode"] == "updated_at"
    repository.set_sidebar_sort_mode("manual", {str(project): [charlie, bravo, alpha]})
    repository.reorder_sidebar_threads(str(project), alpha, charlie, [charlie, bravo, alpha])
    repository.reorder_sidebar_projects(str(project), None, [str(project)], [str(project)])
    manual = order(repository)
    repository.set_sidebar_sort_mode("updated_at", {})
    repository.set_sidebar_sort_mode("manual", {str(project): [bravo, charlie, alpha]})
    assert order(repository)["project_thread_orders"] == manual["project_thread_orders"]
    assert order(repository)["project_order"] == manual["project_order"]
    assert repository.get_pinned_order(repository.list_conversations())["pinned_sort_mode"] == "manual"


@pytest.mark.parametrize("legacy_mode", ["created_at", "priority", None, pytest.param("missing", id="missing")])
@pytest.mark.parametrize("selected_mode", ["manual", "updated_at"])
def test_source_legacy_sort_read_keeps_manual_slots_and_revision_until_next_explicit_choice(tmp_path, legacy_mode, selected_mode):
    repository = ConversationRepository(tmp_path / "conversations")
    project = tmp_path / "Project"
    alpha, hidden, bravo, pinned = seed(repository, project, ["alpha", "hidden", "bravo", "pinned"])
    repository.set_sidebar_sort_mode("manual", {str(project): [bravo, hidden, alpha, pinned]})
    repository.set_archived(hidden, True)
    repository.set_conversation_pinned(pinned, True)
    saved = repository._read_sidebar_order()
    persisted = {**saved}
    # Simulate a file written before chat/project/section sort modes existed.
    for new_key in ("chat_sort_mode", "project_sort_mode", "section_sort_modes"):
        persisted.pop(new_key, None)
    if legacy_mode == "missing":
        persisted.pop("sort_mode")
    else:
        persisted["sort_mode"] = legacy_mode
    repository._sidebar_order_path.write_text(json.dumps(persisted), encoding="utf-8")
    original_bytes = repository._sidebar_order_path.read_bytes()
    original_inventory_revision = repository.list_conversations_with_revision()[1]
    original_records = {item.id: repository.get_conversation(item.id).to_dict() for item in repository.list_conversations()}
    cold = ConversationRepository(repository.storage_root)
    projected = order(cold)
    assert projected == {**persisted, "sort_mode": "updated_at",
        "chat_sort_mode": "updated_at", "project_sort_mode": "updated_at", "section_sort_modes": {}}
    assert cold._sidebar_order_path.read_bytes() == original_bytes
    assert cold.list_conversations_with_revision()[1] == original_inventory_revision
    assert {identifier: cold.get_conversation(identifier).to_dict() for identifier in original_records} == original_records
    cold.set_sidebar_sort_mode(selected_mode, {str(project): [alpha, bravo]})
    restored = order(ConversationRepository(repository.storage_root))
    assert restored["sort_mode"] == selected_mode
    assert restored["chat_sort_mode"] == selected_mode
    assert restored["project_sort_mode"] == selected_mode
    assert json.loads(cold._sidebar_order_path.read_bytes())["sort_mode"] == selected_mode
    assert restored["revision"] == saved["revision"] + 1
    assert restored["project_order"] == saved["project_order"]
    assert restored["project_thread_orders"] == saved["project_thread_orders"]
    assert restored["recent_thread_ids"] == saved["recent_thread_ids"]
    assert cold.get_pinned_order(cold.list_conversations())["pinned_conversation_ids"] == [pinned]
    assert {identifier: cold.get_conversation(identifier).to_dict() for identifier in original_records} == original_records


def test_source_recent_occurrence_order_is_independent_from_project_occurrence(tmp_path):
    repository = ConversationRepository(tmp_path / "conversations")
    project = tmp_path / "Project"
    alpha, bravo, charlie = seed(repository, project, ["alpha", "bravo", "charlie"])
    repository.set_sidebar_sort_mode("manual", {str(project): [alpha, bravo, charlie]})
    recent = order(repository)["recent_thread_ids"]
    repository.reorder_sidebar_threads(None, recent[-1], recent[0], recent)
    assert order(repository)["recent_thread_ids"][0] == recent[-1]
    assert order(repository)["project_thread_orders"][project_key(str(project))] == [alpha, bravo, charlie]


def test_source_project_order_always_reorders_and_preserves_hidden_slots_without_reopening_mru(tmp_path):
    repository = ConversationRepository(tmp_path / "conversations")
    projects = [tmp_path / name for name in ["Alpha", "Hidden", "Bravo", "Charlie"]]
    store = RecentProjectStore(tmp_path / "recent_projects.json")
    for project in projects:
        project.mkdir()
        store.add(str(project), project.name)
    alpha, hidden, bravo, charlie = map(str, projects)
    repository.reorder_sidebar_projects(charlie, alpha, [alpha, hidden, bravo, charlie], [alpha, hidden, bravo, charlie])
    repository.reorder_sidebar_projects(charlie, None, [charlie, alpha, hidden, bravo], [alpha, hidden, bravo, charlie])
    store.remove(hidden)
    original_mru = store._store_path.read_bytes()
    repository.reorder_sidebar_projects(charlie, alpha, [alpha, bravo, charlie], [item.path for item in store.list()])
    assert order(repository)["project_order"] == list(map(project_key, [charlie, hidden, alpha, bravo]))
    assert order(repository)["sort_mode"] == "updated_at"
    assert store._store_path.read_bytes() == original_mru
    assert order(ConversationRepository(repository.storage_root))["project_order"] == order(repository)["project_order"]


def test_source_new_chat_and_project_move_prepend_only_their_actual_manual_occurrences(tmp_path):
    repository = ConversationRepository(tmp_path / "conversations")
    project, other = tmp_path / "Project", tmp_path / "Other"
    alpha, bravo = seed(repository, project, ["alpha", "bravo"])
    old_other = seed(repository, other, ["other"])[0]
    repository.set_sidebar_sort_mode("manual", {str(project): [alpha, bravo], str(other): [old_other]})
    new = seed(repository, project, ["new"])[0]
    assert order(repository)["project_thread_orders"][project_key(str(project))] == [new, alpha, bravo]
    assert order(repository)["recent_thread_ids"][0] == new
    recent = order(repository)["recent_thread_ids"]
    before = repository.get_conversation(alpha)
    repository.set_conversation_project(alpha, str(other))
    after = repository.get_conversation(alpha)
    assert order(repository)["project_thread_orders"][project_key(str(other))] == [alpha, old_other]
    assert order(repository)["recent_thread_ids"] == recent
    assert (after.workspace_root, after.execution_cwd, after.updated_at) == (before.workspace_root, before.execution_cwd, before.updated_at)


@pytest.mark.parametrize("scenario", ["recent-mode", "other-project", "archived", "pinned", "duplicate", "missing-target"])
def test_source_rejects_unavailable_occurrence_without_mutating_saved_state(tmp_path, scenario):
    repository = ConversationRepository(tmp_path / "conversations")
    project = tmp_path / "Project"
    alpha, bravo = seed(repository, project, ["alpha", "bravo"])
    extra = seed(repository, tmp_path / "Other", ["other"])[0]
    if scenario != "recent-mode":
        repository.set_sidebar_sort_mode("manual", {str(project): [alpha, bravo]})
    if scenario == "archived":
        repository.set_archived(bravo, True)
    if scenario == "pinned":
        repository.set_conversation_pinned(bravo, True)
    before, revision = order(repository), repository.list_conversations_with_revision()[1]
    visible = [alpha, extra] if scenario == "other-project" else [alpha, alpha] if scenario == "duplicate" else [alpha, bravo]
    with pytest.raises(ValueError):
        repository.reorder_sidebar_threads(str(project), alpha, "missing" if scenario == "missing-target" else None, visible)
    assert order(repository) == before
    assert repository.list_conversations_with_revision()[1] == revision


def test_sort_write_and_read_metadata_writer_keep_both_changes(tmp_path):
    repository = ConversationRepository(tmp_path / "conversations")
    project = tmp_path / "Project"
    alpha, bravo = seed(repository, project, ["alpha", "bravo"])
    repository.set_sidebar_sort_mode("manual", {str(project): [alpha, bravo]})
    other = ConversationRepository(repository.storage_root)
    with ThreadPoolExecutor(max_workers=2) as pool:
        operations = [pool.submit(repository.reorder_sidebar_threads, str(project), bravo, alpha, [alpha, bravo]),
                      pool.submit(other.set_conversation_read_state, alpha, True, expected_revision=other.get_conversation_summary(alpha).read_state["revision"])]
        for operation in operations:
            operation.result(timeout=5)
    assert order(repository)["project_thread_orders"][project_key(str(project))] == [bravo, alpha]
    assert repository.get_conversation(alpha).has_unread_turn


class Session:
    def __init__(self, repository, name):
        self.conversation_repo, self.session_id = repository, name
        self.active_conversation_id, self.is_connected, self.ws_manager = "original-reader", True, None
        self.events, self.results = [], []

    async def send_conversation_list(self):
        self.events.append(self.conversation_repo.get_sidebar_order(self.conversation_repo.list_conversations()))
        return True

    async def emit_command_result(self, command, message, **fields):
        self.results.append({"command": command, **fields})

    async def send_event(self, event):
        self.events.append(event.to_ws_message())


@pytest.mark.asyncio
@pytest.mark.parametrize("unsupported_mode", ["created_at", "priority"])
async def test_sidebar_handler_rejects_retired_sort_actions_without_a_write_or_peer_receipt(tmp_path, unsupported_mode):
    repository = ConversationRepository(tmp_path / "conversations")
    project = tmp_path / "Project"
    alpha, bravo = seed(repository, project, ["alpha", "bravo"])
    repository.set_sidebar_sort_mode("manual", {str(project): [bravo, alpha]})
    original = repository._sidebar_order_path.read_bytes()
    revision = repository.list_conversations_with_revision()[1]
    origin, peer = Session(repository, "sort-origin"), Session(repository, "sort-peer")
    origin.ws_manager = peer.ws_manager = SimpleNamespace(iter_sessions=lambda: [origin, peer])
    assert await handle_sort_mode(origin, {"mode": unsupported_mode, "project_thread_seeds": {}}) is True
    assert origin.events[0]["type"] == "command.result"
    assert origin.events[0]["command"] == "sidebar.sort.set"
    assert origin.events[0]["level"] == "error"
    assert len(origin.events) == 1 and peer.events == []
    assert repository._sidebar_order_path.read_bytes() == original
    assert repository.list_conversations_with_revision()[1] == revision


@pytest.mark.asyncio
async def test_real_sidebar_handlers_broadcast_authoritative_scopes_without_changing_any_reader(tmp_path, monkeypatch):
    repository = ConversationRepository(tmp_path / "conversations")
    project, other = tmp_path / "Project", tmp_path / "Other"
    project.mkdir(); other.mkdir()
    alpha, bravo = seed(repository, project, ["alpha", "bravo"])
    store = RecentProjectStore(tmp_path / "recent_projects.json")
    store.add(str(project), "Project"); store.add(str(other), "Other")
    monkeypatch.setattr("backend.ws.handlers.sidebar.RecentProjectStore", lambda: store)
    origin, peer = Session(repository, "sort-origin"), Session(repository, "sort-peer")
    manager = SimpleNamespace(iter_sessions=lambda: [origin, peer])
    origin.ws_manager = peer.ws_manager = manager
    await handle_sort_mode(origin, {"mode": "manual", "project_thread_seeds": {str(project): [alpha, bravo]}})
    await handle_project_thread_reorder(origin, {"project_id": str(project), "moved_conversation_id": bravo, "before_conversation_id": alpha, "visible_conversation_ids": [alpha, bravo]})
    await handle_project_reorder(origin, {"moved_project_id": str(other), "before_project_id": str(project), "visible_project_ids": [str(project), str(other)]})
    recent = order(repository)["recent_thread_ids"]
    await handle_recent_reorder(origin, {"moved_conversation_id": recent[-1], "before_conversation_id": recent[0], "visible_conversation_ids": recent})
    assert [item["command"] for item in origin.results] == ["sidebar.sort.set", "sidebar.project.thread.reorder", "sidebar.project.reorder", "sidebar.recent.reorder"]
    assert all(item["level"] == "success" for item in origin.results)
    assert origin.events[-1] == peer.events[-1] == {"sidebar_order": order(repository)}
    assert origin.active_conversation_id == peer.active_conversation_id == "original-reader"


def test_actual_inventory_producer_restores_saved_project_order_and_common_mode(tmp_path):
    repository = ConversationRepository(tmp_path / "conversations")
    project = tmp_path / "Project"
    alpha, bravo = seed(repository, project, ["alpha", "bravo"])
    repository.set_sidebar_sort_mode("manual", {str(project): [alpha, bravo]})
    repository.reorder_sidebar_threads(str(project), bravo, alpha, [alpha, bravo])
    session = object.__new__(WebSocketSession)
    session._directory_known_ids = set()
    session._directory_inventory_revision = 0
    session.conversation_runtime = SimpleNamespace(active_conversation_id=None, active_conversation=None)
    session.session_lifecycle = SessionLifecycle(session)
    session.ws_manager = None
    session.runtime_snapshot = lambda **_: {"session_id": "real-sidebar-inventory"}
    session.send_payload = AsyncMock(return_value=True)
    session.conversation_repo = ConversationRepository(repository.storage_root)
    assert asyncio.run(session.send_conversation_list()) is True
    payload = session.send_payload.await_args.args[0]
    assert payload["sidebar_order"] == order(repository)
    assert payload["sidebar_order"]["project_thread_orders"][project_key(str(project))] == [bravo, alpha]
    assert payload["inventory_revision"] == repository.list_conversations_with_revision()[1]


def test_new_workspace_binding_uses_the_manual_project_occurrence_without_retiming_other_threads(tmp_path):
    repository = ConversationRepository(tmp_path / "conversations")
    project = tmp_path / "Project"
    alpha = seed(repository, project, ["alpha"])[0]
    unbound = repository.create_conversation(conversation_id="conv-sort-unbound")
    repository.set_sidebar_sort_mode("manual", {str(project): [alpha]})
    before = repository.get_conversation(alpha).to_dict()
    repository.update_workspace_binding(unbound.id, workspace_root=str(project))
    assert order(repository)["project_thread_orders"][project_key(str(project))] == [unbound.id, alpha]
    assert repository.get_conversation(alpha).to_dict() == before


def test_ws_sort_named_project_uses_the_same_legacy_source_folders_as_its_directory(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient

    from backend.main import app
    from tests.api.test_conversations import _receive_until_event

    monkeypatch.chdir(tmp_path)
    repository = ConversationRepository(tmp_path / "conversations")
    first, second = tmp_path / "First", tmp_path / "Second"
    first.mkdir()
    second.mkdir()
    alpha = seed(repository, first, ["alpha"])[0]
    bravo, cleared, other = seed(repository, second, ["bravo", "cleared", "other"])
    repository.set_conversation_project(cleared, "")
    repository.set_conversation_project(other, str(tmp_path / "Other"))
    project = RecentProjectStore().create("Both folders", [str(first), str(second)])
    key = project_key(project.path)
    before = {item.id: item.to_dict() for item in repository.list_conversations()}
    url = "/ws?session_id=sidebar-multiple-folders"
    with TestClient(app) as client:
        def page_ids(scope="project"):
            response = client.post("/api/conversations/list?session_id=sidebar-multiple-folders",
                                   json={"sidebar_scope": scope, "sidebar_project": key if scope == "project" else None})
            assert response.status_code == 200
            return [item["id"] for item in response.json()["data"]]

        with client.websocket_connect(url) as ws:
            _receive_until_event(ws, "llm.model.updated")
            visible = page_ids()
            assert set(visible) == {alpha, bravo}
            ws.send_json({"type": "sidebar.sort.set", "mode": "manual", "project_thread_seeds": {project.path: visible},
                          "client_command_id": "cmd_sort_both_folders"})
            listing = _receive_until_event(ws, "conversation.list")
            assert listing["sidebar_order"]["project_thread_orders"] == {key: visible}
            result = _receive_until_event(ws, "command.result", command="sidebar.sort.set")
            assert result["level"] == "success" and result["data"]["client_command_id"] == "cmd_sort_both_folders"
            ws.send_json({"type": "sidebar.project.thread.reorder", "project_id": project.path,
                          "visible_conversation_ids": visible, "moved_conversation_id": visible[1],
                          "before_conversation_id": visible[0]})
            moved = _receive_until_event(ws, "conversation.list")["sidebar_order"]
            assert moved["project_thread_orders"] == {key: visible[::-1]}
            assert moved["recent_thread_ids"] == listing["sidebar_order"]["recent_thread_ids"]
            assert _receive_until_event(ws, "command.result", command="sidebar.project.thread.reorder")["level"] == "success"
            recent = [identifier for identifier in page_ids("recent") if identifier not in visible]
            assert set(recent) == {cleared, other}
            ws.send_json({"type": "sidebar.recent.reorder", "visible_conversation_ids": recent,
                          "moved_conversation_id": recent[1], "before_conversation_id": recent[0]})
            final = _receive_until_event(ws, "conversation.list")["sidebar_order"]
            assert _receive_until_event(ws, "command.result", command="sidebar.recent.reorder")["level"] == "success"
            assert final["project_thread_orders"] == moved["project_thread_orders"]
            assert [identifier for identifier in final["recent_thread_ids"] if identifier in recent] == recent[::-1]
        with client.websocket_connect(url) as ws:
            ws.send_json({"type": "conversation.list"})
            assert _receive_until_event(ws, "conversation.list")["sidebar_order"] == final
            assert page_ids() == visible[::-1]
            assert page_ids("recent") == final["recent_thread_ids"]
    cold = ConversationRepository(repository.storage_root)
    assert cold._read_sidebar_order() == final
    assert order(cold)["project_thread_orders"] == {key: visible[::-1], project_key(str(tmp_path / "Other")): [other]}
    assert {item.id: item.to_dict() for item in cold.list_conversations()} == before


def test_manual_binding_to_another_source_of_the_same_project_keeps_its_slot(tmp_path):
    repo = ConversationRepository(tmp_path / "conversations")
    first, second = tmp_path / "First", tmp_path / "Second"
    alpha, bravo = seed(repo, first, ["alpha", "bravo"])
    unbound = repo.create_conversation(conversation_id="conv-sort-late-binding")
    project = RecentProjectStore().create("Both folders", [str(first), str(second)])
    repo.set_sidebar_sort_mode("manual", {project.path: [alpha, bravo]})
    before = repo._sidebar_order_path.read_bytes()
    repo.update_workspace_binding(bravo, workspace_root=str(second))
    assert repo._sidebar_order_path.read_bytes() == before
    repo.update_workspace_binding(unbound.id, workspace_root=str(second))
    expected = {project_key(project.path): [unbound.id, alpha, bravo]}
    assert repo._read_sidebar_order()["project_thread_orders"] == expected
    assert order(repo)["project_thread_orders"] == expected


def test_binding_in_updated_mode_does_not_require_a_project_snapshot(tmp_path, monkeypatch):
    repo = ConversationRepository(tmp_path / "conversations")
    chat = repo.create_conversation()
    monkeypatch.setattr(RecentProjectStore, "list", lambda self: pytest.fail("Not updating manual slots"))
    root = str(tmp_path / "Bound")
    assert repo.update_workspace_binding(chat.id, workspace_root=root).workspace_root == root
    assert not repo._sidebar_order_path.exists()


def test_chat_and_project_sort_modes_are_independent(tmp_path):
    repository = ConversationRepository(tmp_path / "conversations")
    project = tmp_path / "Project"
    alpha, bravo = seed(repository, project, ["alpha", "bravo"])
    recent = repository.create_conversation(conversation_id="conv-sort-recent", title="recent", transcript=[{"id": "user-r", "role": "user", "content": "r"}])
    initial = order(repository)
    assert initial["chat_sort_mode"] == "updated_at"
    assert initial["project_sort_mode"] == "updated_at"
    assert initial["sort_mode"] == "updated_at"

    # Project sorting to manual seeds project thread slots but leaves Recents alone.
    repository.set_sidebar_project_sort_mode("manual", {str(project): [alpha, bravo]})
    state = order(repository)
    assert state["project_sort_mode"] == "manual"
    assert state["chat_sort_mode"] == "updated_at"
    assert state["project_thread_orders"][project_key(str(project))] == [alpha, bravo]
    with pytest.raises(ValueError):
        repository.reorder_sidebar_threads(None, initial["recent_thread_ids"][-1], initial["recent_thread_ids"][0], initial["recent_thread_ids"])
    repository.reorder_sidebar_threads(str(project), bravo, alpha, [alpha, bravo])
    assert order(repository)["project_thread_orders"][project_key(str(project))] == [bravo, alpha]
    assert order(repository)["recent_thread_ids"] == initial["recent_thread_ids"]

    # Chat sorting to manual enables recent reordering without touching project slots.
    repository.set_sidebar_chat_sort_mode("manual")
    state = order(repository)
    assert state["chat_sort_mode"] == "manual"
    assert state["sort_mode"] == "manual"
    assert state["project_sort_mode"] == "manual"
    recent_ids = state["recent_thread_ids"]
    repository.reorder_sidebar_threads(None, recent_ids[-1], recent_ids[0], recent_ids)
    assert order(repository)["recent_thread_ids"][0] == recent_ids[-1]
    assert order(repository)["project_thread_orders"][project_key(str(project))] == [bravo, alpha]

    # Switching project sorting back to recency leaves Recents manual.
    repository.set_sidebar_project_sort_mode("updated_at", {})
    state = order(repository)
    assert state["project_sort_mode"] == "updated_at"
    assert state["chat_sort_mode"] == "manual"
    with pytest.raises(ValueError):
        repository.reorder_sidebar_threads(str(project), bravo, alpha, [alpha, bravo])
    recent_ids = state["recent_thread_ids"]
    repository.reorder_sidebar_threads(None, recent_ids[-1], recent_ids[0], recent_ids)
    assert order(repository)["chat_sort_mode"] == "manual"
    assert recent.id in order(repository)["recent_thread_ids"]


def test_section_sort_modes_persist_per_section(tmp_path):
    repository = ConversationRepository(tmp_path / "conversations")
    assert order(repository)["section_sort_modes"] == {}
    repository.set_section_sort_mode("section-a", "updated_at")
    repository.set_section_sort_mode("section-b", "manual")
    state = order(repository)
    # Default per-section sorting is manual; explicit manual is a no-op and
    # does not write a redundant preference.
    assert state["section_sort_modes"] == {"section-a": "updated_at"}
    assert state["section_sort_modes"].get("section-b", "manual") == "manual"
    revision = state["revision"]
    repository.set_section_sort_mode("section-c", "manual")
    assert order(repository)["revision"] == revision
    cold = ConversationRepository(repository.storage_root)
    cold.set_section_sort_mode("section-a", "manual")
    assert order(cold)["section_sort_modes"] == {"section-a": "manual"}
    with pytest.raises(ValueError):
        cold.set_section_sort_mode("", "manual")
    with pytest.raises(ValueError):
        cold.set_section_sort_mode("section-a", "priority")


@pytest.mark.asyncio
async def test_sidebar_handler_scopes_split_chat_project_and_section_modes(tmp_path):
    repository = ConversationRepository(tmp_path / "conversations")
    project = tmp_path / "Project"
    alpha, bravo = seed(repository, project, ["alpha", "bravo"])
    origin, peer = Session(repository, "sort-origin"), Session(repository, "sort-peer")
    origin.ws_manager = peer.ws_manager = SimpleNamespace(iter_sessions=lambda: [origin, peer])

    await handle_sort_mode(origin, {"scope": "projects", "mode": "manual", "project_thread_seeds": {str(project): [alpha, bravo]}})
    assert origin.results[-1]["level"] == "success"
    assert origin.events[-1]["sidebar_order"]["project_sort_mode"] == "manual"
    state = order(repository)
    assert state["project_sort_mode"] == "manual" and state["chat_sort_mode"] == "updated_at"
    assert state["project_thread_orders"][project_key(str(project))] == [alpha, bravo]

    await handle_sort_mode(origin, {"scope": "chats", "mode": "manual"})
    state = order(repository)
    assert state["chat_sort_mode"] == "manual" and state["project_sort_mode"] == "manual"
    assert state["project_thread_orders"][project_key(str(project))] == [alpha, bravo]

    await handle_sort_mode(origin, {"scope": "section", "section_id": "sec-1", "mode": "updated_at"})
    assert order(repository)["section_sort_modes"] == {"sec-1": "updated_at"}
    assert origin.results[-1]["level"] == "success"

    before = repository._sidebar_order_path.read_bytes()
    for invalid in (
        {"scope": "projects", "mode": "manual"},
        {"scope": "chats", "mode": "manual", "project_thread_seeds": {}},
        {"scope": "section", "mode": "manual"},
        {"scope": "unknown", "mode": "manual"},
    ):
        await handle_sort_mode(origin, invalid)
        assert origin.events[-1]["command"] == "sidebar.sort.set"
        assert origin.events[-1]["level"] == "error"
    assert repository._sidebar_order_path.read_bytes() == before
