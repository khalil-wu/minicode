import asyncio
from datetime import UTC, datetime
import os
from types import SimpleNamespace
from unittest.mock import AsyncMock

from backend.agent.swarm_store import FileSwarmStore
from backend.conversations.repository import ConversationRepository
from backend.services import storage_settings_service as storage
from backend.services.file_disk_usage import file_disk_bytes
from backend.services.general_maintenance import compress_cold_history
from backend.ws.handlers import conversation as conversation_handlers

NOW = datetime(2026, 10, 19, tzinfo=UTC)
OLD = datetime(2025, 1, 1, tzinfo=UTC)
OLD_MS = int(OLD.timestamp() * 1000)


def old_chat(repo, name, *, archived=True, source="user"):
    chat = repo.create_conversation(title=name, thread_source=source)
    def age(record):
        record.updated_at = OLD.isoformat()
        record.archived = archived
    repo._mutate_meta(chat.id, age, touch_updated_at=False)
    return chat


def add_tree(store, conversation_id):
    store.upsert_agent_run({"run_id": "root", "conversation_id": conversation_id, "role": "main",
        "status": "completed", "started_at": OLD_MS, "completed_at": OLD_MS})
    for child, parent in [("child", "root"), ("grandchild", "child")]:
        store.upsert_subagent({"subagent_id": child, "parent_run_id": parent, "status": "completed",
            "started_at": OLD_MS, "completed_at": OLD_MS, "input_prompt": "Private delegation instructions"})


def test_review_loads_the_complete_durable_tree_and_filters_age_archive_source(tmp_path):
    repo = ConversationRepository(tmp_path / "conversations")
    store = FileSwarmStore(tmp_path / "swarm")
    archived = old_chat(repo, "Archived tree")
    active = old_chat(repo, "Unarchived", archived=False)
    old_chat(repo, "Unknown source", source="unknown")
    repo.create_conversation(title="Recently used")
    add_tree(store, archived.id)
    cold_store = FileSwarmStore(store.root)
    reviewed = storage.review_storage(repo, days=90, archived_only=True, store=cold_store, now=NOW)
    assert [chat["id"] for chat in reviewed["chats"]] == [archived.id]
    assert reviewed["chats"][0]["subagent_count"] == 2
    assert "input_prompt" not in str(reviewed)
    assert {chat["id"] for chat in storage.review_storage(repo, days=90, archived_only=False, store=cold_store, now=NOW)["chats"]} == {archived.id, active.id}
    recent_child = cold_store.get_subagent("grandchild")
    recent_child["last_progress_at"] = int(NOW.timestamp() * 1000)
    cold_store.upsert_subagent(recent_child)
    assert storage.review_storage(repo, days=90, archived_only=True, store=cold_store, now=NOW)["chats"] == []
    assert repo.get_conversation(archived.id) is not None


def test_review_snapshot_detects_a_new_descendant_and_root_edits(tmp_path):
    repo = ConversationRepository(tmp_path / "conversations")
    store = FileSwarmStore(tmp_path / "swarm")
    chat = old_chat(repo, "Review before delete")
    add_tree(store, chat.id)
    snapshot = storage.review_storage(repo, days=30, archived_only=True, store=store, now=NOW)["chats"][0]["snapshot"]
    assert not storage.storage_review_changed(repo, chat.id, snapshot, store=store)
    store.upsert_subagent({"subagent_id": "new-child", "parent_run_id": "child", "status": "completed",
        "started_at": OLD_MS, "completed_at": OLD_MS})
    assert storage.storage_review_changed(repo, chat.id, snapshot, store=store)
    reviewed = storage.review_storage(repo, days=30, archived_only=True, store=store, now=NOW)["chats"][0]
    repo.rename_conversation(chat.id, "Changed after review")
    assert storage.storage_review_changed(repo, chat.id, reviewed["snapshot"], store=store)


