from __future__ import annotations

import asyncio
import os
import sys
from pathlib import Path
from unittest.mock import Mock

import pytest
from watchdog.events import FileClosedEvent, FileClosedNoWriteEvent, FileModifiedEvent, FileOpenedEvent

from backend.workspace.file_watcher import WorkspaceFileWatcher
from backend.workspace.service import WorkspaceService


def test_user_data_directories_are_watched_while_only_the_runtime_store_is_ignored(tmp_path, monkeypatch):
    runtime_data = tmp_path / "application-state/data"
    monkeypatch.setattr("backend.workspace.file_watcher.DATA_ROOT", runtime_data)
    user_data = tmp_path / "data/chart.svg"
    nested_data = tmp_path / "project/data/metrics.csv"

    async def exercise():
        on_change = Mock()
        watcher = WorkspaceFileWatcher(tmp_path, on_change, stability_threshold=0)
        handler = watcher._create_handler()
        for path in [user_data, nested_data, runtime_data / "transcript.json"]:
            handler.on_any_event(FileModifiedEvent(str(path)))
        # The watchdog callback schedules its coroutine across the loop boundary.
        await asyncio.sleep(0.02)
        assert on_change.call_args_list == [((user_data, "modified"),), ((nested_data, "modified"),)]

    asyncio.run(exercise())


def test_debounce_keeps_only_latest_task(tmp_path: Path) -> None:
    calls: list[tuple[Path, str]] = []

    async def exercise() -> None:
        watcher = WorkspaceFileWatcher(
            workspace_root=tmp_path,
            on_change=lambda path, event_type: calls.append((path, event_type)),
            stability_threshold=0.03,
        )
        target = tmp_path / "app.py"
        await watcher._debounced_change(target, "modified")
        await asyncio.sleep(0)
        await watcher._debounced_change(target, "modified")
        await asyncio.sleep(0)
        await watcher._debounced_change(target, "modified")
        await asyncio.sleep(0.08)

    asyncio.run(exercise())

    assert calls == [(tmp_path / "app.py", "modified")]


@pytest.mark.parametrize("event_class", [FileOpenedEvent, FileClosedEvent, FileClosedNoWriteEvent])
def test_access_events_do_not_start_change_debounces(tmp_path, event_class):
    async def exercise():
        on_change = Mock()
        watcher = WorkspaceFileWatcher(tmp_path, on_change, stability_threshold=0)
        watcher._create_handler().on_any_event(event_class(str(tmp_path / "sample.txt")))
        await asyncio.sleep(0)
        assert watcher._debounce_tasks == {}
        on_change.assert_not_called()

    asyncio.run(exercise())


def test_close_and_read_events_do_not_replace_a_pending_modification(tmp_path, monkeypatch):
    cache = Mock()
    invalidate_search = Mock()
    monkeypatch.setattr("backend.workspace.file_watcher.get_global_file_cache", lambda: cache)
    monkeypatch.setattr("backend.workspace.file_watcher.invalidate_global_fuzzy_search", invalidate_search)
    target = tmp_path / ".gitignore"

    async def exercise():
        on_change = Mock()
        watcher = WorkspaceFileWatcher(tmp_path, on_change, stability_threshold=0.01)
        handler = watcher._create_handler()
        for event_class in (FileModifiedEvent, FileClosedEvent, FileOpenedEvent, FileClosedNoWriteEvent):
            handler.on_any_event(event_class(str(target)))
        await asyncio.sleep(0.06)
        on_change.assert_called_once_with(target, "modified")
        cache.invalidate.assert_called_once_with(target)
        invalidate_search.assert_called_once_with()
        assert watcher._debounce_tasks == {}

    asyncio.run(exercise())


@pytest.mark.skipif(not sys.platform.startswith("linux"), reason="Exercises real Linux inotify access events")
def test_real_editor_reads_do_not_feed_back_into_file_change_notifications(tmp_path):
    target = tmp_path / "sample.txt"
    target.write_text("original\n", encoding="utf-8")
    service = WorkspaceService(lambda: tmp_path)

    async def exercise():
        changes = []
        reloads = []
        changed = asyncio.Event()

        def on_change(path, event_type):
            if path != target:
                return
            changes.append(event_type)
            if len(reloads) < 4:
                reloads.append(service.read_file(target.name).content)
            changed.set()

        watcher = WorkspaceFileWatcher(tmp_path, on_change, stability_threshold=0.02)
        watcher.start()
        try:
            await asyncio.to_thread(service.read_file, target.name)
            await asyncio.sleep(0.15)
            assert changes == []
            assert reloads == []

            await asyncio.to_thread(target.write_text, "updated\n", encoding="utf-8")
            await asyncio.wait_for(changed.wait(), timeout=3)
            await asyncio.sleep(0.15)
            assert changes == ["modified"]
            assert reloads == ["updated\n"]
        finally:
            watcher.stop()

    asyncio.run(exercise())


