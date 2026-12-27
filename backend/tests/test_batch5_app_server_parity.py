"""Batch 5 parity tests for idle-unload GeneratorExit safety and codex-rs app-server RPC parity."""
from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
import gc
from pathlib import Path
from types import SimpleNamespace
from typing import Any
import warnings

import pytest

from backend.app_server import extended_handlers as eh
from backend.app_server.protocol import INVALID_PARAMS, INVALID_REQUEST, JsonRpcError
from backend.app_server.service import AppServerService
from backend.conversations.repository import ConversationRepository
from backend.conversations.thread_sections import BUILTIN_PINNED_SECTION_ID
import backend.plugins.manager as plugins_manager_mod


class _DummySession:
    def __init__(self) -> None:
        self.notifications: list[tuple[str, dict[str, Any]]] = []

    async def notify(self, method: str, params: dict[str, Any]) -> None:
        self.notifications.append((method, params))


def _make_idle_unload_service() -> tuple[AppServerService, list[str]]:
    svc = AppServerService.__new__(AppServerService)
    svc._draining = False
    svc._loaded_threads = {"tid-1": 0.01}
    svc._thread_subscribers = {}
    svc._idle_unloads = {}
    svc._active_turn_ids_for = lambda _tid: ()  # type: ignore[method-assign]
    svc._thread_has_active_realtime = lambda _tid: False  # type: ignore[method-assign]
    unloaded: list[str] = []

    @asynccontextmanager
    async def _lock(_tid: str):
        yield

    async def _unload(tid: str) -> bool:
        unloaded.append(tid)
        svc._loaded_threads.pop(tid, None)
        return True

    svc._thread_persistence_lock = _lock  # type: ignore[method-assign]
    svc._unload_idle_thread = _unload  # type: ignore[method-assign]
    return svc, unloaded


# ---------------------------------------------------------------------------
# 1. service.py:5048 wait_for_idle GeneratorExit / closed-loop safety
# ---------------------------------------------------------------------------

def test_wait_for_idle_generator_exit_after_loop_close_has_no_unraisable_warning() -> None:
    svc, _unloaded = _make_idle_unload_service()
    captured: list[Any] = []
    old_hook = pytest.importorskip("sys").unraisablehook

    def _capture(unraisable: Any) -> None:
        captured.append(unraisable)

    import sys

    sys.unraisablehook = _capture
    try:
        with warnings.catch_warnings(record=True) as caught:
            warnings.simplefilter("always")
            loop = asyncio.new_event_loop()
            try:
                async def _schedule() -> None:
                    svc._schedule_idle_unload("tid-1")
                    # Yield once so wait_for_idle enters its try/await asyncio.sleep(delay).
                    await asyncio.sleep(0)

                loop.run_until_complete(_schedule())
            finally:
                # Close loop with pending wait_for_idle task without awaiting cancellation:
                # triggers GeneratorExit in wait_for_idle's finally block after loop stops.
                loop.close()
            del loop
            gc.collect()
    finally:
        sys.unraisablehook = old_hook

    assert captured == [], f"Unexpected unraisable exceptions: {captured!r}"
    assert not any("RuntimeError" in str(w.message) for w in caught)

    # _cancel_idle_unload outside a running event loop must not raise RuntimeError.
    svc._cancel_idle_unload("tid-1")


@pytest.mark.asyncio
async def test_wait_for_idle_unloads_and_does_not_clobber_replacement_task() -> None:
    svc, unloaded = _make_idle_unload_service()
    svc._loaded_threads["tid-1"] = 0.01
    svc._schedule_idle_unload("tid-1")
    task = svc._idle_unloads["tid-1"]
    await task
    assert unloaded == ["tid-1"]
    assert "tid-1" not in svc._idle_unloads

    # Replacing the map entry before the old task finishes must preserve the new entry.
    svc._loaded_threads["tid-2"] = 60.0
    svc._schedule_idle_unload("tid-2")
    old_task = svc._idle_unloads["tid-2"]
    await asyncio.sleep(0)
    sentinel = asyncio.create_task(asyncio.sleep(60))
    try:
        svc._idle_unloads["tid-2"] = sentinel
        old_task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await old_task
        assert svc._idle_unloads.get("tid-2") is sentinel
    finally:
        sentinel.cancel()
        try:
            await sentinel
        except asyncio.CancelledError:
            pass


