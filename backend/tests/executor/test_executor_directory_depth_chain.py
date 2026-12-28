"""Source walk-depth semantics and real directory consumers on local/Source peers."""
from __future__ import annotations

import json

import pytest

from backend.tests.executor.test_executor_editor_api import editor_server
from backend.tests.executor.test_executor_file_chain import accepted
from backend.tests.executor.test_executor_tool_admission import executor_host
from backend.tools.list_files import ListFilesTool
from backend.tools.search_tools import GlobFilesTool, GrepFilesTool
from backend.workspace.executor_paths import ExecutorPath
from backend.workspace.executor_service import ExecutorWorkspaceService
from backend.workspace.executor_tool_io import executor_candidate_files


@pytest.mark.asyncio
async def test_actual_walk_zero_one_two_and_read_directory_keep_source_depth_contract(executor_host, request):
    host = executor_host
    root = host.workspace / "depth-contract"
    (root / "visible/deeper").mkdir(parents=True)
    (root / ".git").mkdir()
    (root / "root.txt").write_text("root")
    (root / "visible/child.txt").write_text("child")
    (root / "visible/deeper/leaf.txt").write_text("leaf")
    (root / ".git/HEAD").write_text("owned metadata")
    filesystem = host.environments.primary().environment.filesystem
    direct = await filesystem.read_directory(root.as_uri(), sandbox=None)
    assert {entry["fileName"] for entry in direct} == {".git", "visible", "root.txt"}
    expected = {".git", "visible", "root.txt"}
    observed = {}
    for depth in (0, 1, 2):
        if depth == 1:
            expected |= {".git/HEAD", "visible/child.txt", "visible/deeper"}
        elif depth == 2:
            expected |= {"visible/deeper/leaf.txt"}
        walked = await filesystem.walk(root.as_uri(), {"maxDepth": depth, "maxDirectories": 100,
            "maxEntries": 100, "followDirectorySymlinks": False}, sandbox=None)
        assert not walked["truncated"] and not walked["errors"], walked
        paths = [ExecutorPath.parse(item["path"]).relative_to(ExecutorPath.parse(root.as_uri())).as_posix()
            for item in walked["entries"]]
        assert set(paths) == expected and len(paths) == len(expected), walked
        observed[str(depth)] = sorted(paths)
    request.node.user_properties.append(("actual_executor_walk_depth_contract", json.dumps({
        "peer": host.kind, "depth_zero_is_direct": True, "read_directory_is_direct": True, "paths": observed})))


@pytest.mark.asyncio
async def test_actual_http_tree_keeps_git_and_ordinary_descendants_beneath_requested_directory(editor_server, request):
    server = editor_server
    root = server.host.workspace / "owned-tree"
    (root / ".git/hooks").mkdir(parents=True)
    (root / ".git/HEAD").write_text("owned metadata")
    (root / "folder/deeper").mkdir(parents=True)
    (root / "folder/child.txt").write_text("child")
    (root / "folder/deeper/leaf.txt").write_text("leaf")
    (root / "ignored-only/.git").mkdir(parents=True)
    (root / "ignored-only/.git/HEAD").write_text("hidden child")
    (root / "empty").mkdir()
    (root / "top.txt").write_text("top")

    async def tree(path):
        response = await server.client.get("/api/workspace/tree", params={**server.params, "path": path})
        assert response.status_code == 200, response.text
        body = response.json()
        assert body["environment_id"] == server.params["environment_id"]
        assert body["conversation_id"] == server.params["conversation_id"]
        assert body["session_id"] == server.session.session_id
        return body

    top = await tree("owned-tree")
    assert [entry["name"] for entry in top["entries"]] == ["empty", "folder", "ignored-only", "top.txt"]
    assert {entry["path"] for entry in top["entries"]} == {
        "owned-tree/empty", "owned-tree/folder", "owned-tree/ignored-only", "owned-tree/top.txt"}
    children = {entry["name"]: entry["has_children"] for entry in top["entries"]}
    assert children["folder"] and not children["empty"] and not children["ignored-only"]
    assert all(ExecutorPath.parse(entry["path_uri"]).parent == ExecutorPath.parse(root.as_uri()) for entry in top["entries"])
    folder = await tree("owned-tree/folder")
    assert [entry["name"] for entry in folder["entries"]] == ["deeper", "child.txt"]
    assert {entry["path"] for entry in folder["entries"]} == {"owned-tree/folder/deeper", "owned-tree/folder/child.txt"}
    deep = await tree("owned-tree/folder/deeper")
    assert [entry["path"] for entry in deep["entries"]] == ["owned-tree/folder/deeper/leaf.txt"]
    request.node.user_properties.append(("actual_executor_http_tree_depth", json.dumps({
        "peer": server.host.kind, "top": [entry["path"] for entry in top["entries"]],
        "folder": [entry["path"] for entry in folder["entries"]], "leaf": deep["entries"][0]["path"],
        "original_owner_retained": True, "ignored_only_has_no_children": True})))