def test_changed_review_is_skipped_before_stopping_or_deleting_user_work(monkeypatch, tmp_path):
    repo = ConversationRepository(tmp_path / "conversations")
    store = FileSwarmStore(tmp_path / "swarm")
    chat = old_chat(repo, "Keep the changed chat")
    snapshot = storage.review_storage(repo, days=90, archived_only=True, store=store, now=NOW)["chats"][0]["snapshot"]
    repo.rename_conversation(chat.id, "Keep this latest title")
    monkeypatch.setattr(storage, "storage_records", lambda: store)
    stop = AsyncMock()
    monkeypatch.setattr(conversation_handlers, "_stop_conversation_run", stop)
    session = SimpleNamespace(conversation_repo=repo, emit_command_result=AsyncMock())
    from backend.services.conversation_payload_service import parse_conversation_delete_request
    request = parse_conversation_delete_request({"conversation_id": chat.id, "storage_review": snapshot})
    asyncio.run(conversation_handlers._handle_conversation_delete_fenced(session, request))
    stop.assert_not_awaited()
    assert session.emit_command_result.await_args.kwargs["data"]["reason"] == "storage_review_changed"
    assert repo.get_conversation(chat.id).title == "Keep this latest title"


def test_usage_counts_actual_bytes_without_removing_files(tmp_path):
    root = tmp_path / "app"
    (root / "conversations").mkdir(parents=True)
    (root / "conversations" / "chat.json").write_bytes(b"12345")
    (root / "settings.json").write_bytes(b"12")
    external_worktree = tmp_path / "managed-worktree"
    external_worktree.mkdir()
    (external_worktree / "source.py").write_bytes(b"1234")
    usage = storage.disk_usage(root, worktree_paths=[external_worktree])
    assert usage["root_bytes"] == 7
    assert usage["total_bytes"] == 11
    assert {item["name"]: item["bytes"] for item in usage["categories"]} == {
        "chats": 0, "archived": 0, "subagents": 0, "unclassified": 5, "worktrees": 4, "visualizations": 0, "other": 2}
    assert (root / "conversations" / "chat.json").read_bytes() == b"12345"
    assert (external_worktree / "source.py").read_bytes() == b"1234"


def test_visualization_storage_has_its_own_category_and_does_not_inflate_app_folder(tmp_path):
    root = tmp_path / "data"
    (root / "visualizations").mkdir(parents=True)
    (root / "visualizations" / "chart.html").write_bytes(b"local chart")
    outside = tmp_path / "visualizations"
    nested = outside / "2026" / "11"
    nested.mkdir(parents=True)
    (nested / "chart.html").write_bytes(b"external chart")
    usage = storage.disk_usage(root, visualization_paths=[outside, nested, outside, root / "visualizations"])
    categories = {item["name"]: item["bytes"] for item in usage["categories"]}
    assert categories["visualizations"] == len(b"local chart") + len(b"external chart")
    assert categories["chats"] == categories["other"] == 0
    assert usage["root_bytes"] == len(b"local chart")
    assert usage["total_bytes"] == categories["visualizations"]


def test_storage_classifies_all_history_representations_by_exact_conversation_id(tmp_path):
    conversations = tmp_path / "conversations"
    conversations.mkdir()
    chats = [SimpleNamespace(id="conv_shared1", archived=False),
             SimpleNamespace(id="conv_shared1_more", archived=True)]
    repository = SimpleNamespace(list_conversations=lambda **kwargs: chats)
    files = {
        "conv_shared1.g1.meta.json": b"meta",
        "conv_shared1.g1.transcript.jsonl": b"history",
        "conv_shared1_more.g2.snapshot.json.zst": b"compressed",
        "conv_shared1_more.manifest.json": b"manifest",
        "conv_unknown.g3.projection.jsonl": b"orphan",
        ".conv_shared1.g1.transcript.jsonl.compress-inflight.tmp": b"not published",
    }
    for name, content in files.items():
        (conversations / name).write_bytes(content)
    usage = storage.disk_usage(tmp_path, repository=repository)
    categories = {item["name"]: item["bytes"] for item in usage["categories"]}
    assert categories["chats"] == len(b"metahistory")
    assert categories["archived"] == len(b"compressedmanifest")
    assert categories["unclassified"] == len(b"orphan")
    assert usage["total_bytes"] == len(b"metahistorycompressedmanifestorphan")


