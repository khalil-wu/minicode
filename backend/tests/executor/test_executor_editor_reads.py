"""Bounded editor scans retain the captured executor and drain their file handles."""
from __future__ import annotations

import asyncio
from dataclasses import replace
import os
import threading

from fastapi import HTTPException
import pytest

from backend.tests.executor.test_executor_tool_admission import executor_host
from backend.workspace.executor_editor import ExecutorEditorService
from backend.workspace.service import WorkspaceService
from backend.workspace.text_search import SearchBuffer, WorkspaceTextSearchRequest


def editor_context(host):
    attachment = host.environments.primary()
    return replace(host.context, turn_environment=attachment,
        permission=replace(host.context.permission, environment_scope=attachment.permission_scope),
        environment_id=attachment.permission_scope.environment_id)


@pytest.mark.asyncio
async def test_editor_reads_remain_fresh_and_preserve_real_admission_errors(executor_host, monkeypatch):
    host = executor_host
    file = host.workspace / "fresh.txt"
    file.write_bytes("old 中文\r\n".encode())
    (host.workspace / ".mcp.json").write_text("protected fixture", encoding="utf-8")
    (host.workspace / "invalid.txt").write_bytes(b"\xff")
    outside = host.workspace.parent / "outside.txt"
    outside.write_text("outside fixture", encoding="utf-8")
    async with ExecutorEditorService(editor_context(host)) as service:
        first = await service.read_file("fresh.txt")
        file.write_bytes("new 中文\r\n".encode())
        second = await service.read_file("fresh.txt")
        assert first.content == "old 中文\r\n" and second.content == "new 中文\r\n"
        assert first.content_hash != second.content_hash
        for path, status in ((outside.as_uri(), 400), (".mcp.json", 403), (".minicode/missing", 403),
                             ("missing/file.txt", 404), ("invalid.txt", 400)):
            with pytest.raises(HTTPException) as error:
                await service.read_file(path)
            assert error.value.status_code == status
        monkeypatch.setattr("backend.workspace.executor_editor.WORKSPACE_MAX_FILE_BYTES", 4)
        with pytest.raises(HTTPException) as error:
            await service.read_file("fresh.txt")
        assert error.value.status_code == 413


@pytest.mark.asyncio
@pytest.mark.parametrize("executor_host", ["local"], indirect=True)
async def test_cancelled_editor_native_scan_drains_all_eight_original_files(executor_host, monkeypatch):
    from backend.workspace import executor_fs_helper as helper

    host = executor_host
    for index in range(40):
        (host.workspace / f"{index:02}.ts").write_text("NEEDLE retained bytes\n", encoding="utf-8")
    loop = asyncio.get_running_loop()
    entered, release = asyncio.Event(), threading.Event()
    descriptors = []
    started = set()
    original_open, original_read = helper.open_regular, os.read

    def opened(*args, **kwargs):
        descriptor = original_open(*args, **kwargs)
        descriptors.append(descriptor)
        return descriptor

    def read(descriptor, length):
        if descriptor in descriptors:
            started.add(descriptor)
            if len(started) == 8:
                loop.call_soon_threadsafe(entered.set)
            assert release.wait(10)
        return original_read(descriptor, length)

    monkeypatch.setattr(helper, "open_regular", opened)
    monkeypatch.setattr(helper.os, "read", read)
    async with ExecutorEditorService(editor_context(host)) as service:
        task = asyncio.create_task(service.search_content(WorkspaceTextSearchRequest(query="NEEDLE")))
        try:
            await asyncio.wait_for(entered.wait(), 8)
            assert len(service.filesystem.operations) == 8
            task.cancel()
            await asyncio.sleep(0)
            assert not task.done()
            release.set()
            with pytest.raises(asyncio.CancelledError):
                await task
            assert len(descriptors) == 8
            for descriptor in descriptors:
                with pytest.raises(OSError):
                    os.fstat(descriptor)
            assert not service.filesystem.operations
            assert (host.workspace / "00.ts").read_text() == "NEEDLE retained bytes\n"
        finally:
            release.set()
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)


