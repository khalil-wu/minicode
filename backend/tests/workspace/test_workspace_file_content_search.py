"""Native matching lines, original process lifetime and actual local/Source HTTP."""
from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
from dataclasses import replace
import hashlib
import io
import json
from pathlib import Path
import shutil
import subprocess
import tarfile
from types import SimpleNamespace

import pytest
import pytest_asyncio
from pydantic import ValidationError

from backend.environments.errors import ExecutorProtocolError
from backend.environments.process import ProcessOutputChunk, ProcessRead
from backend.sandbox.policy import (FileSystemAccessMode, FileSystemPath, FileSystemSandboxEntry,
    FileSystemSandboxPolicy, FileSystemSpecialPath, PermissionProfile)
from backend.services.workspace_api_service import capture_workspace_execution
from backend.tests.executor.test_executor_editor_api import editor_server, executor_host
from backend.workspace.executor_local import LocalExecutionEnvironmentBackend
from backend.workspace.executor_paths import ExecutorPath
from backend.workspace.file_content_search import (FileSearchHost, WorkspaceFileContentSearchRequest, _RgData,
    _matching_lines, file_search_line, resolve_file_search_roots, split_file_search_masks, stream_file_content_search)
from backend.workspace.file_search_ripgrep import (RIPGREP_RELEASE, RemoteRipgrep, ripgrep_archive_binary,
    verify_ripgrep_payload)
from backend.workspace.service import WorkspaceService


@pytest.fixture(autouse=True)
def no_file_search_download(monkeypatch):
    async def rejected_download(*_args, **_kwargs):
        raise AssertionError("File search tests use an installed executable or controlled bytes; downloads are forbidden")
    monkeypatch.setattr(RemoteRipgrep, "_download", rejected_download)


@pytest_asyncio.fixture
async def file_search_server(editor_server, monkeypatch):
    server = editor_server
    if shutil.which("rg") is None:
        pytest.skip("requires the installed ripgrep runtime")
    if server.host.environments.primary().peer_info["platformOs"] == "windows":
        pytest.skip("POSIX fixtures; the native remote Windows error is verified separately")
    server.search_starts, server.search_processes = [], []
    process_api = server.host.environments.primary().environment.process
    original_start = process_api.start

    async def observed_start(argv, cwd, **kwargs):
        process = await original_start(argv, cwd, **kwargs)
        server.search_starts.append((argv, cwd, kwargs))
        server.search_processes.append(process)
        return process

    monkeypatch.setattr(process_api, "start", observed_start)
    yield server
    assert all(process.closed for process in server.search_processes)


async def disk_search(server, roots, query="needle", file_mask="", priority_folders=None):
    response = await server.client.post("/api/workspace/browser-file-content-search", params=server.params,
        json={"hostId": server.params["environment_id"], "roots": roots, "query": query,
            "fileMask": file_mask, "priorityFolders": priority_folders})
    assert response.status_code == 200, response.text
    assert response.headers["content-type"].startswith("application/x-ndjson")
    assert response.headers["cache-control"] == "no-cache"
    return [json.loads(line) for line in response.text.splitlines()]