# ---------------------------------------------------------------------------
# 2. thread/queue/list default=25, max=100, clamp 0 -> 1 (thread_queue_processor.rs)
# ---------------------------------------------------------------------------

@pytest.mark.asyncio
async def test_thread_queue_list_limits_match_codex_rs() -> None:
    svc = AppServerService.__new__(AppServerService)
    svc._queued_messages = {
        "t-q": [{"id": f"q-{i}", "input": [{"type": "text", "text": f"msg {i}"}]} for i in range(120)]
    }

    async def _req_thread(_params: dict[str, Any], *, persisted_for: str = "") -> str:
        assert persisted_for == "queued submissions"
        return "t-q"

    async def _noop_merge(_tid: str) -> None:
        return None

    svc._require_existing_thread = _req_thread  # type: ignore[method-assign]
    svc._merge_shared_durable_queue_for_thread_async = _noop_merge  # type: ignore[method-assign]
    session = _DummySession()

    p_default = await svc.handle_thread_queue_list({"threadId": "t-q"}, session)  # type: ignore[arg-type]
    assert len(p_default["data"]) == 25
    assert p_default["nextCursor"] == "25"

    p_zero = await svc.handle_thread_queue_list({"threadId": "t-q", "limit": 0}, session)  # type: ignore[arg-type]
    assert len(p_zero["data"]) == 1
    assert p_zero["nextCursor"] == "1"

    p_max = await svc.handle_thread_queue_list({"threadId": "t-q", "limit": 200}, session)  # type: ignore[arg-type]
    assert len(p_max["data"]) == 100
    assert p_max["nextCursor"] == "100"

    with pytest.raises(JsonRpcError) as bad_exc:
        await svc.handle_thread_queue_list({"threadId": "t-q", "limit": -1}, session)  # type: ignore[arg-type]
    assert bad_exc.value.code == INVALID_PARAMS


# ---------------------------------------------------------------------------
# 3. thread/searchOccurrences max limit=250 (thread_processor.rs:6206)
# ---------------------------------------------------------------------------

@pytest.mark.asyncio
async def test_thread_search_occurrences_max_limit_is_250() -> None:
    svc = AppServerService.__new__(AppServerService)
    record = SimpleNamespace(
        id="occ-thread",
        ephemeral=False,
        history_mode="paginated",
        model_selection={},
        context_snapshot={},
        transcript=[
            {"id": f"m-{i}", "turn_id": "turn-1", "role": "user", "content": f"needle item {i}"}
            for i in range(260)
        ],
    )
    svc.repository = SimpleNamespace(get_conversation=lambda _tid: record)
    svc._active_turn_ids_for = lambda _tid: ()  # type: ignore[method-assign]
    session = _DummySession()

    p_250 = await svc.handle_thread_search_occurrences(
        {"threadId": "occ-thread", "searchTerm": "needle", "limit": 250},
        session,  # type: ignore[arg-type]
    )
    assert len(p_250["data"]) == 250
    assert p_250["nextCursor"] is not None

    p_300 = await svc.handle_thread_search_occurrences(
        {"threadId": "occ-thread", "searchTerm": "needle", "limit": 300},
        session,  # type: ignore[arg-type]
    )
    assert len(p_300["data"]) == 250


# ---------------------------------------------------------------------------
# 4. thread/search validation, default=25, clamp 0->1, sortKey default=created_at
# ---------------------------------------------------------------------------

class _SearchHarness(eh.AppServerExtendedHandlersMixin):
    def __init__(self, tmp_path: Path, count: int = 30) -> None:
        self.default_workspace = tmp_path
        hits = []
        for i in range(count):
            summary = SimpleNamespace(
                id=f"t-{i:03d}",
                title=f"Topic alpha {i}",
                summary=f"alpha summary {i}",
                archived=False,
                # Intentionally invert created_at vs updated_at to prove default sort is created_at.
                created_at=1_700_000_000 + i,
                updated_at=1_700_001_000 - i,
                model_selection={"provider": "openai"},
                execution_cwd=str(tmp_path),
                workspace_root=str(tmp_path),
            )
            hits.append({"summary": summary, "preview": summary.summary, "snippet": summary.summary})
        self.repository = SimpleNamespace(
            search_threads_fts=lambda _term, *, archived=False: [] if archived else list(hits)
        )


