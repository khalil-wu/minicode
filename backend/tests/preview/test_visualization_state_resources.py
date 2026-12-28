"""Native state limits, resource lifecycle and real storage accounting."""
from __future__ import annotations

import errno
import json
from pathlib import Path
from types import SimpleNamespace

import pytest

from backend.agent.swarm_store import FileSwarmStore
from backend.conversations.repository import ConversationRepository
from backend.conversations.turn_environment_state import TurnEnvironmentState
from backend.conversations.visualization_state import (
    VisualizationStateStore, canonical_widget_path, normalize_interaction_state,
    normalize_widget_state, state_key,
)
from backend.services import storage_settings_service as storage
from backend.tests.preview.test_visualization_service import local_turn, visualization_thread


@pytest.mark.parametrize(("path", "canonical"), [
    ("/Users/Owner/Chart.html", "/Users/Owner/Chart.html"),
    ("/", "/"),
    ("C:/Users/Owner/Chart.html", "win32:/mnt/c/users/owner/chart.html"),
    ("/C:/Users/Owner/Chart.html", "win32:/mnt/c/users/owner/chart.html"),
    (r"\\?\UNC\Server\Share\Chart.html", "win32://server/share/chart.html"),
    (r"\\wsl$\Ubuntu\home\Owner\Chart.html", "wsl:ubuntu:/home/Owner/Chart.html"),
    (r"\\wsl.localhost\Ubuntu\mnt\C\Chart.html", "win32:/mnt/c/chart.html"),
])
def test_widget_identity_is_the_native_path_and_preserves_posix_case(path, canonical):
    assert canonical_widget_path(path) == canonical


@pytest.mark.parametrize("value", [None, [], "state", {"imageIds": [3]}, {"modelContent": float("nan")}, {"modelContent": object()}])
def test_widget_state_requires_the_native_json_schema(value):
    assert normalize_widget_state(value) == {"ok": False, "reason": "invalid_state"}


def test_widget_state_defaults_and_byte_limit_precede_image_rejection():
    assert normalize_widget_state({"extra": "preserved"}) == {
        "ok": True, "state": {"modelContent": None, "privateContent": None, "extra": "preserved"}}
    assert normalize_widget_state({"imageIds": ["actual-image"]}) == {"ok": False, "reason": "images_unsupported"}
    assert normalize_widget_state({"imageIds": ["actual-image"], "modelContent": "x" * 16384}) == {
        "ok": False, "reason": "state_too_large"}
    overhead = len(json.dumps({"modelContent": "", "privateContent": None}, separators=(",", ":")).encode())
    exact = {"modelContent": "x" * (16384 - overhead)}
    assert normalize_widget_state(exact)["ok"]
    assert normalize_widget_state({"modelContent": exact["modelContent"] + "x"}) == {"ok": False, "reason": "state_too_large"}


