from __future__ import annotations

import asyncio
from concurrent.futures import ThreadPoolExecutor
import os
from pathlib import Path
import subprocess
import threading

from fastapi import FastAPI
from fastapi.testclient import TestClient
from httpx import ASGITransport, AsyncClient
import pytest

from backend.services.workspace_api_service import search_workspace_directories
from backend.workspace.api import create_workspace_router
from backend.workspace.file_watcher import WorkspaceFileWatcher
from backend.workspace.fuzzy_search import FuzzySearchEngine, get_global_fuzzy_search
from backend.workspace.service import WorkspaceService


def test_concurrent_refreshes_publish_complete_independent_results(tmp_path, monkeypatch):
    for name in ("alpha.txt", "beta.txt"):
        (tmp_path / name).write_text("fixture", encoding="utf-8")
    engine = FuzzySearchEngine(tmp_path)
    scandir = os.scandir
    barrier = threading.Barrier(2)

    def synchronized(path):
        if Path(path) == tmp_path:
            barrier.wait(timeout=5)
        return scandir(path)

    with monkeypatch.context() as context:
        context.setattr(os, "scandir", synchronized)
        with ThreadPoolExecutor(max_workers=2) as pool:
            batches = list(pool.map(lambda _: engine.search(".txt"), range(2)))

    for matches in [*batches, engine.search(".txt")]:
        assert sorted(match.path.name for match in matches) == ["alpha.txt", "beta.txt"]


def test_invalidation_during_scan_is_not_lost(tmp_path, monkeypatch):
    (tmp_path / "existing.txt").write_text("fixture", encoding="utf-8")
    engine = FuzzySearchEngine(tmp_path)
    scandir = os.scandir
    captured = False

    class ScanSnapshot:
        def __init__(self, entries):
            self.entries = iter(entries)

        def __enter__(self):
            return self

        def __exit__(self, *args):
            pass

        def __iter__(self):
            return self

        def __next__(self):
            return next(self.entries)

    def invalidating_scan(path):
        nonlocal captured
        with scandir(path) as entries:
            snapshot = list(entries)
        if Path(path) == tmp_path and not captured:
            captured = True
            engine.invalidate_cache()
            (tmp_path / "created.txt").write_text("created during scan", encoding="utf-8")
        return ScanSnapshot(snapshot)

    with monkeypatch.context() as context:
        context.setattr(os, "scandir", invalidating_scan)
        assert engine.search("existing")
    assert [match.path.name for match in engine.search("created")] == ["created.txt"]


def test_fuzzy_scan_resolves_application_roots_once_without_exposing_state(tmp_path, monkeypatch):
    import backend.workspace.fuzzy_search as fuzzy

    state_root = tmp_path / "application-state"
    for relative in ("data/project.py", "src/source.py", "application-state/internal.py"):
        path = tmp_path / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("fixture", encoding="utf-8")
    scans = []

    def roots():
        scans.append(state_root)
        return (state_root,)

    monkeypatch.setattr(fuzzy, "application_state_roots", roots)
    engine = FuzzySearchEngine(tmp_path)
    assert {match.path.relative_to(tmp_path).as_posix() for match in engine.search(".py")} == {
        "data/project.py", "src/source.py",
    }
    engine.search("source")
    assert len(scans) == 2
    engine.invalidate_cache()
    engine.search("source")
    assert len(scans) == 3


def test_fuzzy_search_checks_ranked_targets_until_the_requested_allowed_results_are_full(tmp_path, monkeypatch):
    import backend.workspace.fuzzy_search as fuzzy

    for number in range(1000):
        (tmp_path / f"source_{number:04d}.py").write_text("fixture", encoding="utf-8")
    checked = []
    protected = fuzzy.is_protected_write_path

    def recorded(path, **kwargs):
        checked.append(path.name)
        return protected(path, **kwargs)

    monkeypatch.setattr(fuzzy, "is_protected_write_path", recorded)
    engine = FuzzySearchEngine(tmp_path)
    matches = engine.search("source", max_results=20, is_allowed=lambda path: path.name >= "source_0003.py")
    assert [match.path.name for match in matches] == [f"source_{number:04d}.py" for number in range(3, 23)]
    assert checked == [f"source_{number:04d}.py" for number in range(23)]