@pytest.mark.asyncio
async def test_thread_search_matches_codex_rs_contract(tmp_path: Path) -> None:
    harness = _SearchHarness(tmp_path, count=30)
    session = _DummySession()

    for blank in ("", "   ", None):
        with pytest.raises(JsonRpcError) as exc:
            await harness.handle_thread_search({"searchTerm": blank}, session)  # type: ignore[arg-type]
        assert exc.value.code == INVALID_REQUEST
        assert exc.value.message == "thread/search requires a non-empty searchTerm"

    with pytest.raises(JsonRpcError) as non_str_exc:
        await harness.handle_thread_search({"searchTerm": 123}, session)  # type: ignore[arg-type]
    assert non_str_exc.value.code == INVALID_PARAMS

    with pytest.raises(JsonRpcError) as sk_exc:
        await harness.handle_thread_search({"searchTerm": "alpha", "sortKey": "bogus"}, session)  # type: ignore[arg-type]
    assert sk_exc.value.code == INVALID_PARAMS

    p_default = await harness.handle_thread_search({"searchTerm": "alpha"}, session)  # type: ignore[arg-type]
    assert len(p_default["data"]) == 25
    assert p_default["nextCursor"] == "25"
    # Default sortKey is created_at desc -> t-029 first (highest created_at).
    assert p_default["data"][0]["thread"]["id"] == "t-029"

    p_updated = await harness.handle_thread_search(
        {"searchTerm": "alpha", "sortKey": "updatedAt", "limit": 2},
        session,  # type: ignore[arg-type]
    )
    assert [row["thread"]["id"] for row in p_updated["data"]] == ["t-000", "t-001"]

    p_zero = await harness.handle_thread_search(
        {"searchTerm": "alpha", "limit": 0},
        session,  # type: ignore[arg-type]
    )
    assert len(p_zero["data"]) == 1
    assert p_zero["nextCursor"] == "1"


# ---------------------------------------------------------------------------
# 5. plugin/search empty searchTerm, default=16, clamp 0->1, max=1000
# ---------------------------------------------------------------------------

class _PluginSearchHarness(eh.AppServerExtendedHandlersMixin):
    def __init__(self, tmp_path: Path) -> None:
        self.default_workspace = tmp_path