@pytest.mark.asyncio
async def test_actual_http_smart_case_fixed_strings_hidden_files_masks_and_utf16(file_search_server):
    server, root = file_search_server, file_search_server.host.workspace
    (root / "src").mkdir()
    (root / ".hidden").mkdir()
    subprocess.run(["git", "init", "--initial-branch=main", str(root)], check=True,
        capture_output=True)
    (root / "node_modules").mkdir()
    (root / "src/main.ts").write_bytes("😀 NeedLE foo foo\r\nneedle(a) Needle\r\n".encode())
    for path in ("src/main.test.ts", ".hidden/visible.ts", "dotignored.ts", "vcsignored.ts", "node_modules/large.ts"):
        (root / path).write_text("needle\n", encoding="utf-8")
    (root / ".ignore").write_text("dotignored.ts\n", encoding="utf-8")
    (root / ".gitignore").write_text("vcsignored.ts\n", encoding="utf-8")
    lower = await disk_search(server, [root.as_uri()], file_mask="*.ts, !*.test.ts")
    assert lower[-1] == {"type": "done", "limited": False}, lower
    matches = [event["match"] for event in lower[:-1]]
    # Native uE forwards positive --glob masks, which override VCS ignore rules.
    assert {(match["relativePath"], match["line"]) for match in matches} == {
        ("src/main.ts", 1), ("src/main.ts", 2), (".hidden/visible.ts", 1), ("dotignored.ts", 1),
        ("vcsignored.ts", 1)}
    unmasked = await disk_search(server, [root.as_uri()])
    assert unmasked[-1] == {"type": "done", "limited": False}, unmasked
    unmasked_paths = {event["match"]["relativePath"] for event in unmasked[:-1]}
    assert "vcsignored.ts" not in unmasked_paths
    assert "dotignored.ts" in unmasked_paths and ".hidden/visible.ts" in unmasked_paths
    first = next(match for match in matches if match["relativePath"] == "src/main.ts" and match["line"] == 1)
    assert first["column"] == 4 and first["matchRanges"] == [{"start": 3, "end": 9}]
    assert first["path"] == (root / "src/main.ts").as_uri()
    assert first["preview"] == "😀 NeedLE foo foo" and "\r" not in first["preview"]
    upper = await disk_search(server, [root.as_uri()], query="NeedLE", file_mask="*.ts")
    assert [(event["match"]["relativePath"], event["match"]["line"]) for event in upper[:-1]] == [("src/main.ts", 1)]
    literal = await disk_search(server, [root.as_uri()], query="needle(a)", file_mask="*.ts")
    assert len(literal) == 2 and literal[0]["match"]["preview"] == "needle(a) Needle"
    assert literal[0]["match"]["matchRanges"] == [{"start": 0, "end": 9}]
    assert all(kwargs["sandbox"] is None for _, _, kwargs in server.search_starts)
    assert all("buffers" not in event for event in lower)
    assert (root / "src/main.ts").read_bytes() == "😀 NeedLE foo foo\r\nneedle(a) Needle\r\n".encode()


@pytest.mark.asyncio
async def test_actual_http_priorities_run_first_and_limit_is_100_lines_across_roots(file_search_server):
    server, root = file_search_server, file_search_server.host.workspace
    (root / "ordinary").mkdir()
    (root / "reviewed").mkdir()
    (root / "ordinary/many.txt").write_text("needle needle\n" * 110, encoding="utf-8")
    (root / "reviewed/changed.ts").write_text("needle reviewed\n", encoding="utf-8")
    second = root.parent / "second-search-root"
    second.mkdir()
    (second / "later.txt").write_text("needle later\n", encoding="utf-8")
    events = await disk_search(server, [root.as_uri(), second.as_uri()], priority_folders=[(root / "reviewed").as_uri()])
    assert events[-1] == {"type": "done", "limited": True}, events[-1]
    matches = [event["match"] for event in events[:-1]]
    assert len(matches) == 100
    assert matches[0]["relativePath"] == "reviewed/changed.ts"
    assert sum(len(match["matchRanges"]) for match in matches) == 199
    assert {match["root"] for match in matches} == {root.as_uri()}
    runs = [(argv, cwd) for argv, cwd, _ in server.search_starts if "--json" in argv]
    assert len(runs) == 2 and all(cwd == root.as_uri() for _, cwd in runs)
    assert "!/ordinary" in runs[0][0] and "!/reviewed" in runs[1][0]