def test_review_counts_owned_files_and_every_descendant_without_charging_shared_database(tmp_path):
    repo = ConversationRepository(tmp_path / "conversations")
    store = FileSwarmStore(tmp_path / "swarm")
    chat = old_chat(repo, "Physical tree bytes")
    unrelated = old_chat(repo, "Other tree")
    store.upsert_agent_run({"run_id": "primary", "conversation_id": chat.id, "role": "primary",
        "status": "completed", "started_at": OLD_MS, "completed_at": OLD_MS})
    task = store.create_task({"conversation_id": chat.id, "subject": "Task-owned child", "description": "A real owned task"})
    for identity, parent, task_id in [("child", "primary", ""), ("grandchild", "child", ""), ("task-child", "", task["task_id"])]:
        store.upsert_subagent({"subagent_id": identity, "parent_run_id": parent, "task_id": task_id,
            "status": "completed", "started_at": OLD_MS, "completed_at": OLD_MS,
            "input_prompt": "Private payload stays in SQLite, never projected as bytes"})
    journal_bytes = 0
    child_bytes = 0
    for identity, repeats in [("primary", 2), ("child", 3), ("grandchild", 5), ("task-child", 7), ("unrelated", 100)]:
        directory = tmp_path / "sidechains" / identity
        directory.mkdir(parents=True)
        data = b'{"event_type":"assistant","payload":{"text":"real retained evidence"}}\n' * repeats
        (directory / "events.jsonl").write_bytes(data)
        if identity != "unrelated": journal_bytes += len(data)
        if identity in {"child", "grandchild", "task-child"}: child_bytes += len(data)
    parent_bytes = sum(file_disk_bytes(path) for path in repo.storage_root.glob(f"{chat.id}.*") if path.is_file())
    result = storage.review_storage(repo, days=90, archived_only=True, store=store, now=NOW)
    parent = next(item for item in result["chats"] if item["id"] == chat.id)
    assert parent["bytes"] == parent_bytes + journal_bytes
    assert parent["subagent_count"] == 3
    assert "input_prompt" not in str(result)
    assert {item["id"] for item in result["inventory"]} == {chat.id, unrelated.id}
    usage = storage.disk_usage(tmp_path, repository=repo, records=store)
    categories = {item["name"]: item["bytes"] for item in usage["categories"]}
    assert categories["subagents"] == child_bytes
    assert categories["other"] >= file_disk_bytes(store.path)
    assert (tmp_path / "sidechains" / "grandchild" / "events.jsonl").exists()


def test_primary_runs_and_incomplete_descendant_activity_are_not_cleanup_candidates(tmp_path):
    repo = ConversationRepository(tmp_path / "conversations")
    store = FileSwarmStore(tmp_path / "swarm")
    active = old_chat(repo, "Still executing primary")
    store.upsert_agent_run({"run_id": "primary-running", "conversation_id": active.id, "role": "primary",
        "status": "running", "started_at": OLD_MS})
    incomplete = old_chat(repo, "Unknown descendant age")
    store.upsert_agent_run({"run_id": "primary-old", "conversation_id": incomplete.id, "role": "primary",
        "status": "completed", "started_at": OLD_MS, "completed_at": OLD_MS})
    store.upsert_subagent({"subagent_id": "age-unknown", "parent_run_id": "primary-old", "status": "completed",
        "started_at": 0, "completed_at": 0})
    assert storage.review_storage(repo, days=90, archived_only=True, store=store, now=NOW)["inventory"] == []


def test_review_size_tracks_actual_compressed_history_without_losing_restored_content(tmp_path):
    repo = ConversationRepository(tmp_path / "conversations")
    store = FileSwarmStore(tmp_path / "swarm")
    chat = old_chat(repo, "Compressible retained history")
    content = "Retained original user evidence " * 20000
    repo.append_transcript_message(chat.id, {"id": "original-user", "role": "user", "content": content})
    repo._mutate_meta(chat.id, lambda record: setattr(record, "updated_at", OLD.isoformat()), touch_updated_at=False)
    before = storage.review_storage(repo, days=90, archived_only=True, store=store, now=NOW)["chats"][0]["bytes"]
    paths = list(repo.history_paths(chat.id))
    for path in paths:
        os.utime(path, (OLD.timestamp(), OLD.timestamp()))
    assert compress_cold_history(repo, paths, now=NOW) > 0
    after = storage.review_storage(repo, days=90, archived_only=True, store=store, now=NOW)["chats"][0]["bytes"]
    assert after < before
    assert ConversationRepository(repo.storage_root).get_conversation(chat.id).transcript[0]["content"] == content


def test_review_snapshot_detects_a_durable_child_edit_even_when_activity_timestamps_stay_equal(tmp_path):
    repo = ConversationRepository(tmp_path / "conversations")
    store = FileSwarmStore(tmp_path / "swarm")
    chat = old_chat(repo, "Do not remove changed child evidence")
    add_tree(store, chat.id)
    snapshot = storage.review_storage(repo, days=90, archived_only=True, store=store, now=NOW)["chats"][0]["snapshot"]
    child = store.get_subagent("grandchild")
    child["objective"] = "Updated durable child objective"
    store.upsert_subagent(child)
    assert storage.storage_review_changed(repo, chat.id, snapshot, store=store)