def test_fuzzy_search_rechecks_live_protected_targets_after_the_index_was_built(tmp_path, monkeypatch):
    import backend.config as config

    workspace = tmp_path / "workspace"
    state_root = tmp_path / "application-state"
    workspace.mkdir()
    state_root.mkdir()
    folder = workspace / "source"
    folder.mkdir()
    original = folder / "document.py"
    original.write_text("public fixture", encoding="utf-8")
    (state_root / "document.py").write_text("private fixture", encoding="utf-8")
    monkeypatch.setattr(config, "DATA_ROOT", state_root)
    engine = FuzzySearchEngine(workspace)
    assert [match.path for match in engine.search("document")] == [original]
    original.unlink()
    folder.rmdir()
    if os.name == "nt":
        subprocess.run(["cmd", "/c", "mklink", "/J", str(folder), str(state_root)], check=True, capture_output=True)
    else:
        folder.symlink_to(state_root, target_is_directory=True)
    assert engine.search("document") == []


def test_fuzzy_scan_resolves_a_directory_replaced_by_a_protected_junction(tmp_path, monkeypatch):
    import backend.config as config

    workspace = tmp_path / "workspace"
    state_root = tmp_path / "application-state"
    workspace.mkdir()
    state_root.mkdir()
    admitted = workspace / "admitted"
    admitted.mkdir()
    (state_root / "private-state.py").write_text("private fixture", encoding="utf-8")
    monkeypatch.setattr(config, "DATA_ROOT", state_root)
    scandir = os.scandir
    replaced = False

    def replace_before_enumeration(path):
        nonlocal replaced
        if Path(path) == admitted and not replaced:
            admitted.rmdir()
            if os.name == "nt":
                subprocess.run(["cmd", "/c", "mklink", "/J", str(admitted), str(state_root)], check=True, capture_output=True)
            else:
                admitted.symlink_to(state_root, target_is_directory=True)
            replaced = True
        return scandir(path)

    with monkeypatch.context() as context:
        context.setattr(os, "scandir", replace_before_enumeration)
        assert FuzzySearchEngine(workspace).search("private-state") == []
    assert replaced
    assert FuzzySearchEngine(workspace).search("private-state") == []


@pytest.mark.parametrize("kind", ["file", "folder"])
def test_search_prunes_ignored_trees_and_applies_nested_ignore_rules(tmp_path, monkeypatch, kind):
    for name in ("node_modules/package", "generated/deep", "src/private", "src/public"):
        (tmp_path / name).mkdir(parents=True)
    (tmp_path / ".gitignore").write_text("generated/\n*.tmp\n", encoding="utf-8")
    (tmp_path / "src/.gitignore").write_text("private/\n!keep.tmp\n", encoding="utf-8")
    for name in ("src/keep.tmp", "src/drop.tmp", "src/public/code.py", "src/private/hidden.py"):
        (tmp_path / name).write_text("fixture", encoding="utf-8")
    visited = []
    scandir = os.scandir

    def counted(path):
        visited.append(Path(path).relative_to(tmp_path).as_posix())
        return scandir(path)

    with monkeypatch.context() as context:
        context.setattr(os, "scandir", counted)
        if kind == "file":
            paths = {match.path.relative_to(tmp_path).as_posix() for match in FuzzySearchEngine(tmp_path).search("src")}
            assert paths == {"src/keep.tmp", "src/public/code.py"}
        else:
            assert {item["path"] for item in search_workspace_directories(tmp_path, "src", 20)} == {"src", "src/public"}
    assert set(visited) == {".", "src", "src/public"}


def test_directory_queries_match_characters_in_order_and_with_multiplicity(tmp_path):
    for name in ("cab", "a_b_c", "ab"):
        (tmp_path / name).mkdir()
    assert [item["path"] for item in search_workspace_directories(tmp_path, "abc", 20)] == ["a_b_c"]
    assert search_workspace_directories(tmp_path, "aa", 20) == []