@pytest.mark.asyncio
async def test_actual_list_glob_grep_own_recursion_once_and_prune_ignored_subtrees(accepted, request):
    host, context = accepted
    root = host.workspace / "owned-search"
    (root / "src/deep").mkdir(parents=True)
    (root / ".git").mkdir()
    (root / "node_modules/pkg").mkdir(parents=True)
    for path in ("top.py", "src/child.py", "src/deep/leaf.py", ".git/secret.py", "node_modules/pkg/dependency.py", "ignored.py"):
        (root / path).write_text("DEPTH_NEEDLE\n")
    (root / ".gitignore").write_text("ignored.py\n")
    listing = await ListFilesTool().execute({"path": "owned-search"}, context)
    assert not listing.is_error, listing.content
    assert "src/" in listing.content.splitlines() and "src/child.py" not in listing.content
    recursive = await ListFilesTool().execute({"path": "owned-search", "recursive": True}, context)
    assert not recursive.is_error, recursive.content
    lines = recursive.content.splitlines()
    assert lines.count("src/deep/leaf.py") == 1 and len(lines) == len(set(lines)), recursive.content
    async with ExecutorWorkspaceService(context) as service:
        candidates = [path.relative_to(service.resolve("owned-search")).as_posix()
            async for path in executor_candidate_files(service, service.resolve("owned-search"))]
    expected = {".gitignore", "top.py", "src/child.py", "src/deep/leaf.py"}
    assert set(candidates) == expected and len(candidates) == len(expected), candidates
    glob = await GlobFilesTool().execute({"path": "owned-search", "pattern": "**/*.py"}, context)
    assert not glob.is_error, glob.content
    for path in expected - {".gitignore"}:
        assert glob.content.splitlines().count(f"- {path}") == 1, glob.content
    assert "secret.py" not in glob.content and "dependency.py" not in glob.content and "ignored.py" not in glob.content
    grep = await GrepFilesTool().execute({"path": "owned-search", "pattern": "DEPTH_NEEDLE", "output_mode": "files_with_matches"}, context)
    assert not grep.is_error, grep.content
    for path in expected - {".gitignore"}:
        assert grep.content.splitlines().count(path) == 1, grep.content
    assert "secret.py" not in grep.content and "dependency.py" not in grep.content and "ignored.py" not in grep.content
    request.node.user_properties.append(("actual_executor_directory_consumers", json.dumps({
        "peer": host.kind, "nonrecursive_list_is_direct": True, "recursive_list_has_no_duplicates": True,
        "search_candidates": sorted(candidates), "glob_and_grep_match_once": True})))


@pytest.mark.asyncio
async def test_audit261205_fe013_http_tree_handles_trailing_slashes_nested_paths_and_unreadable_child_dir(editor_server):
    import os
    import stat

    server = editor_server
    root = server.host.workspace / "fe013-nested"
    (root / "src/lib").mkdir(parents=True)
    (root / "README.md").write_text("root readme")
    (root / "src/lib/helper.ts").write_text("export const helper = () => 1;\n")
    restricted = root / "restricted"
    restricted.mkdir()
    (restricted / "secret.txt").write_text("hidden")

    # Trailing slash paths normalize cleanly across levels.
    top = await server.client.get("/api/workspace/tree", params={**server.params, "path": "fe013-nested/"})
    assert top.status_code == 200, top.text
    top_entries = {entry["name"]: entry for entry in top.json()["entries"]}
    assert top_entries["src"]["is_dir"] is True and top_entries["src"]["has_children"] is True
    assert top_entries["README.md"]["is_dir"] is False

    src_level = await server.client.get("/api/workspace/tree", params={**server.params, "path": "fe013-nested/src/"})
    assert src_level.status_code == 200, src_level.text
    assert [entry["path"] for entry in src_level.json()["entries"]] == ["fe013-nested/src/lib"]

    lib_level = await server.client.get("/api/workspace/tree", params={**server.params, "path": "fe013-nested/src/lib"})
    assert lib_level.status_code == 200, lib_level.text
    assert [entry["path"] for entry in lib_level.json()["entries"]] == ["fe013-nested/src/lib/helper.ts"]

    # An unreadable child directory must not break listing the parent directory,
    # while explicitly expanding the unreadable child returns HTTP 403.
    if hasattr(os, "geteuid") and os.geteuid() != 0:
        restricted.chmod(0)
        try:
            parent_resp = await server.client.get("/api/workspace/tree", params={**server.params, "path": "fe013-nested"})
            assert parent_resp.status_code == 200, parent_resp.text
            assert "src" in {entry["name"] for entry in parent_resp.json()["entries"]}

            restricted_resp = await server.client.get("/api/workspace/tree", params={**server.params, "path": "fe013-nested/restricted"})
            assert restricted_resp.status_code == 403, restricted_resp.text
        finally:
            restricted.chmod(stat.S_IRWXU)


def test_audit261205_fe013_local_workspace_service_tree_normalizes_trailing_slashes_and_reports_403(tmp_path):
    import os
    import stat

    from fastapi import HTTPException
    from backend.workspace.service import WorkspaceService

    (tmp_path / "src/lib").mkdir(parents=True)
    (tmp_path / "README.md").write_text("root")
    (tmp_path / "src/lib/helper.ts").write_text("export const x = 1;\n")
    restricted = tmp_path / "restricted"
    restricted.mkdir()
    (restricted / "hidden.txt").write_text("secret")

    service = WorkspaceService(get_workspace_root=lambda: tmp_path)
    root_listing = service.list_tree(".")
    by_name = {entry.name: entry for entry in root_listing.entries}
    assert by_name["src"].is_dir and by_name["src"].has_children
    assert by_name["README.md"].path == "README.md"

    src_listing = service.list_tree("src/")
    assert [entry.path for entry in src_listing.entries] == ["src/lib"]

    lib_listing = service.list_tree("./src/lib/")
    assert [entry.path for entry in lib_listing.entries] == ["src/lib/helper.ts"]

    if hasattr(os, "geteuid") and os.geteuid() != 0:
        restricted.chmod(0)
        try:
            parent_listing = service.list_tree(".")
            assert "src" in {entry.name for entry in parent_listing.entries}
            with pytest.raises(HTTPException) as exc_info:
                service.list_tree("restricted")
            assert exc_info.value.status_code == 403
        finally:
            restricted.chmod(stat.S_IRWXU)