def test_storage_usage_measures_active_or_explicit_workspace_bytes_over_http(tmp_path, monkeypatch):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from backend.api import routes_storage
    from backend.workspace import state as workspace_state

    data_root = tmp_path / "data"
    (data_root / "conversations").mkdir(parents=True)
    (data_root / "settings.json").write_bytes(b"app")

    workspace = tmp_path / "active-workspace"
    workspace.mkdir()
    (workspace / "src.py").write_bytes(b"print(1)\n" * 20)
    outside = tmp_path / "outside-secret"
    outside.mkdir()
    (outside / "huge.bin").write_bytes(b"x" * 4096)
    (workspace / "external-link").symlink_to(outside, target_is_directory=True)
    expected_ws_bytes = file_disk_bytes(workspace / "src.py")

    direct = storage.disk_usage(data_root, workspace_root=workspace)
    assert direct["workspace_root"] == str(workspace.resolve())
    assert direct["workspace_bytes"] == expected_ws_bytes
    assert direct["root_bytes"] == file_disk_bytes(data_root / "settings.json")
    assert direct["total_bytes"] == direct["root_bytes"]

    no_ws = storage.disk_usage(data_root)
    assert no_ws["workspace_root"] is None
    assert "workspace_bytes" not in no_ws

    # Verify /api/settings/storage reflects active workspace via app_disk_usage()
    monkeypatch.setattr(storage, "DATA_ROOT", data_root)
    monkeypatch.setattr("backend.conversations.repository.CONVERSATION_DATA_DIR", data_root / "conversations")
    monkeypatch.setattr(storage, "storage_records", lambda: FileSwarmStore(tmp_path / "swarm"))
    monkeypatch.setattr("backend.services.worktree_settings_service.list_managed_worktrees", lambda **_kwargs: [])
    monkeypatch.setattr(workspace_state, "WORKSPACE_STATE_FILE", data_root / "active_workspace.json")
    monkeypatch.setattr(workspace_state, "_active_workspace_root", None)
    app = FastAPI()
    app.include_router(routes_storage.router)
    with TestClient(app) as client:
        idle_payload = client.get("/api/settings/storage").json()
        assert idle_payload["workspace_root"] is None
        assert "workspace_bytes" not in idle_payload

        workspace_state.set_active_workspace_root(workspace)
        try:
            active_payload = client.get("/api/settings/storage").json()
            expected_root_bytes = storage._disk_bytes(data_root)
        finally:
            workspace_state.set_active_workspace_root(None)
        assert active_payload["workspace_root"] == str(workspace.resolve())
        assert active_payload["workspace_bytes"] == expected_ws_bytes
        assert active_payload["root_bytes"] == expected_root_bytes
        assert active_payload["total_bytes"] == expected_root_bytes

    explicit = storage.app_disk_usage(workspace_root=workspace)
    assert explicit["workspace_root"] == str(workspace.resolve())
    assert explicit["workspace_bytes"] == expected_ws_bytes

    trusted_roots = [workspace]
    monkeypatch.setattr("backend.workspace.trust.is_workspace_trusted", lambda root: root.resolve() in {p.resolve() for p in trusted_roots})
    untrusted_ws = tmp_path / "untrusted-workspace"
    untrusted_ws.mkdir()
    (untrusted_ws / "secret.txt").write_bytes(b"secret" * 100)
    symlink_ws = tmp_path / "workspace-symlink"
    symlink_ws.symlink_to(workspace, target_is_directory=True)
    with TestClient(app) as client:
        assert client.get("/api/settings/storage", params={"workspace_root": ""}).json()["workspace_root"] is None
        explicit_res = client.get("/api/settings/storage", params={"workspace_root": str(workspace)})
        assert explicit_res.status_code == 200
        assert explicit_res.json()["workspace_root"] == str(workspace.resolve())
        assert explicit_res.json()["workspace_bytes"] == expected_ws_bytes
        assert client.get("/api/settings/storage", params={"workspace_root": str(untrusted_ws)}).status_code == 403
        assert client.get("/api/settings/storage", params={"workspace_root": str(symlink_ws)}).status_code == 403
        assert client.get("/api/settings/storage", params={"workspace_root": str(tmp_path / "missing-ws")}).status_code == 404