@pytest.mark.asyncio
async def test_actual_http_outside_directory_search_preview_raw_tree_keep_owner_and_read_scope(file_search_server, monkeypatch):
    server = file_search_server
    outside = server.host.workspace.parent / "outside 用户 #%"
    outside.mkdir()
    (outside / ".hidden").mkdir()
    filename, contents = "a # %.md", "needle saved bytes\r\n"
    (outside / filename).write_bytes(contents.encode())
    selected = await server.client.get("/api/workspace/browser-file-search-directory",
        params={**server.params, "path": str(outside)})
    assert selected.status_code == 200, selected.text
    directory = selected.json()
    assert directory["directoryPath"] == str(outside) and directory["pathUri"] == outside.as_uri()
    assert directory["parentPath"] == str(outside.parent)
    assert {entry["name"] for entry in directory["entries"]} == {".hidden"}
    events = await disk_search(server, [directory["pathUri"]])
    assert events[-1] == {"type": "done", "limited": False}, events
    assert events[0]["match"]["path"] == (outside / filename).as_uri()
    browser = {"session_id": server.params["session_id"], "conversation_id": server.params["conversation_id"],
        "environment_id": server.params["environment_id"], "execution_cwd": server.params["workspace_root"],
        "browser_root": outside.as_uri()}
    tree = await server.client.get("/api/workspace/browser-tree", params={**browser, "path": "."})
    assert tree.status_code == 200, tree.text
    assert filename in {entry["name"] for entry in tree.json()["entries"]}
    preview = await server.client.get("/api/workspace/browser-preview", params={**browser, "path": filename})
    assert preview.status_code == 200 and preview.json()["content"] == contents, preview.text
    assert preview.json()["path_uri"] == (outside / filename).as_uri()
    raw = await server.client.get("/api/workspace/browser-raw", params={**browser, "path": filename})
    assert raw.status_code == 200 and raw.content == contents.encode(), raw.text
    async with capture_workspace_execution(server.session, server.params["conversation_id"]) as original:
        original_cwd = original.permission.environment_scope.cwd_uri
        assert original_cwd == server.host.workspace.as_uri()
    captured_scopes = []

    @asynccontextmanager
    async def deny_selected_read(*args, **kwargs):
        async with capture_workspace_execution(*args, **kwargs) as context:
            policy = FileSystemSandboxPolicy.restricted([
                FileSystemSandboxEntry(FileSystemPath.special(FileSystemSpecialPath.ROOT), FileSystemAccessMode.READ),
                FileSystemSandboxEntry(FileSystemPath("path", outside.as_uri()), FileSystemAccessMode.DENY),
            ])
            scope = replace(context.permission.environment_scope, permission_profile=PermissionProfile.managed(policy))
            captured_scopes.append(scope)
            yield replace(context, permission=replace(context.permission, environment_scope=scope))

    monkeypatch.setattr("backend.services.workspace_api_service.capture_workspace_execution", deny_selected_read)
    denied = await server.client.get("/api/workspace/browser-file-search-directory", params={**server.params, "path": str(outside)})
    assert denied.status_code == 403, denied.text
    for endpoint in ("browser-preview", "browser-raw"):
        denied = await server.client.get(f"/api/workspace/{endpoint}", params={**browser, "path": filename})
        assert denied.status_code == 403, denied.text
    assert all(scope.cwd_uri == original_cwd and not scope.resolve_access(outside.as_uri()).can_read for scope in captured_scopes)
    assert (outside / filename).read_bytes() == contents.encode()
    assert (server.view / "same.txt").read_text() == "controller must remain untouched\n"
    stored = server.session.conversation_repo.get_conversation_summary(server.params["conversation_id"])
    assert stored.execution_cwd == server.params["workspace_root"]


@pytest.mark.asyncio
async def test_actual_http_disconnect_closes_the_same_captured_search_process(file_search_server, monkeypatch):
    server, root = file_search_server, file_search_server.host.workspace
    (root / "many.txt").write_text("needle\n" * 1000, encoding="utf-8")
    entered, closed, release = asyncio.Event(), asyncio.Event(), asyncio.Event()
    original_start = FileSearchHost.start
    captured = []

    async def blocked_original_read(host, args, cwd):
        process = await original_start(host, args, cwd)
        if "--json" in args:
            captured.append((host.environment, process, cwd.uri))
            read, close = process.read, process.aclose

            async def blocked_read(**kwargs):
                result = await read(**kwargs)
                entered.set()
                await release.wait()
                return result

            async def observed_close():
                receipt = await close()
                assert receipt["closed"] and not receipt.get("failure") and not receipt.get("cleanup_failure")
                closed.set()
                return receipt

            monkeypatch.setattr(process, "read", blocked_read)
            monkeypatch.setattr(process, "aclose", observed_close)
        return process

    monkeypatch.setattr(FileSearchHost, "start", blocked_original_read)

    async def consume():
        async with server.client.stream("POST", "/api/workspace/browser-file-content-search", params=server.params,
            json={"hostId": server.params["environment_id"], "roots": [root.as_uri()], "query": "needle", "fileMask": ""}) as response:
            assert response.status_code == 200
            async for _line in response.aiter_lines():
                pass

    request = asyncio.create_task(consume())
    try:
        await asyncio.wait_for(entered.wait(), 10)
        request.cancel()
        with pytest.raises(asyncio.CancelledError):
            await request
        await asyncio.wait_for(closed.wait(), 10)
        assert len(captured) == 1
        environment, process, cwd = captured[0]
        assert environment is server.host.environments.primary().environment and cwd == root.as_uri()
        assert process.closed
    finally:
        release.set()
        request.cancel()
        await asyncio.gather(request, return_exceptions=True)


