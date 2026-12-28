"""Batch 13 parity tests for root archive/delete background cleanup and descendant archive parity.

Covers:
1. `_fence_and_drain_for_lifecycle` (both `archive` and `delete`) checks the `bool`
   return value of `await_with_deadline(self._background_manager.destroy_for_conversation(tid), ...)`
   so exceptions or timeouts abort with `INTERNAL_ERROR` before committing archive/delete
   or dropping command execution entries.
2. `_archive_descendant_best_effort` retries `conversation_query_guards().try_start(desc_id, ...)`
   until deadline instead of failing immediately on transient SDK teardown contention, and
   returns `False` without archiving if the guard remains busy past the deadline.
3. `_archive_descendant_best_effort` closes MCP App invocations across deduplicated
   runtimes (`self._mcp_apps`, `bootstrap.mcp_apps`, and matching WS `thread_runtime.mcp_app_runtime`)
   with a bounded `timeout`, aborting without archiving if closing fails or the deadline has passed.
"""
from __future__ import annotations

import asyncio
import time
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from backend.app_server.protocol import INTERNAL_ERROR, JsonRpcError
from backend.app_server.service import AppServerService
from backend.conversations.repository import ConversationRepository
from backend.agent.conversation_query_guard import conversation_query_guards


class _DummySession:
    def __init__(self) -> None:
        self.notifications: list[tuple[str, dict[str, Any]]] = []

    async def notify(self, method: str, params: dict[str, Any]) -> None:
        self.notifications.append((method, params))

    def after_response(self, cb: Any) -> None:
        cb()


def _make_service(tmp_path: Path) -> AppServerService:
    ws = tmp_path / "ws"
    ws.mkdir(exist_ok=True)
    return AppServerService(repository=ConversationRepository(tmp_path / "repo"), default_workspace=ws)


def _create_spawn_child(svc: AppServerService, parent_id: str, title: str = "child") -> Any:
    return svc.repository.create_conversation(
        title=title,
        workspace_root=str(svc.default_workspace),
        execution_cwd=str(svc.default_workspace),
        parent_conversation_id=parent_id,
        branch_kind="subagent",
        context_snapshot={"app_server_meta": {"session_source_kind": "subAgentThreadSpawn"}},
    )


# ---------------------------------------------------------------------------
# 1. Root archive/delete checks bool result of background cleanup
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["archive", "delete"])
@pytest.mark.parametrize("failure_mode", ["raises", "timeout"])
async def test_root_lifecycle_aborts_when_background_cleanup_fails_or_times_out(
    tmp_path: Path, operation: str, failure_mode: str
) -> None:
    svc = _make_service(tmp_path)
    svc._drain_timeout = 0.08
    session = _DummySession()
    conv = svc.repository.create_conversation(title=f"root-{operation}", workspace_root=str(svc.default_workspace))

    class _FailingBgManager:
        def __init__(self) -> None:
            self.calls: list[str] = []

        async def destroy_for_conversation(self, cid: str) -> int:
            self.calls.append(cid)
            if failure_mode == "raises":
                raise RuntimeError("background shell destroy boom")
            await asyncio.sleep(0.5)
            return 0

    bg = _FailingBgManager()
    svc._background_manager = bg
    svc._command_executions["cmd-root"] = {"thread_id": conv.id}
    svc._command_finalize_locks["cmd-root"] = asyncio.Lock()

    with pytest.raises(JsonRpcError) as exc_info:
        await svc._fence_and_drain_for_lifecycle(conv.id, operation=operation, session=session)

    assert exc_info.value.code == INTERNAL_ERROR
    assert f"thread/{operation}" in exc_info.value.message
    assert "Background commands did not stop" in exc_info.value.message
    assert bg.calls == [conv.id]

    # Thread must remain intact (neither archived nor deleted), and command state preserved.
    summary = svc.repository.get_conversation_summary(conv.id)
    assert summary is not None
    assert summary.archived is False
    assert "cmd-root" in svc._command_executions
    assert "cmd-root" in svc._command_finalize_locks


# ---------------------------------------------------------------------------
# 2. _archive_descendant_best_effort retries query guard until deadline
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_archive_descendant_retries_query_guard_until_released(tmp_path: Path) -> None:
    svc = _make_service(tmp_path)
    store_id = svc._store_id()
    parent = svc.repository.create_conversation(title="parent", workspace_root=str(svc.default_workspace))
    child = _create_spawn_child(svc, parent.id)

    guards = conversation_query_guards()
    held_claim = guards.try_start(child.id, owner_id="sdk-teardown-test")
    assert held_claim is not None

    async def _release_soon() -> None:
        await asyncio.sleep(0.03)
        guards.end(held_claim)

    releaser = asyncio.create_task(_release_soon())
    try:
        archived = await svc._archive_descendant_best_effort(
            child.id,
            store_id=store_id,
            ws_manager=None,
            deadline=time.monotonic() + 1.0,
        )
    finally:
        await releaser

    assert archived is True
    assert svc.repository.get_conversation_summary(child.id).archived is True