def test_measure_cleanup_bytes_attributes_only_selected_conversation_and_descendants(tmp_path, monkeypatch):
    import shutil
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from backend.api import routes_storage

    repo = ConversationRepository(tmp_path / "conversations")
    store = FileSwarmStore(tmp_path / "swarm")
    target = old_chat(repo, "Target tree")
    other = old_chat(repo, "Unrelated tree")
    repo.append_transcript_message(target.id, {"id": "u1", "role": "user", "content": "target " * 4000})
    repo.append_transcript_message(other.id, {"id": "u2", "role": "user", "content": "other " * 8000})
    store.upsert_agent_run({"run_id": "run-target", "conversation_id": target.id, "role": "primary",
        "status": "completed", "started_at": OLD_MS, "completed_at": OLD_MS})
    store.upsert_subagent({"subagent_id": "child-target", "parent_run_id": "run-target",
        "status": "completed", "started_at": OLD_MS, "completed_at": OLD_MS})
    sidechains = tmp_path / "sidechains"
    (sidechains / "run-target").mkdir(parents=True)
    (sidechains / "child-target").mkdir(parents=True)
    (sidechains / "unrelated-run").mkdir(parents=True)
    run_bytes = b"run journal\n" * 20
    child_bytes = b"child journal\n" * 30
    (sidechains / "run-target" / "events.jsonl").write_bytes(run_bytes)
    (sidechains / "child-target" / "events.jsonl").write_bytes(child_bytes)
    (sidechains / "unrelated-run" / "events.jsonl").write_bytes(b"unrelated\n" * 500)
    unrelated_blob = tmp_path / "other.bin"
    unrelated_blob.write_bytes(b"z" * 10_000)

    before = storage.measure_cleanup_bytes(repo, [target.id, target.id], store=store)
    expected_before_target_files = sum(file_disk_bytes(path) for path in repo.storage_root.glob(f"{target.id}.*") if path.is_file())
    assert before["bytes"] == expected_before_target_files + len(run_bytes) + len(child_bytes)
    assert before["conversation_ids"] == [target.id]
    assert before["agent_ids"] == ["child-target", "run-target"]

    # Shrink unrelated data by deleting unrelated_blob & unrelated sidechain, AND grow other chat
    unrelated_blob.unlink()
    shutil.rmtree(sidechains / "unrelated-run")
    repo.append_transcript_message(other.id, {"id": "u3", "role": "user", "content": "extra " * 12000})

    # Partial delete: delete sidechain journals and conversation files; preserve passed agent_ids
    shutil.rmtree(sidechains / "run-target")
    shutil.rmtree(sidechains / "child-target")
    assert repo.delete_conversation(target.id) is True
    expected_remaining_target = sum(file_disk_bytes(path) for path in repo.storage_root.glob(f"{target.id}.*") if path.is_file())
    after = storage.measure_cleanup_bytes(repo, [target.id], agent_ids=before["agent_ids"], store=store)
    assert after["bytes"] == expected_remaining_target
    assert before["bytes"] - after["bytes"] == (expected_before_target_files - expected_remaining_target) + len(run_bytes) + len(child_bytes)

    # HTTP route contract: connected session vs missing session vs traversal/invalid ID
    monkeypatch.setattr(storage, "storage_records", lambda: store)
    monkeypatch.setattr(routes_storage._state, "ws_manager", SimpleNamespace(
        get_session=lambda sid: SimpleNamespace(conversation_repo=repo) if sid == "storage-session" else None
    ))
    app = FastAPI()
    app.include_router(routes_storage.router)
    with TestClient(app) as client:
        assert client.post("/api/settings/storage/measure", json={"session_id": "missing", "conversation_ids": [other.id]}).status_code == 404
        assert client.post("/api/settings/storage/measure", json={"session_id": "storage-session", "conversation_ids": ["../escape"]}).status_code == 422
        assert client.post("/api/settings/storage/measure", json={"session_id": "storage-session", "conversation_ids": [other.id], "agent_ids": ["bad/id"]}).status_code == 422
        ok = client.post("/api/settings/storage/measure", json={"session_id": "storage-session", "conversation_ids": [other.id]})
        assert ok.status_code == 200
        other_files_bytes = sum(file_disk_bytes(path) for path in repo.storage_root.glob(f"{other.id}.*") if path.is_file())
        assert ok.json()["bytes"] == other_files_bytes