def test_native_request_uses_utf16_bounds_and_single_lines():
    valid = {"hostId": "original", "roots": ["/root"], "query": "😀" * 128, "fileMask": "*.ts"}
    assert WorkspaceFileContentSearchRequest(**valid).query == valid["query"]
    for change in ({"query": "😀" * 129}, {"query": "a\nb"}, {"fileMask": "a\0b"}, {"roots": []},
            {"roots": ["/root"] * 21}, {"priorityFolders": ["/root"] * 21}, {"priorityFolders": ["x" * 4097]}):
        with pytest.raises(ValidationError):
            WorkspaceFileContentSearchRequest(**{**valid, **change})
    assert split_file_search_masks("*.{ts,tsx}, !*.test.ts, [ab,cd]*.py") == ["*.{ts,tsx}", "!*.test.ts", "[ab,cd]*.py"]
    assert split_file_search_masks("*.{ts,tsx") is None
    assert split_file_search_masks("*.ts, trailing\\") is None


def rg_event(text="😀 needle\r\n", path="spaces # %.ts", line=2, query="needle"):
    encoded, term = text.encode(), query.encode()
    ranges, offset = [], 0
    while (index := encoded.find(term, offset)) != -1:
        ranges.append({"start": index, "end": index + len(term)})
        offset = index + len(term)
    return {"type": "match", "data": {"path": {"text": path}, "lines": {"text": text}, "line_number": line, "submatches": ranges}}


def test_preview_is_well_formed_utf16_clipped_around_the_first_match_and_caps_highlights():
    root = ExecutorPath.parse("file:///original/root")
    first = file_search_line(_RgData.model_validate(rg_event()["data"]), root, root.uri)
    assert first["path"] == "file:///original/root/spaces%20%23%20%25.ts" and first["column"] == 4
    assert first["preview"] == "😀 needle" and first["matchRanges"] == [{"start": 3, "end": 9}]
    long = "😀" * 300 + "needle " + "😀" * 300
    preview = file_search_line(_RgData.model_validate(rg_event(long)["data"]), root, root.uri)
    assert preview["column"] == 601
    assert preview["preview"].startswith("…") and preview["preview"].endswith("…")
    units = preview["preview"].encode("utf-16-le")
    assert len(units) // 2 <= 512
    selected = preview["matchRanges"][0]
    assert units[selected["start"] * 2:selected["end"] * 2].decode("utf-16-le") == "needle"
    assert preview["preview"].encode("utf-8")
    many = file_search_line(_RgData.model_validate(rg_event("needle " * 40)["data"]), root, root.native)
    assert len(many["matchRanges"]) == 32 and many["path"] == "/original/root/spaces # %.ts"


class RecordedProcess:
    def __init__(self, reads, receipt=None):
        self.reads, self.receipt = list(reads), receipt or {"closed": True}
        self.terminated = self.close_count = 0

    async def read(self, **_kwargs):
        return self.reads.pop(0)

    async def terminate(self):
        self.terminated += 1
        return True

    async def aclose(self):
        self.close_count += 1
        return self.receipt


def recorded_host(process):
    starts = []

    async def start(args, cwd, **kwargs):
        starts.append((args, cwd, kwargs))
        return process

    host = FileSearchHost(SimpleNamespace(process=SimpleNamespace(start=start)), ExecutorPath.parse("file:///original"),
        "macos", True, {"original-fs": True}, {"original-process": True}, {"set": {"ORIGINAL": "kept"}})
    return host, starts


@pytest.mark.asyncio
async def test_line_reader_reassembles_utf8_skips_nonmatch_events_and_stops_at_matching_line_limit():
    payload = (json.dumps({"type": "begin", "data": {}}, ensure_ascii=False) + "\n"
        + json.dumps(rg_event("😀 needle needle\n"), ensure_ascii=False) + "\n"
        + json.dumps(rg_event("needle\n", line=3), ensure_ascii=False) + "\n").encode()
    reads = [ProcessRead((ProcessOutputChunk(index + 1, "stdout", payload[offset:offset + 3]),), index + 2, False, None, False, None)
        for index, offset in enumerate(range(0, len(payload), 3))]
    process = RecordedProcess(reads)
    host, starts = recorded_host(process)
    root = host.resolve("/selected")
    matches = [match async for match in _matching_lines(host, ["/runtime/rg"], root, root.uri, 2)]
    assert len(matches) == 2 and len(matches[0]["matchRanges"]) == 2
    assert process.terminated == 1 and process.close_count == 1
    assert starts == [(["/runtime/rg"], root.uri, {"sandbox": host.process_sandbox, "env_policy": host.env_policy})]