@pytest.mark.skipif(os.name != "nt", reason="Exercises real Windows ReadDirectoryChangesW notifications")
def test_windows_index_reads_are_not_modifications_but_writes_and_renames_are(tmp_path):
    from watchdog.observers import winapi

    assert not winapi.WATCHDOG_FILE_NOTIFY_FLAGS & winapi.FILE_NOTIFY_CHANGE_LAST_ACCESS
    target = tmp_path / "app.ts"
    target.write_text("export const version = 1;", encoding="utf-8")
    service = WorkspaceService(lambda: tmp_path)

    async def exercise():
        changes = []
        watcher = WorkspaceFileWatcher(tmp_path, lambda path, event: changes.append((path, event)), stability_threshold=0.02)
        watcher.start()
        try:
            await asyncio.to_thread(service.project_index, include_dependencies=False)
            await asyncio.to_thread(service.read_file, target.name)
            await asyncio.sleep(0.1)
            assert changes == []
            target.write_text("export const version = 2;", encoding="utf-8")
            async with asyncio.timeout(3):
                while (target, "modified") not in changes:
                    await asyncio.sleep(0.01)
            renamed = target.with_name("renamed.ts")
            target.rename(renamed)
            async with asyncio.timeout(3):
                while (target, "deleted") not in changes or (renamed, "moved") not in changes:
                    await asyncio.sleep(0.01)
            assert service.read_file(renamed.name).content == "export const version = 2;"
        finally:
            watcher.stop()

    asyncio.run(exercise())


@pytest.mark.asyncio
@pytest.mark.parametrize("recursive", [False, True])
@pytest.mark.parametrize("stop_first", [0, 1])
async def test_same_directory_watchers_survive_peer_detach_and_rejoin(tmp_path, recursive, stop_first):
    changes = [set(), set()]

    def watch(index):
        return WorkspaceFileWatcher(
            tmp_path,
            lambda path, _event: changes[index].add(path.name),
            recursive=recursive, stability_threshold=0, invalidate_workspace_caches=False,
            ignore_patterns={"filtered.py"} if index else None,
        )

    async def change(name, *listeners):
        target = tmp_path / name
        target.write_text(name, encoding="utf-8")

        async def delivered():
            while not all(name in changes[i] for i in listeners):
                await asyncio.sleep(0.01)

        await asyncio.wait_for(delivered(), timeout=3)

    watchers = [watch(0), watch(1)]
    try:
        for watcher in watchers:
            watcher.start()
        await change("filtered.py", 0)
        await change("both.py", 0, 1)
        assert "filtered.py" not in changes[1]
        remaining = 1 - stop_first
        observer = watchers[remaining].observer
        watchers[stop_first].stop()
        watchers[stop_first].stop()
        await change("one.py", remaining)
        watchers[stop_first] = watch(stop_first)
        watchers[stop_first].start()
        await change("back.py", 0, 1)
        assert "one.py" not in changes[stop_first]
        assert watchers[stop_first].observer is observer
    finally:
        for watcher in watchers:
            watcher.stop()
    assert not observer.is_alive()


@pytest.mark.asyncio
async def test_failed_index_subscription_releases_its_shared_observer(tmp_path, monkeypatch):
    from backend.workspace.project_index_runtime import project_index_runtime

    active = WorkspaceFileWatcher(tmp_path, Mock(), invalidate_workspace_caches=False)
    failed = WorkspaceFileWatcher(tmp_path, Mock(), on_index_invalidated=Mock())
    release = Mock(wraps=project_index_runtime.release_workspace)
    monkeypatch.setattr(project_index_runtime, "release_workspace", release)
    monkeypatch.setattr(project_index_runtime, "subscribe_invalidation", Mock(side_effect=OSError("subscribe failed")))
    active.start()
    observer = active.observer
    try:
        with pytest.raises(OSError, match="subscribe failed"):
            failed.start()
        assert not failed.is_running()
        assert failed.observer is None
        release.assert_called_once_with(tmp_path.resolve())
        assert observer.is_alive()
    finally:
        failed.stop()
        active.stop()
    assert not observer.is_alive()