@pytest.mark.parametrize("character", ["x", "\U0001f4c8"])
def test_interaction_limit_counts_pretty_json_utf16_units(character):
    overhead = len(json.dumps({"text": ""}, ensure_ascii=False, indent=2).encode("utf-16-le")) // 2
    units = len(character.encode("utf-16-le")) // 2
    state = {"text": character * ((32768 - overhead) // units)}
    assert normalize_interaction_state(state) == {"ok": True, "state": {"modelContent": state}}
    assert normalize_interaction_state({"text": state["text"] + character}) == {"ok": False, "reason": "invalid_state"}
    assert normalize_interaction_state(None) == {"ok": True, "state": {"modelContent": None}}
    assert normalize_interaction_state([]) == {"ok": False, "reason": "invalid_state"}


def test_the_two_native_maps_cap_and_reinsert_independently(tmp_path):
    repository = ConversationRepository(tmp_path)
    thread = repository.create_conversation(title="Owner")
    store = VisualizationStateStore(repository)
    for index in range(100):
        assert store.save("local", thread.id, f"/actual/widget-{index}.html", {"modelContent": index}) == {"ok": True}
    store.save("local", thread.id, "/actual/widget-0.html", {"modelContent": "updated"})
    store.save("local", thread.id, "/actual/widget-100.html", {"modelContent": 100})
    store.save("local", thread.id, "/actual/widget-1.html", {"selected": True}, interaction=True)
    records = store.records("local", thread.id)
    assert len(records["state"]) == 100
    assert "/actual/widget-1.html" not in records["state"]
    assert list(records["state"])[-2:] == ["/actual/widget-0.html", "/actual/widget-100.html"]
    assert len(records["interaction"]) == 1 and "/actual/widget-1.html" in records["interaction"]
    store.save("local", thread.id, "/actual/widget-1.html", None, interaction=True)
    assert records["state"] == store.records("local", thread.id)["state"]
    assert store.records("local", thread.id)["interaction"]["/actual/widget-1.html"]["state"] == {"modelContent": None}


def test_null_interaction_without_an_existing_entry_is_a_successful_noop(tmp_path):
    repository = ConversationRepository(tmp_path)
    thread = repository.create_conversation(title="Owner")
    store = VisualizationStateStore(repository)
    assert store.save("local", thread.id, "/actual/empty.html", None, interaction=True) == {"ok": True}
    assert not store._path(thread.id).exists()


def test_invalid_rows_are_not_projected_into_model_records(tmp_path):
    repository = ConversationRepository(tmp_path)
    thread = repository.create_conversation(title="Owner")
    store = VisualizationStateStore(repository)
    store.save("local", thread.id, "/actual/valid.html", {"modelContent": "public", "privateContent": "secret"})
    file = store._path(thread.id)
    payload = json.loads(file.read_text())
    rows = payload[state_key("local", thread.id)]
    rows["/actual/wrong-host.html"] = {"hostId": "other", "threadId": thread.id, "path": "/actual/wrong-host.html", "state": {}}
    rows["/actual/wrong-path.html"] = {"hostId": "local", "threadId": thread.id, "path": "/actual/different.html", "state": {}}
    rows["relative.html"] = {"hostId": "local", "threadId": thread.id, "path": "relative.html", "state": {}}
    rows["/actual/invalid.html"] = {"hostId": "local", "threadId": thread.id, "path": "/actual/invalid.html", "state": {"imageIds": ["unsupported"]}}
    file.write_text(json.dumps(payload), encoding="utf-8")
    assert list(store.records("local", thread.id)["state"]) == ["/actual/valid.html"]
    assert store.load("local", thread.id, "/actual/valid.html") == {"modelContent": "public", "privateContent": "secret"}
    assert store.load("local", thread.id, "/actual/invalid.html") is None


def test_native_save_receipt_retains_real_storage_failure(tmp_path, monkeypatch):
    repository = ConversationRepository(tmp_path)
    thread = repository.create_conversation(title="Owner")
    def denied(*_, **__):
        raise PermissionError(errno.EACCES, "actual storage denied")
    monkeypatch.setattr("backend.conversations.visualization_state.atomic_write_text", denied)
    store = VisualizationStateStore(repository)
    assert store.save("local", thread.id, "/actual/failed.html", {"modelContent": True}) == {
        "ok": False, "reason": "storage_unavailable"}
    assert not store._path(thread.id).exists()


@pytest.mark.asyncio
async def test_clone_keeps_turn_params_but_owns_independent_visualization_state(visualization_thread):
    fixture = visualization_thread
    turns = TurnEnvironmentState(fixture.repository)
    turns.save(fixture.record.id, "actual-turn", fixture.run.initial_turn_environments)
    store = VisualizationStateStore(fixture.repository)
    widget = str(fixture.directory / "original.html")
    store.save("local", fixture.record.id, widget, {"modelContent": "original"})
    child = fixture.repository.clone_conversation(fixture.record.id)
    assert child.visualization_directory_uri == ""
    assert turns.get(child.id, "actual-turn", "local") == turns.get(fixture.record.id, "actual-turn", "local")
    assert store.records("local", child.id) == {"state": {}, "interaction": {}}
    store.save("local", child.id, widget, {"modelContent": "child"})
    assert store.load("local", fixture.record.id, widget)["modelContent"] == "original"


@pytest.mark.asyncio
async def test_tombstone_commits_before_real_html_state_and_turn_cleanup(visualization_thread):
    fixture = visualization_thread
    turns = TurnEnvironmentState(fixture.repository)
    turns.save(fixture.record.id, "actual-turn", fixture.run.initial_turn_environments)
    store = VisualizationStateStore(fixture.repository)
    file = fixture.directory / "owned.html"
    file.write_bytes(b"actual owned html")
    store.save("local", fixture.record.id, str(file), {"modelContent": "public"})
    assert fixture.repository.delete_conversation(fixture.record.id)
    assert ConversationRepository(fixture.repository.storage_root).get_conversation(fixture.record.id) is None
    assert not fixture.directory.exists() and not store._path(fixture.record.id).exists() and not turns.path(fixture.record.id).exists()
    assert json.loads(fixture.repository._manifest_path_for(fixture.record.id).read_text())["deleted"] is True


@pytest.mark.asyncio
async def test_cleanup_does_not_follow_a_replaced_visualization_directory(visualization_thread):
    fixture = visualization_thread
    outside = fixture.workspace.parent / "keep-target"
    fixture.directory.rename(outside)
    fixture.directory.symlink_to(outside, target_is_directory=True)
    file = outside / "keep.html"
    file.write_text("keep target", encoding="utf-8")
    assert fixture.repository.delete_conversation(fixture.record.id)
    assert fixture.directory.is_symlink() and file.read_text() == "keep target"


@pytest.mark.asyncio
async def test_resource_cleanup_error_cannot_revive_committed_metadata(visualization_thread, monkeypatch, caplog):
    fixture = visualization_thread
    file = fixture.directory / "failure.html"
    file.write_text("retained actual artifact", encoding="utf-8")
    def denied(resource):
        assert fixture.repository.get_conversation_summary(resource.thread_id) is None
        raise PermissionError(errno.EACCES, "actual cleanup denied")
    monkeypatch.setattr("backend.conversations.visualization_resources.remove_local_visualization_directory", denied)
    assert fixture.repository.delete_conversation(fixture.record.id)
    assert file.exists() and fixture.repository.get_conversation(fixture.record.id) is None
    assert "actual cleanup denied" in caplog.text


def test_existing_orphan_file_deletion_needs_no_missing_metadata_object(tmp_path):
    repository = ConversationRepository(tmp_path)
    thread_id = "conv_orphan_files"
    file = tmp_path / (thread_id + ".g1.transcript.jsonl")
    file.write_text('{"role":"user","content":"orphan"}\n', encoding="utf-8")
    assert repository.get_conversation(thread_id) is None
    assert repository.delete_conversation(thread_id)
    assert not file.exists() and repository.get_conversation(thread_id) is None


def test_storage_counts_external_visualizations_once_outside_application_bytes(tmp_path):
    root = tmp_path / "app"
    root.mkdir()
    (root / "settings.json").write_bytes(b"123")
    inside = root / "visualizations"
    inside.mkdir()
    (inside / "inside.html").write_bytes(b"12345")
    outside = tmp_path / "visualizations"
    thread = outside / "actual-thread"
    thread.mkdir(parents=True)
    (thread / "outside.html").write_bytes(b"1234567")
    usage = storage.disk_usage(root, visualization_paths=[outside, thread, outside, inside, tmp_path / "absent"])
    assert usage["root_bytes"] == 8 and usage["total_bytes"] == 15
    categories = {category["name"]: category["bytes"] for category in usage["categories"]}
    assert categories["visualizations"] == 12 and categories["other"] == 3
    assert categories["chats"] == categories["unclassified"] == 0


def test_state_and_html_bytes_do_not_expand_chat_review_bytes(tmp_path):
    root = tmp_path / "app"
    repository = ConversationRepository(root / "conversations")
    thread = repository.create_conversation(title="Real owner", transcript=[{"role": "user", "content": "original"}])
    with FileSwarmStore(root / "agent-runtime" / "swarm") as records:
        tree = {"id": thread.id, "agent_ids": []}
        before = storage._tree_storage_bytes(repository, tree, records)
        state = VisualizationStateStore(repository)
        state.save("local", thread.id, "/actual/widget.html", {"modelContent": "public", "privateContent": "private"})
        html = root / "visualizations" / "actual-thread"
        html.mkdir(parents=True)
        (html / "chart.html").write_bytes(b"HTML outside chat review")
        assert storage._tree_storage_bytes(repository, tree, records) == before
    usage = storage.disk_usage(root, repository=repository)
    categories = {category["name"]: category["bytes"] for category in usage["categories"]}
    assert categories["visualizations"] == len(b"HTML outside chat review")
    assert categories["other"] >= state._path(thread.id).stat().st_size


def test_windows_absent_optional_visualization_root_has_no_reparse_metadata(tmp_path, monkeypatch):
    monkeypatch.setattr(storage, "os", SimpleNamespace(name="nt"))
    assert not storage._is_link(tmp_path / "not-created-visualizations")


def test_scanning_a_disappeared_file_skips_only_enoent(tmp_path, monkeypatch):
    (tmp_path / "present").write_bytes(b"123")
    absent = tmp_path / "vanishing"
    absent.write_bytes(b"12345")
    stat_file = storage.file_disk_bytes
    def vanish(path):
        if path == absent:
            path.unlink()
        return stat_file(path)
    monkeypatch.setattr(storage, "file_disk_bytes", vanish)
    assert storage._disk_bytes(tmp_path) == 3


def test_storage_scan_propagates_unknown_walk_and_file_errors(tmp_path, monkeypatch):
    def broken_walk(path, **options):
        options["onerror"](OSError(errno.EIO, "actual walk I/O error"))
        return iter(())
    monkeypatch.setattr(storage.os, "walk", broken_walk)
    with pytest.raises(OSError, match="actual walk I/O error") as walk_error:
        storage._disk_bytes(tmp_path)
    assert walk_error.value.errno == errno.EIO
    file = tmp_path / "unreadable"
    file.write_bytes(b"actual")
    def broken_file(path):
        raise OSError(errno.EIO, "actual file I/O error")
    monkeypatch.setattr(storage, "file_disk_bytes", broken_file)
    with pytest.raises(OSError, match="actual file I/O error") as file_error:
        storage._disk_bytes(file)
    assert file_error.value.errno == errno.EIO


@pytest.mark.parametrize(("kind", "number", "target_size", "expected_ok", "expected_reason"), [
    # 1e-7 in JS is "1e-7" (4 bytes), Python json.dumps is "1e-07" (5 bytes).
    ("widget", 1e-7, 16384, True, None),
    ("widget", 1e-7, 16385, False, "state_too_large"),
    # 1e-6 in JS is "0.000001" (8 bytes), Python json.dumps is "1e-06" (5 bytes).
    ("widget", 1e-6, 16384, True, None),
    ("widget", 1e-6, 16387, False, "state_too_large"),
    # 1.0 -> "1", -0.0 -> "0", 1e20 -> "100000000000000000000", 1e21 -> "1e+21".
    ("widget", 1.0, 16384, True, None),
    ("widget", -0.0, 16384, True, None),
    ("widget", 1e20, 16384, True, None),
    ("widget", 1e20, 16385, False, "state_too_large"),
    ("widget", 1e21, 16384, True, None),
    ("widget", 7, 16384, True, None),
    # Interaction pretty-JSON 32768 UTF-16 code-unit boundary.
    ("interaction", 1e-7, 32768, True, None),
    ("interaction", 1e-7, 32769, False, "invalid_state"),
    ("interaction", 1e-6, 32768, True, None),
    ("interaction", 1e-6, 32771, False, "invalid_state"),
    ("interaction", 7, 32768, True, None),
])
def test_svc010_visualization_number_json_budgets_match_js_stringify(
    tmp_path, kind, number, target_size, expected_ok, expected_reason,
):
    import shutil
    import subprocess
    from backend.api.routes_visualizations import VisualizationSave
    from backend.conversations.visualization_state import _json_text

    node = shutil.which("node")
    assert node is not None
    state = {"modelContent": {"n": number, "pad": ""}, "privateContent": None} if kind == "widget" else {"n": number, "pad": ""}
    expr = "Buffer.byteLength(JSON.stringify(v))" if kind == "widget" else "JSON.stringify(v, null, 2).length"
    base_size = int(subprocess.check_output(
        [node, "-e", f"const v = JSON.parse(process.argv[1]); process.stdout.write(String({expr}));", json.dumps(state)],
        text=True,
    ))
    pad_holder = state["modelContent"] if kind == "widget" else state
    pad_holder["pad"] = "x" * (target_size - base_size)
    wire = json.dumps(state)
    js_size = int(subprocess.check_output(
        [node, "-e", f"const v = JSON.parse(process.argv[1]); process.stdout.write(String({expr}));", wire],
        text=True,
    ))
    assert js_size == target_size
    parsed_state = json.loads(wire)
    request = VisualizationSave.model_validate({
        "thread_id": "svc010_thread",
        "host_id": "local",
        "path": "/audit/widget.html",
        "state": parsed_state,
    })
    interaction = kind == "interaction"
    serialized = _json_text(request.state, pretty=interaction)
    py_size = len(serialized.encode("utf-16-le", errors="surrogatepass")) // 2 if interaction else len(serialized.encode("utf-8"))
    assert py_size == js_size

    repository = ConversationRepository(tmp_path)
    thread = repository.create_conversation(title="Budget owner")
    store = VisualizationStateStore(repository)
    # Corrupted JSON file self-healing positive control stays intact.
    corrupt_file = store._path(thread.id)
    corrupt_file.parent.mkdir(parents=True, exist_ok=True)
    corrupt_file.write_text("{corrupt-json", encoding="utf-8")

    result = store.save(request.host_id, thread.id, request.path, request.state, interaction=interaction)
    assert result["ok"] is expected_ok
    if expected_ok:
        records = store.records(request.host_id, thread.id)
        bucket = records["interaction" if interaction else "state"]
        assert request.path in bucket
    else:
        assert result["reason"] == expected_reason


def test_svc010_rejects_non_finite_and_float64_overflow_numbers():
    for bad in (float("nan"), float("inf"), -float("inf"), 10**400):
        assert normalize_widget_state({"modelContent": bad}) == {"ok": False, "reason": "invalid_state"}
        assert normalize_interaction_state({"n": bad}) == {"ok": False, "reason": "invalid_state"}