@pytest.mark.asyncio
async def test_incomplete_glob_fails_without_a_process_and_cleanup_failure_remains_an_error(tmp_path, monkeypatch, caplog):
    process = RecordedProcess([ProcessRead((ProcessOutputChunk(1, "stdout", (json.dumps(rg_event()) + "\n").encode()),),
        2, True, 0, True, None)], receipt={"closed": False, "cleanup_failure": "original owned closure failed"})
    host, starts = recorded_host(process)

    async def capture(_cls, _service):
        return host

    monkeypatch.setattr(FileSearchHost, "capture", classmethod(capture))
    monkeypatch.setattr("backend.workspace.file_content_search.shutil.which", lambda _name: "/runtime/rg")
    service = WorkspaceService(get_workspace_root=lambda: tmp_path)
    roots = [host.resolve("/selected")]
    request = WorkspaceFileContentSearchRequest(hostId="original", roots=["/selected"], query="needle", fileMask="*.{ts")
    invalid = [event async for event in stream_file_content_search(service, request, roots, RemoteRipgrep())]
    assert invalid == [{"type": "error", "code": "invalid-file-mask"}] and not starts
    request.fileMask = "*.ts"
    failed = [event async for event in stream_file_content_search(service, request, roots, RemoteRipgrep())]
    assert [event["type"] for event in failed] == ["match", "error"] and failed[-1]["code"] == "search-failed"
    assert "original owned closure failed" in caplog.text and process.close_count == 1
    with pytest.raises(ExecutorProtocolError, match="original owned closure failed"):
        await host.close_process(process)


@pytest.mark.asyncio
async def test_ownerless_local_search_resolves_selected_roots_without_changing_execution_cwd(tmp_path, monkeypatch):
    from fastapi import HTTPException

    original = tmp_path / "original"
    selected = original / "selected"
    outside = tmp_path / "outside"
    original.mkdir(); selected.mkdir(); outside.mkdir()
    monkeypatch.setattr("backend.workspace.file_content_search.is_workspace_trusted", lambda _root: True)
    service = WorkspaceService(get_workspace_root=lambda: original)
    roots = await resolve_file_search_roots(service, [str(selected)])
    assert roots[0].uri == selected.as_uri()
    assert service.workspace_root_path() == original
    with pytest.raises(HTTPException) as exc_info:
        await resolve_file_search_roots(service, [str(outside)])
    assert exc_info.value.status_code == 403


@pytest.mark.asyncio
async def test_remote_windows_emits_the_native_error_before_process_launch(tmp_path, monkeypatch):
    process = RecordedProcess([])
    host, starts = recorded_host(process)
    host.is_local, host.platform_os = False, "windows"

    async def capture(_cls, _service):
        return host

    monkeypatch.setattr(FileSearchHost, "capture", classmethod(capture))
    request = WorkspaceFileContentSearchRequest(hostId="source", roots=["C:/selected"], query="needle", fileMask="")
    values = [event async for event in stream_file_content_search(WorkspaceService(get_workspace_root=lambda: tmp_path),
        request, [ExecutorPath.parse("file:///C:/selected")], RemoteRipgrep())]
    assert values == [{"type": "error", "code": "unsupported-host"}] and not starts


def test_pinned_download_and_archive_verify_exact_bytes_and_reject_nonregular_executables():
    binary, target = b"owned fixture executable", "owned-test-target"
    runtime = {"target": target, "binary_size": len(binary), "binary_sha256": hashlib.sha256(binary).hexdigest()}
    for symlink in (False, True):
        payload = io.BytesIO()
        with tarfile.open(fileobj=payload, mode="w:gz") as archive:
            member = tarfile.TarInfo(f"ripgrep-{RIPGREP_RELEASE}-{target}/rg")
            member.size = len(binary)
            if symlink:
                member.type, member.linkname = tarfile.SYMTYPE, "/unrelated/rg"
                archive.addfile(member)
            else:
                archive.addfile(member, io.BytesIO(binary))
        contents = payload.getvalue()
        runtime.update(archive_size=len(contents), archive_sha256=hashlib.sha256(contents).hexdigest())
        if symlink:
            with pytest.raises(OSError, match="regular executable"):
                ripgrep_archive_binary(contents, runtime)
        else:
            assert ripgrep_archive_binary(contents, runtime) == binary
        with pytest.raises(OSError, match="verification failed"):
            verify_ripgrep_payload(contents + b"extra", runtime["archive_size"], runtime["archive_sha256"])
    with pytest.raises(OSError, match="verification failed"):
        verify_ripgrep_payload(binary, len(binary), "0" * 64)


