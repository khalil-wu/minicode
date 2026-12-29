"""Batch 42 parity tests for Codex Desktop 26.1218.102019 (build 49173) RPCs:

- fs/createUniqueDirectory
- thread/search/stream + thread/search/stream/cancel (+ thread/search/partial)
- thread/stop
"""
from __future__ import annotations

import asyncio
import os
from pathlib import Path
from typing import Any

import pytest

from backend.app_server.protocol import INVALID_PARAMS, JsonRpcError
from backend.app_server.service import AppServerService
from backend.conversations.repository import ConversationRepository
from backend.workspace.recent_projects import RecentProjectStore


class _DummySession:
    def __init__(self) -> None:
        self.notifications: list[tuple[str, dict[str, Any]]] = []

    async def notify(self, method: str, params: dict[str, Any] | None = None) -> None:
        self.notifications.append((method, params or {}))


def _make_service(tmp_path: Path) -> AppServerService:
    ws = tmp_path / "ws"
    ws.mkdir(parents=True, exist_ok=True)
    return AppServerService(
        repository=ConversationRepository(tmp_path / "repo"),
        default_workspace=ws,
        project_store=RecentProjectStore(tmp_path / "recent_projects.json"),
    )


@pytest.mark.asyncio
async def test_fs_create_unique_directory_collisions_subdirs_symlinks_and_validation(tmp_path: Path) -> None:
    svc = _make_service(tmp_path)
    session = _DummySession()

    base_parent = tmp_path / "chats"
    target = base_parent / "projectless"

    # Initial creation with split subdirectories.
    first = await svc.handle_fs_create_unique_directory(
        {"path": str(target), "subdirectories": ["outputs", "work"]},
        session,
    )
    assert first == {
        "path": os.path.normpath(str(target)),
        "subdirectoriesCreated": True,
    }
    assert (target / "outputs").is_dir()
    assert (target / "work").is_dir()

    # Collisions claim -2 and -3 with empty subdirectories returning False.
    second = await svc.handle_fs_create_unique_directory(
        {"path": str(target), "subdirectories": []},
        session,
    )
    third = await svc.handle_fs_create_unique_directory(
        {"path": str(target)},
        session,
    )
    assert second == {"path": os.path.normpath(str(base_parent / "projectless-2")), "subdirectoriesCreated": False}
    assert third == {"path": os.path.normpath(str(base_parent / "projectless-3")), "subdirectoriesCreated": False}
    assert Path(second["path"]).is_dir()
    assert Path(third["path"]).is_dir()

    # Symlink resolution through resolveSymlinksThrough.
    real_root = tmp_path / "real_root"
    real_root.mkdir()
    link_root = tmp_path / "link_root"
    link_root.symlink_to(real_root)
    via_link = await svc.handle_fs_create_unique_directory(
        {"path": str(link_root / "task"), "resolveSymlinksThrough": str(link_root)},
        session,
    )
    assert via_link["path"] == os.path.normpath(str(real_root / "task"))
    assert Path(via_link["path"]).is_dir()

    # Path traversal and invalid subdirectories are rejected.
    with pytest.raises(JsonRpcError) as exc_info:
        await svc.handle_fs_create_unique_directory(
            {"path": str(base_parent / "bad"), "subdirectories": ["../escape"]},
            session,
        )
    assert exc_info.value.code == INVALID_PARAMS

    with pytest.raises(JsonRpcError) as exc_abs:
        await svc.handle_fs_create_unique_directory(
            {"path": str(base_parent / "bad"), "subdirectories": ["/abs"]},
            session,
        )
    assert exc_abs.value.code == INVALID_PARAMS


@pytest.mark.asyncio
async def test_thread_search_stream_emits_partials_matches_search_and_cancels(tmp_path: Path) -> None:
    svc = _make_service(tmp_path)
    session = _DummySession()

    for idx in range(15):
        svc.repository.create_conversation(
            title=f"parity-stream-hit-{idx:02d}",
            workspace_root=str(svc.default_workspace),
            execution_cwd=str(svc.default_workspace),
        )

    expected = await svc.handle_thread_search({"searchTerm": "parity-stream-hit", "limit": 25}, session)
    assert len(expected["data"]) == 15

    streamed = await svc.handle_thread_search_stream(
        {"requestId": "req-stream-1", "searchTerm": "parity-stream-hit", "limit": 25},
        session,
    )
    assert streamed == expected

    partials = [(m, p) for m, p in session.notifications if m == "thread/search/partial"]
    assert len(partials) == 2
    assert all(p["requestId"] == "req-stream-1" for _, p in partials)
    emitted_ids = [row["thread"]["id"] for _, p in partials for row in p["data"]]
    assert emitted_ids == [row["thread"]["id"] for row in expected["data"]]

    # Cooperative cancel before/mid stream.
    orig_notify = session.notify
    cancel_session = _DummySession()

    async def _cancel_after_first(method: str, params: dict[str, Any] | None = None) -> None:
        await orig_notify(method, params)
        cancel_session.notifications.append((method, params or {}))
        if method == "thread/search/partial":
            await svc.handle_thread_search_stream_cancel({"requestId": "req-stream-2"}, cancel_session)

    cancel_session.notify = _cancel_after_first  # type: ignore[method-assign]
    cancelled = await svc.handle_thread_search_stream(
        {"requestId": "req-stream-2", "searchTerm": "parity-stream-hit", "limit": 25},
        cancel_session,
    )
    assert cancelled == {"data": [], "nextCursor": None, "backwardsCursor": None}
    assert len([m for m, _ in cancel_session.notifications if m == "thread/search/partial"]) == 1

    # Unknown requestId no-ops cleanly; invalid requestId raises INVALID_PARAMS.
    assert await svc.handle_thread_search_stream_cancel({"requestId": "nonexistent"}, session) == {}
    with pytest.raises(JsonRpcError) as exc_bad:
        await svc.handle_thread_search_stream_cancel({"requestId": True}, session)
    assert exc_bad.value.code == INVALID_PARAMS


@pytest.mark.asyncio
async def test_thread_stop_interrupts_active_turn_unsubscribes_and_handles_unknown(tmp_path: Path) -> None:
    svc = _make_service(tmp_path)
    session = _DummySession()

    unknown = await svc.handle_thread_stop({"threadId": "00000000-0000-4000-8000-000000000000"}, session)
    assert unknown == {"status": "notLoaded"}

    with pytest.raises(JsonRpcError):
        await svc.handle_thread_stop({"threadId": "not-a-thread-id"}, session)

    rec = svc.repository.create_conversation(
        title="stop-me",
        workspace_root=str(svc.default_workspace),
        execution_cwd=str(svc.default_workspace),
    )
    tid = str(rec.id)
    svc._loaded_threads[tid] = 0
    svc._thread_subscribers[tid] = {session}

    interrupted: list[tuple[list[Any], str]] = []

    async def _fake_interrupt(turns: list[Any], *, reason: str) -> None:
        interrupted.append((turns, reason))

    fake_turn = object()
    svc._all_active_turns_for = lambda target: [fake_turn] if target == tid else []  # type: ignore[method-assign]
    svc._interrupt_active_turns = _fake_interrupt  # type: ignore[method-assign]

    res = await svc.handle_thread_stop({"threadId": tid}, session)
    assert res == {"status": "unsubscribed"}
    assert interrupted == [([fake_turn], "user_interrupted")]
    assert session not in svc._thread_subscribers.get(tid, set())

    res_again = await svc.handle_thread_stop({"threadId": tid}, session)
    assert res_again == {"status": "notSubscribed"}