@pytest.mark.parametrize("directory", [".", "nested"])
def test_directory_read_failures_are_not_reported_as_no_matches(tmp_path, monkeypatch, directory):
    (tmp_path / "nested").mkdir()
    scandir = os.scandir

    def denied(path):
        if Path(path) == tmp_path / directory:
            raise PermissionError("fixture directory read denied")
        return scandir(path)

    monkeypatch.setattr(os, "scandir", denied)
    with pytest.raises(PermissionError, match="fixture directory read denied"):
        FuzzySearchEngine(tmp_path).search("example")


@pytest.mark.parametrize("kind", ["file", "folder", "all"])
def test_search_api_returns_read_error_details(tmp_path, monkeypatch, kind):
    monkeypatch.setattr("backend.workspace.trust.is_workspace_trusted", lambda root: True)
    scandir = os.scandir

    def denied(path):
        if Path(path) == tmp_path:
            raise PermissionError("fixture directory read denied")
        return scandir(path)

    monkeypatch.setattr(os, "scandir", denied)
    app = FastAPI()
    app.include_router(create_workspace_router())
    with TestClient(app) as client:
        response = client.get("/api/workspace/search", params={"workspace_root": str(tmp_path), "query": "file", "kind": kind})
    assert response.status_code == 500
    assert "fixture directory read denied" in response.json()["detail"]


def test_search_does_not_cross_directory_links(tmp_path):
    root = tmp_path / "workspace"
    outside = tmp_path / "outside"
    root.mkdir()
    outside.mkdir()
    (outside / "external.txt").write_text("owned fixture", encoding="utf-8")
    link = root / "external-link"
    if os.name == "nt":
        subprocess.run(["cmd", "/c", "mklink", "/J", str(link), str(outside)], check=True, capture_output=True)
    else:
        link.symlink_to(outside, target_is_directory=True)
    assert FuzzySearchEngine(root).search("external") == []
    assert search_workspace_directories(root, "external", 20) == []


@pytest.mark.parametrize("name,query,indices", [("İx", "x", [1]), ("İx", "İx", [0, 1]), ("ΟΣ", "ΟΣ", [0, 1])])
def test_unicode_case_matching_preserves_original_character_indices(tmp_path, name, query, indices):
    (tmp_path / name).write_text("fixture", encoding="utf-8")
    matches = FuzzySearchEngine(tmp_path).search(query)
    assert len(matches) == 1
    assert matches[0].matched_indices == indices


@pytest.mark.parametrize("name,query,indices", [
    ("İaİ", "i\u0307i", [0, 2]),
    ("İaİ", "aİ", [1, 2]),
    ("aXbX", "xx", [1, 3]),
    ("目录/工具.ts", "目具", [0, 4]),
])
def test_subsequence_positions_use_distinct_characters_in_the_original_path(tmp_path, name, query, indices):
    file = tmp_path / name
    file.parent.mkdir(parents=True, exist_ok=True)
    file.write_text("fixture", encoding="utf-8")
    engine = FuzzySearchEngine(tmp_path)
    assert [match.matched_indices for match in engine.search(query)] == [indices]
    assert engine.search(query * 3) == []


def test_cached_test_filter_uses_only_workspace_relative_names(tmp_path):
    root = tmp_path / "Tests"
    production = ["src/example.py", "contest/example.py", "example.py"]
    tests = [
        "src/TEST/example.py", "pkg/__TeStS__/example.py", "src/example.SPEC.ts",
        "src/TEST_example.py", "src/example_test.py", "src/example.test.ts",
    ]
    for name in production + tests:
        file = root / name
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text("fixture", encoding="utf-8")

    engine = FuzzySearchEngine(root)
    engine.warm_cache()
    for include_tests in (False, True, False):
        results = engine.search("example", include_tests=include_tests)
        expected = production + tests if include_tests else production
        assert {match.path for match in results} == {root / name for name in expected}


def test_test_file_filter_includes_top_level_test_directories(tmp_path):
    (tmp_path / "tests").mkdir()
    (tmp_path / "tests/example.py").write_text("fixture", encoding="utf-8")
    (tmp_path / "example.py").write_text("fixture", encoding="utf-8")
    engine = FuzzySearchEngine(tmp_path)
    assert [match.path for match in engine.search("example", include_tests=False)] == [tmp_path / "example.py"]
    assert [match.path for match in engine.search("example", include_tests=True)] == [tmp_path / "example.py", tmp_path / "tests/example.py"]