@pytest.mark.asyncio
async def test_plugin_search_matches_codex_rs_bounds(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    fake_plugins = [
        {"id": f"plg-{i:03d}@local", "name": f"Tool {i:03d}", "description": "matchme", "source": "local"}
        for i in range(150)
    ]

    class _FakePluginManager:
        def __init__(self, workspace_root: Path | None = None) -> None:
            self.workspace_root = workspace_root

        def snapshot(self, force_refresh: bool = False) -> Any:
            return SimpleNamespace(plugins=fake_plugins, enabled_plugins=set())

    monkeypatch.setattr(plugins_manager_mod, "PluginManager", _FakePluginManager)
    harness = _PluginSearchHarness(tmp_path)
    session = _DummySession()

    empty = await harness.handle_plugin_search({"searchTerm": "   ", "scope": "installed"}, session)  # type: ignore[arg-type]
    assert empty == {"data": [], "nextCursor": None}

    p_default = await harness.handle_plugin_search(
        {"searchTerm": "matchme", "scope": "installed"},
        session,  # type: ignore[arg-type]
    )
    assert len(p_default["data"]) == 16
    assert p_default["nextCursor"] == "16"

    p_zero = await harness.handle_plugin_search(
        {"searchTerm": "matchme", "scope": "installed", "limit": 0},
        session,  # type: ignore[arg-type]
    )
    assert len(p_zero["data"]) == 1
    assert p_zero["nextCursor"] == "1"

    p_all = await harness.handle_plugin_search(
        {"searchTerm": "matchme", "scope": "installed", "limit": 500},
        session,  # type: ignore[arg-type]
    )
    assert len(p_all["data"]) == 150
    assert p_all["nextCursor"] is None


# ---------------------------------------------------------------------------
# 6. app/list cursor overflow & unbounded default/limit=0 (apps_processor.rs)
# ---------------------------------------------------------------------------

@pytest.mark.asyncio
async def test_app_list_pagination_matches_codex_rs() -> None:
    svc = AppServerService.__new__(AppServerService)
    apps = [{"id": f"app-{i:03d}", "name": f"App {i:03d}"} for i in range(210)]

    async def _resolve(_params: dict[str, Any], *, force_refresh: bool = False):
        return {"apps": apps}, None, None

    async def _noop_broadcast(*_args: Any, **_kwargs: Any) -> None:
        return None

    svc._resolve_apps_snapshot = _resolve  # type: ignore[method-assign]
    svc._serialize_app_info = lambda item: dict(item)  # type: ignore[method-assign]
    svc._broadcast_app_list_updated = _noop_broadcast  # type: ignore[method-assign]
    svc._last_app_list_fingerprint = None
    session = _DummySession()

    p_default = await svc.handle_app_list({}, session)  # type: ignore[arg-type]
    assert len(p_default["data"]) == 210
    assert p_default["nextCursor"] is None

    p_zero = await svc.handle_app_list({"limit": 0}, session)  # type: ignore[arg-type]
    assert len(p_zero["data"]) == 1
    assert p_zero["nextCursor"] == "1"

    with pytest.raises(JsonRpcError) as over_exc:
        await svc.handle_app_list({"cursor": "211"}, session)  # type: ignore[arg-type]
    assert over_exc.value.code == INVALID_REQUEST
    assert over_exc.value.message == "cursor 211 exceeds total apps 210"

    for bad_limit in (-1, True, "5"):
        with pytest.raises(JsonRpcError) as bad_exc:
            await svc.handle_app_list({"limit": bad_limit}, session)  # type: ignore[arg-type]
        assert bad_exc.value.code == INVALID_PARAMS


# ---------------------------------------------------------------------------
# 7. skills/config/write & threadSection/* exact error messages
# ---------------------------------------------------------------------------

@pytest.mark.asyncio
async def test_skills_config_write_error_message_matches_codex_rs() -> None:
    svc = AppServerService.__new__(AppServerService)
    session = _DummySession()

    for params in ({}, {"enabled": True}, {"path": "/Volumes/D/skill-a", "name": "skill-a", "enabled": True}):
        with pytest.raises(JsonRpcError) as exc:
            await svc.handle_skills_config_write(params, session)  # type: ignore[arg-type]
        assert exc.value.code == INVALID_PARAMS
        assert exc.value.message == "skills/config/write requires exactly one of path or name"


@pytest.mark.asyncio
async def test_thread_section_crud_error_messages_match_codex_rs(tmp_path: Path) -> None:
    class _SectionHarness(eh.AppServerExtendedHandlersMixin):
        def __init__(self) -> None:
            self.repository = ConversationRepository(tmp_path / "conversations")

    harness = _SectionHarness()
    session = _DummySession()

    with pytest.raises(JsonRpcError) as exc:
        await harness.handle_thread_section_create({"name": "   "}, session)  # type: ignore[arg-type]
    assert exc.value.code == INVALID_PARAMS
    assert exc.value.message == "section name must not be empty"

    with pytest.raises(JsonRpcError) as exc:
        await harness.handle_thread_section_update({"sectionId": " ", "name": "Valid"}, session)  # type: ignore[arg-type]
    assert exc.value.code == INVALID_PARAMS
    assert exc.value.message == "sectionId must not be empty"

    with pytest.raises(JsonRpcError) as exc:
        await harness.handle_thread_section_update(
            {"sectionId": BUILTIN_PINNED_SECTION_ID, "name": "Renamed"},
            session,  # type: ignore[arg-type]
        )
    assert exc.value.code == INVALID_PARAMS
    assert exc.value.message == "the built-in pinned section cannot be renamed"

    with pytest.raises(JsonRpcError) as exc:
        await harness.handle_thread_section_update(
            {"sectionId": "missing-sec", "name": "Renamed"},
            session,  # type: ignore[arg-type]
        )
    assert exc.value.code == INVALID_PARAMS
    assert exc.value.message == "thread section not found: missing-sec"

    with pytest.raises(JsonRpcError) as exc:
        await harness.handle_thread_section_delete({"sectionId": ""}, session)  # type: ignore[arg-type]
    assert exc.value.code == INVALID_PARAMS
    assert exc.value.message == "sectionId must not be empty"

    with pytest.raises(JsonRpcError) as exc:
        await harness.handle_thread_section_delete(
            {"sectionId": BUILTIN_PINNED_SECTION_ID},
            session,  # type: ignore[arg-type]
        )
    assert exc.value.code == INVALID_PARAMS
    assert exc.value.message == "the built-in pinned section cannot be deleted"

    with pytest.raises(JsonRpcError) as exc:
        await harness.handle_thread_section_delete({"sectionId": "missing-sec"}, session)  # type: ignore[arg-type]
    assert exc.value.code == INVALID_PARAMS
    assert exc.value.message == "thread section not found: missing-sec"