@pytest.mark.asyncio
async def test_search_preserves_order_unicode_buffers_and_issues_when_reads_finish_out_of_order(executor_host, monkeypatch):
    host = executor_host
    for name, content in {
        "00.ts": "😀 NEEDLE\r\n", "01.ts": "disk unchanged", "02.ts": "NEEDLE\n",
        "03.ts": "NEEDLEish no whole-word match\n" * 100, "04.ts": "NEEDLE excluded",
    }.items():
        (host.workspace / name).write_text(content, encoding="utf-8")
    (host.workspace / "05.ts").write_bytes(b"\xff")
    async with ExecutorEditorService(editor_context(host)) as service:
        original = service.read_indexed_text
        later_finished = asyncio.Event()
        read_paths = []

        async def read(path):
            name = service.resolve(path).name
            read_paths.append(name)
            if name == "00.ts":
                await later_finished.wait()
            result = await original(path)
            if name == "02.ts":
                later_finished.set()
            return result

        monkeypatch.setattr(service, "read_indexed_text", read)
        from backend.workspace import text_search
        index = text_search._text_index
        indexed = []

        def text_index(content):
            indexed.append(content)
            return index(content)

        monkeypatch.setattr(text_search, "_text_index", text_index)
        original_hash = WorkspaceService.content_hash
        hashed = []

        def hash_text(content):
            hashed.append(content)
            return original_hash(content)

        monkeypatch.setattr(WorkspaceService, "content_hash", staticmethod(hash_text))
        async with asyncio.timeout(10):
            result = await service.search_content(WorkspaceTextSearchRequest(query="NEEDLE", whole_word=True, include=["*.ts"], exclude=["04.ts"],
                buffers=[SearchBuffer(path="01.ts", content="NEEDLE unsaved", original="disk unchanged", content_hash="buffer-hash")]))
        assert [file["path"] for file in result["files"]] == ["00.ts", "01.ts", "02.ts"]
        assert result["match_count"] == 3 and not result["truncated"]
        assert result["files"][0]["matches"][0]["offset"] == 3
        assert result["files"][0]["matches"][0]["column"] == 4
        assert result["files"][1]["original"] == "disk unchanged"
        assert result["files"][1]["content_hash"] == "buffer-hash" and result["files"][1]["from_buffer"]
        assert [issue["path"] for issue in result["issues"]] == ["05.ts"]
        assert "01.ts" not in read_paths and "04.ts" not in read_paths
        assert len(indexed) == 4
        assert hashed == [file["content"] for file in result["files"] if not file["from_buffer"]]
        assert all(file["content_hash"] == original_hash(file["content"]) for file in result["files"] if not file["from_buffer"])
        assert (host.workspace / "01.ts").read_text() == "disk unchanged"


@pytest.mark.asyncio
@pytest.mark.parametrize("executor_host", ["local"], indirect=True)
@pytest.mark.parametrize(("operation", "finish"), [("search", "cancel"), ("index", "cancel"), ("search", "limit"), ("index", "error")])
async def test_scan_bounds_block_protocol_handles_and_drains_on_exit(executor_host, monkeypatch, operation, finish):
    host = executor_host
    for number in range(40):
        (host.workspace / f"{number:02}.ts").write_text("NEEDLE NEEDLE\n", encoding="utf-8")
    async with ExecutorEditorService(editor_context(host)) as service:
        filesystem = service.filesystem
        from backend.environments.filesystem import ExecutorFileSystem
        # This spec exercises the block-protocol adapter. The native snapshot
        # path has separate real-descriptor cancellation coverage above.
        monkeypatch.setattr(filesystem, "reads_are_direct", lambda sandbox: False)
        monkeypatch.setattr(filesystem, "read_bytes", ExecutorFileSystem.read_bytes.__get__(filesystem))
        original_open = filesystem.open
        handles = []
        batch_open = asyncio.Event()
        blocked = asyncio.Event()

        async def open_file(path, **kwargs):
            handle = await original_open(path, **kwargs)
            handles.append(handle)
            if len(handles) == 8:
                batch_open.set()
            original_read = handle.read_block

            async def read_block(offset, length):
                await batch_open.wait()
                if service.resolve(path).name == "00.ts":
                    if finish == "limit":
                        return await original_read(offset, length)
                    if finish == "error":
                        raise OSError("actual read failure")
                await blocked.wait()
                return await original_read(offset, length)

            monkeypatch.setattr(handle, "read_block", read_block)
            return handle

        monkeypatch.setattr(filesystem, "open", open_file)
        task = asyncio.create_task(service.search_content(WorkspaceTextSearchRequest(query="NEEDLE", limit=1))
            if operation == "search" else service.project_index())
        try:
            async with asyncio.timeout(10):
                await batch_open.wait()
                if finish == "cancel":
                    task.cancel()
                    with pytest.raises(asyncio.CancelledError):
                        await task
                elif finish == "error":
                    with pytest.raises(OSError, match="actual read failure"):
                        await task
                else:
                    result = await task
                    assert result["match_count"] == 1 and result["truncated"]
                    assert [file["path"] for file in result["files"]] == ["00.ts"]
            assert len(handles) == 8
            assert all(handle.closed for handle in handles)
            assert not filesystem.files and not filesystem.operations
        finally:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