@pytest.mark.asyncio
async def test_workspace_file_search_does_not_scan_on_the_event_loop(tmp_path, monkeypatch):
    monkeypatch.setattr("backend.workspace.trust.is_workspace_trusted", lambda root: root == tmp_path)
    app = FastAPI()
    app.include_router(create_workspace_router())
    (tmp_path / "example.py").write_text("fixture", encoding="utf-8")
    loop_thread = threading.get_ident()
    scan_threads = []
    scandir = os.scandir

    def recorded(path):
        if path == tmp_path:
            scan_threads.append(threading.get_ident())
        return scandir(path)

    monkeypatch.setattr(os, "scandir", recorded)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        response = await client.get("/api/workspace/search", params={"workspace_root": str(tmp_path), "query": "example"})
    assert response.status_code == 200
    assert [item["path"] for item in response.json()["results"]] == ["example.py"]
    assert scan_threads and loop_thread not in scan_threads


@pytest.mark.asyncio
async def test_app_server_search_session_preserves_ranking_indices_and_stop(tmp_path):
    from backend.app_server.protocol import INVALID_PARAMS
    from backend.tests.app_server.test_app_server_fork_lineage import _server

    root = tmp_path / "project"
    for name in ("src/İx.ts", "src/Tests/İx.ts"):
        target = root / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text("fixture", encoding="utf-8")

    async with _server(tmp_path) as rpc:
        roots = {"roots": [str(root)]}
        session = {"sessionId": "workspace-filter"}
        direct = await rpc.rpc(2, "fuzzyFileSearch", {**roots, "query": "ix"})
        assert [(item["path"], item["indices"]) for item in direct["files"]] == [
            ("src/İx.ts", [4, 5]), ("src/Tests/İx.ts", [10, 11]),
        ]
        await rpc.rpc(3, "fuzzyFileSearch/sessionStart", {**session, **roots})
        await rpc.rpc(4, "fuzzyFileSearch/sessionUpdate", {**session, "query": "ix"})
        updated = await rpc.wait_for_notification("fuzzyFileSearch/sessionUpdated")
        assert updated["params"] == {**session, "query": "ix", "files": direct["files"]}
        completed = await rpc.wait_for_notification("fuzzyFileSearch/sessionCompleted")
        assert completed["params"] == session
        await rpc.rpc(5, "fuzzyFileSearch/sessionStop", session)
        stopped = await rpc.rpc_raw(6, "fuzzyFileSearch/sessionUpdate", {**session, "query": "ix"})
        assert stopped["error"]["code"] == INVALID_PARAMS


def test_watcher_invalidates_ignore_rules_before_notifying_consumers(tmp_path):
    (tmp_path / "example.py").write_text("fixture", encoding="utf-8")
    ignore = tmp_path / ".gitignore"
    ignore.write_text("", encoding="utf-8")
    engine = get_global_fuzzy_search(tmp_path)
    assert engine.search("example")
    ignore.write_text("example.py\n", encoding="utf-8")
    observed = []

    async def exercise():
        watcher = WorkspaceFileWatcher(tmp_path, lambda *_: observed.append(engine.search("example")), stability_threshold=0)
        await watcher._debounced_change(ignore, "modified")
        await asyncio.gather(*watcher._debounce_tasks.values())

    asyncio.run(exercise())
    assert observed == [[]]


def test_editor_ignore_rule_save_invalidates_search_immediately(tmp_path):
    (tmp_path / "example.py").write_text("fixture", encoding="utf-8")
    (tmp_path / ".gitignore").write_text("", encoding="utf-8")
    service = WorkspaceService(get_workspace_root=lambda: tmp_path)
    engine = get_global_fuzzy_search(tmp_path)
    assert engine.search("example")
    service.compare_and_write_file(".gitignore", service.content_hash(""), "example.py\n")
    assert engine.search("example") == []