@pytest.mark.asyncio
async def test_archive_descendant_aborts_when_query_guard_stays_busy_past_deadline(tmp_path: Path) -> None:
    svc = _make_service(tmp_path)
    store_id = svc._store_id()
    parent = svc.repository.create_conversation(title="parent", workspace_root=str(svc.default_workspace))
    child = _create_spawn_child(svc, parent.id)

    guards = conversation_query_guards()
    held_claim = guards.try_start(child.id, owner_id="stuck-owner-test")
    assert held_claim is not None
    try:
        archived = await svc._archive_descendant_best_effort(
            child.id,
            store_id=store_id,
            ws_manager=None,
            deadline=time.monotonic() + 0.04,
        )
    finally:
        guards.end(held_claim)

    assert archived is False
    assert svc.repository.get_conversation_summary(child.id).archived is False


# ---------------------------------------------------------------------------
# 3. _archive_descendant_best_effort closes MCP App runtimes (deduplicated + bounded)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_archive_descendant_closes_deduplicated_mcp_app_runtimes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    svc = _make_service(tmp_path)
    store_id = svc._store_id()
    parent = svc.repository.create_conversation(title="parent", workspace_root=str(svc.default_workspace))
    child = _create_spawn_child(svc, parent.id)

    calls: list[tuple[str, str, str, float]] = []

    class _FakeMcpApps:
        def __init__(self, name: str) -> None:
            self.name = name

        async def close_conversation(self, s_id: str, cid: str, *, timeout: float | None = None) -> None:
            assert timeout is not None and timeout > 0
            calls.append((self.name, s_id, cid, timeout))

    shared_apps = _FakeMcpApps("shared")
    ws_apps = _FakeMcpApps("ws")
    svc._mcp_apps = shared_apps

    import backend.api._state as api_state

    monkeypatch.setattr(api_state, "bootstrap", SimpleNamespace(mcp_apps=shared_apps), raising=False)

    fake_ctx = SimpleNamespace(
        thread_runtime=SimpleNamespace(store_identity=store_id, mcp_app_runtime=ws_apps)
    )

    class _FakeWsManager:
        execution_contexts = SimpleNamespace(context_for=lambda cid: fake_ctx if cid == child.id else None)

        def iter_sessions(self) -> list[Any]:
            return []

        async def unload_conversation_execution(self, _cid: str, *, reason: str = "") -> None:
            pass

    archived = await svc._archive_descendant_best_effort(
        child.id,
        store_id=store_id,
        ws_manager=_FakeWsManager(),
        deadline=time.monotonic() + 2.0,
    )
    assert archived is True
    assert [(name, s_id, cid) for name, s_id, cid, _ in calls] == [
        ("shared", store_id, child.id),
        ("ws", store_id, child.id),
    ]
    assert svc.repository.get_conversation_summary(child.id).archived is True


@pytest.mark.asyncio
@pytest.mark.parametrize("fail_mode", ["error", "deadline"])
async def test_archive_descendant_aborts_without_archiving_when_mcp_close_fails_or_expires(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, fail_mode: str
) -> None:
    svc = _make_service(tmp_path)
    store_id = svc._store_id()
    parent = svc.repository.create_conversation(title="parent", workspace_root=str(svc.default_workspace))
    child = _create_spawn_child(svc, parent.id)
    bg_called = False

    class _FakeMcpApps:
        async def close_conversation(self, _s_id: str, _cid: str, *, timeout: float | None = None) -> None:
            if fail_mode == "error":
                raise RuntimeError("mcp close failed")

    class _FakeBgManager:
        async def destroy_for_conversation(self, _cid: str) -> int:
            nonlocal bg_called
            bg_called = True
            return 0

    svc._mcp_apps = _FakeMcpApps()
    svc._background_manager = _FakeBgManager()
    svc._command_executions["cmd-child"] = {"thread_id": child.id}

    import backend.api._state as api_state

    monkeypatch.setattr(api_state, "bootstrap", None, raising=False)

    deadline = time.monotonic() - 1.0 if fail_mode == "deadline" else time.monotonic() + 2.0
    archived = await svc._archive_descendant_best_effort(
        child.id,
        store_id=store_id,
        ws_manager=None,
        deadline=deadline,
    )
    assert archived is False
    assert bg_called is False
    assert svc.repository.get_conversation_summary(child.id).archived is False
    assert "cmd-child" in svc._command_executions