@pytest.mark.asyncio
async def test_remote_path_resolver_uses_original_process_policy_and_skips_roots_symlinks_and_relative_path(tmp_path):
    root, links, valid = tmp_path / "selected root", tmp_path / "links", tmp_path / "runtime"
    for directory in (root, links, valid):
        directory.mkdir()
    for path in (root / "rg", valid / "rg"):
        path.write_text("#!/bin/sh\nexit 99\n", encoding="utf-8")
        path.chmod(0o500)
    (links / "rg").symlink_to(valid / "rg")
    backend = LocalExecutionEnvironmentBackend()
    host = FileSearchHost(backend, ExecutorPath.parse(root.as_uri()), "macos", True, None, None,
        {"inherit": "all", "ignoreDefaultExcludes": False, "exclude": [], "includeOnly": [],
            "set": {"PATH": f"relative:{root}:{links}:{valid}"}}, owned_backend=backend)
    resolver = RemoteRipgrep()
    try:
        assert await resolver.resolve(host, [host.cwd]) == str(valid / "rg")
        assert not backend.process.processes
    finally:
        await resolver.aclose()
        await host.aclose()


@pytest.mark.asyncio
async def test_shared_installer_outlives_one_cancelled_query_and_closes_its_original_borrow(monkeypatch):
    class OriginalEnvironment:
        pass

    environment = OriginalEnvironment()
    entered, release = asyncio.Event(), asyncio.Event()
    borrowed = []

    @asynccontextmanager
    async def borrow():
        borrowed.append("opened")
        try:
            yield SimpleNamespace(environment=environment)
        finally:
            borrowed.append("closed")

    host = SimpleNamespace(environment=environment, borrow_for_install=borrow)
    resolver = RemoteRipgrep()

    async def install(captured):
        assert captured.environment is environment
        entered.set()
        await release.wait()
        return "/owned/pinned/rg"

    monkeypatch.setattr(resolver, "install", install)
    first = asyncio.create_task(resolver.get(host))
    second = asyncio.create_task(resolver.get(host))
    try:
        await asyncio.wait_for(entered.wait(), 2)
        first.cancel()
        with pytest.raises(asyncio.CancelledError):
            await first
        assert len(resolver.installs) == 1 and borrowed == ["opened"]
        release.set()
        assert await asyncio.wait_for(second, 2) == "/owned/pinned/rg"
        await asyncio.sleep(0)
        assert borrowed == ["opened", "closed"] and not resolver.installs
    finally:
        release.set(); first.cancel(); second.cancel()
        await asyncio.gather(first, second, return_exceptions=True)
        await resolver.aclose()


@pytest.mark.asyncio
async def test_remote_executor_canonicalize_rpc_error_fails_closed():
    from fastapi import HTTPException
    from backend.environments.errors import ExecutorRpcError
    from backend.workspace.executor_editor import ExecutorEditorService

    root = ExecutorPath.parse("file:///remote/repo")
    service = object.__new__(ExecutorEditorService)
    service.cwd = root
    service.sandbox = {"mode": "restricted"}
    service.scope = SimpleNamespace(
        resolve_access=lambda _p: SimpleNamespace(can_read=True),
        platform_os="linux",
    )
    service.resolve = lambda value: ExecutorPath.resolve(value, cwd_uri=root.uri, platform_os="linux")

    async def fail_rpc(uri, *, sandbox=None):
        raise ExecutorRpcError(-32001, "Permission denied / ELOOP")

    service.filesystem = SimpleNamespace(canonicalize=fail_rpc)
    with pytest.raises(HTTPException) as exc_info:
        await resolve_file_search_roots(service, ["/remote/repo/link"])
    assert exc_info.value.status_code == 403

    async def missing_rpc(uri, *, sandbox=None):
        raise ExecutorRpcError(-32004, "Not found")

    service.filesystem = SimpleNamespace(canonicalize=missing_rpc)
    resolved = await resolve_file_search_roots(service, ["/remote/repo/missing"])
    assert resolved == [ExecutorPath.parse("file:///remote/repo/missing")]
