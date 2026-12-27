"""Batch 26 W7 parity tests: `thread/search` enrichment & runtime lifecycle writers.

Cross-checked against /Volumes/D/MiniCode/.tmp/codex-src/codex-rs/:
1. `thread/search` enrichment (NOT `thread/read`):
   - `app-server/src/request_processors/thread_processor.rs:3049-3054` calls
     `enrich_loaded_threads` on paginated `thread/search` results (`result.thread`),
     matching `thread/list` (`thread_processor.rs:2921-2926`).
   - `app-server/src/request_processors/thread_enrichment.rs:14-90`:
     overlays watched status, live settings (`model`, `reasoningEffort`, `environments`),
     sub-agent `agent_status` (`running` / `pending_init` / `interrupted` / `completed` /
     `errored` / `shutdown` / `not_found`), and `canAcceptDirectInput` (`v1` -> True,
     `v2` -> False, unset -> None).
   - Non-spawn threads stay unaffected by `agent_status` and leave `canAcceptDirectInput=None`.
   - `handle_thread_read` remains untouched (does not call `_enrich_loaded_threads`).
2. `ConversationThreadRuntime.multi_agent_version` & `agent_status` lifecycle writers:
   - `core/src/agent/status.rs:1-31` & `app-server/src/request_processors/thread_processor.rs:5634-5715`:
     written during `handle_thread_start`, `handle_thread_resume` (cold), `handle_thread_fork`
     (inheriting `multi_agent_version` from source runtime), and `_notify_thread_status_changed`
     transitions; fallback dicts still work when no owner runtime exists.
   - Cleared cleanly from both owner runtime and fallback dicts on `notLoaded`,
     `_close_and_drop_thread_runtime`, `_unload_idle_thread`, `_teardown_archived_thread`,
     `handle_thread_delete`, and `shutdown`.
"""
from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from backend.app_server.service import AppServerService
from backend.conversations.repository import ConversationRepository
from backend.tests.test_app_server_prompt_and_shell_lifecycle import _isolate_settings_env
from backend.workspace.recent_projects import RecentProjectStore


class _DummySession:
    def __init__(self) -> None:
        self.notifications: list[tuple[str, dict[str, Any]]] = []
        self._after_response: list[Any] = []

    async def notify(self, method: str, params: dict[str, Any]) -> None:
        self.notifications.append((method, params))

    def after_response(self, cb: Any) -> None:
        self._after_response.append(cb)


def _make_service(tmp_path: Path) -> AppServerService:
    ws = tmp_path / "ws"
    ws.mkdir(parents=True, exist_ok=True)
    return AppServerService(
        repository=ConversationRepository(tmp_path / "repo"),
        default_workspace=ws,
        project_store=RecentProjectStore(tmp_path / "recent_projects.json"),
    )


def _seed_thread(
    svc: AppServerService,
    *,
    title: str,
    summary: str = "",
    thread_source: str = "vscode",
    parent_conversation_id: str = "",
    context_snapshot: dict[str, Any] | None = None,
    model_selection: dict[str, str] | None = None,
) -> Any:
    rec = svc.repository.create_conversation(
        title=title,
        workspace_root=str(svc.default_workspace),
        execution_cwd=str(svc.default_workspace),
        thread_source=thread_source,
        parent_conversation_id=parent_conversation_id,
    )
    if summary:
        rec.summary = summary
    if model_selection is not None:
        rec.model_selection = dict(model_selection)
    if context_snapshot is not None:
        rec.context_snapshot = dict(context_snapshot)
    if summary or model_selection is not None or context_snapshot is not None:
        svc.repository.save_conversation(rec)
    return rec


# ---------------------------------------------------------------------------
# 1. thread/search enrichment parity (matching thread/list, NOT thread/read)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("agent_status", "watched_status", "multi_agent_version", "expected_status", "expected_direct"),
    [
        ("running", None, "v1", {"type": "active", "activeFlags": []}, True),
        ("pending_init", None, "v2", {"type": "idle"}, False),
        ("interrupted", None, "v1", {"type": "idle"}, True),
        ({"completed": "done"}, None, "v1", {"type": "idle"}, True),
        ({"errored": "boom"}, None, "v1", {"type": "systemError"}, True),
        ({"errored": "boom"}, {"type": "idle"}, "v2", {"type": "systemError"}, False),
        ("shutdown", None, "v1", {"type": "notLoaded"}, None),
        ("not_found", {"type": "active", "activeFlags": []}, "v1", {"type": "notLoaded"}, None),
        (
            "running",
            {"type": "active", "activeFlags": ["waitingOnApproval"]},
            "v1",
            {"type": "active", "activeFlags": ["waitingOnApproval"]},
            True,
        ),
        ("completed", {"type": "active", "activeFlags": []}, "v2", {"type": "active", "activeFlags": []}, False),
        ("running", None, None, {"type": "active", "activeFlags": []}, None),
    ],
)
async def test_thread_search_enriches_spawned_agent_status_and_direct_input(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    agent_status: Any,
    watched_status: dict[str, Any] | None,
    multi_agent_version: str | None,
    expected_status: dict[str, Any],
    expected_direct: bool | None,
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    sess = _DummySession()

    parent = _seed_thread(svc, title="parent alpha")
    child = _seed_thread(
        svc,
        title="child searchneedle",
        summary="spawned worker matching searchneedle",
        thread_source="subAgentThreadSpawn",
        parent_conversation_id=parent.id,
        model_selection={"provider": "openai", "model": "gpt-persisted", "reasoning_effort": "medium"},
    )
    svc._loaded_threads[child.id] = 60.0
    owner = svc.thread_runtime(svc._store_id(), child.id)
    owner.agent_status = agent_status
    owner.multi_agent_version = multi_agent_version
    owner.last_thread_settings = {
        "model": "gpt-live-search",
        "effort": "high",
        "environments": [{"kind": "local"}],
    }
    if watched_status is not None:
        svc._thread_status_cache[child.id] = dict(watched_status)

    searched = await svc.handle_thread_search({"searchTerm": "searchneedle"}, sess)
    assert len(searched["data"]) == 1
    thread = searched["data"][0]["thread"]
    assert thread["id"] == child.id
    assert thread["source"]["subAgent"]["thread_spawn"]["parent_thread_id"] == parent.id
    assert thread["source"]["subAgent"]["thread_spawn"]["depth"] == 1
    assert thread["status"] == expected_status
    assert thread["canAcceptDirectInput"] is expected_direct
    assert thread["model"] == "gpt-live-search"
    assert thread["reasoningEffort"] == "high"
    assert thread["environments"] == [{"kind": "local"}]

    # Cross-check parity with thread/list for the exact same spawned child.
    listed = {
        row["id"]: row
        for row in (await svc.handle_thread_list({"sourceKinds": ["subAgentThreadSpawn"]}, sess))["data"]
    }
    assert listed[child.id]["status"] == thread["status"]
    assert listed[child.id]["canAcceptDirectInput"] is thread["canAcceptDirectInput"]
    assert listed[child.id]["model"] == thread["model"]
    assert listed[child.id]["reasoningEffort"] == thread["reasoningEffort"]

    # handle_thread_read must remain untouched (no agent_status enrichment).
    if agent_status == {"errored": "boom"}:
        read_thread = (await svc.handle_thread_read({"threadId": child.id}, sess))["thread"]
        expected_read_status = watched_status if watched_status is not None else {"type": "idle"}
        assert read_thread["status"] == expected_read_status


@pytest.mark.asyncio
async def test_thread_search_enrichment_unloaded_watched_not_loaded_non_spawn_and_fallback(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    sess = _DummySession()

    unloaded = _seed_thread(
        svc,
        title="unloaded kwmark",
        model_selection={"provider": "openai", "model": "gpt-persisted", "reasoning_effort": "low"},
    )
    watched_nl = _seed_thread(
        svc,
        title="watchednl kwmark",
        model_selection={"provider": "openai", "model": "gpt-persisted", "reasoning_effort": "low"},
    )
    svc._loaded_threads[watched_nl.id] = 60.0
    svc._thread_status_cache[watched_nl.id] = {"type": "notLoaded"}
    wnl_owner = svc.thread_runtime(svc._store_id(), watched_nl.id)
    wnl_owner.last_thread_settings = {"model": "gpt-should-not-apply", "effort": "high"}

    non_spawn = _seed_thread(
        svc,
        title="nonspawn kwmark",
        model_selection={"provider": "openai", "model": "gpt-persisted", "reasoning_effort": "low"},
    )
    svc._loaded_threads[non_spawn.id] = 60.0
    ns_owner = svc.thread_runtime(svc._store_id(), non_spawn.id)
    ns_owner.agent_status = {"errored": "ignored-for-non-spawn"}
    ns_owner.multi_agent_version = "v2"
    ns_owner.last_thread_settings = {"model": "gpt-nonspawn-live", "effort": "high"}

    # Non-matching grandparent/parent still preserves nested depth=2 on grandchild search result.
    grandparent = _seed_thread(svc, title="root-only")
    parent = _seed_thread(
        svc,
        title="middle-only",
        thread_source="subAgentThreadSpawn",
        parent_conversation_id=grandparent.id,
    )
    grandchild = _seed_thread(
        svc,
        title="grandchild kwmark",
        thread_source="subAgentThreadSpawn",
        parent_conversation_id=parent.id,
    )
    svc._loaded_threads[grandchild.id] = 60.0
    # Exercise fallback dicts when no owner runtime exists.
    svc._thread_agent_statuses[grandchild.id] = "running"
    svc._thread_multi_agent_versions[grandchild.id] = "v2"

    # Disable FTS path on a second scan to confirm fallback scan also enriches.
    for use_fts in (True, False):
        if not use_fts:
            monkeypatch.setattr(svc.repository, "search_threads_fts", None)
        res = await svc.handle_thread_search({"searchTerm": "kwmark"}, sess)
        by_id = {entry["thread"]["id"]: entry["thread"] for entry in res["data"]}
        assert set(by_id) == {unloaded.id, watched_nl.id, non_spawn.id, grandchild.id}

        assert by_id[unloaded.id]["status"] == {"type": "notLoaded"}
        assert by_id[unloaded.id]["model"] == "gpt-persisted"
        assert by_id[unloaded.id]["canAcceptDirectInput"] is None

        assert by_id[watched_nl.id]["status"] == {"type": "notLoaded"}
        assert by_id[watched_nl.id]["model"] == "gpt-persisted"
        assert by_id[watched_nl.id]["canAcceptDirectInput"] is None

        assert by_id[non_spawn.id]["status"] == {"type": "idle"}
        assert by_id[non_spawn.id]["model"] == "gpt-nonspawn-live"
        assert by_id[non_spawn.id]["reasoningEffort"] == "high"
        assert by_id[non_spawn.id]["canAcceptDirectInput"] is None

        assert by_id[grandchild.id]["source"]["subAgent"]["thread_spawn"]["depth"] == 2
        assert by_id[grandchild.id]["status"] == {"type": "active", "activeFlags": []}
        assert by_id[grandchild.id]["canAcceptDirectInput"] is False


# ---------------------------------------------------------------------------
# 2. ConversationThreadRuntime lifecycle writers & cleanup
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_runtime_writers_on_start_resume_fork_and_status_transitions(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    sess = _DummySession()
    store_id = svc._store_id()
    ws = str(svc.default_workspace)

    # 1. handle_thread_start writes pending_init and explicit multiAgentVersion only to owner.
    started_plain = (await svc.handle_thread_start({"cwd": ws}, sess))["thread"]
    plain_rt = svc._thread_runtimes[(store_id, started_plain["id"])]
    assert plain_rt.agent_status == "pending_init"
    assert plain_rt.multi_agent_version is None
    assert started_plain["id"] not in svc._thread_agent_statuses
    assert started_plain["id"] not in svc._thread_multi_agent_versions

    started_v2 = (await svc.handle_thread_start({"cwd": ws, "multiAgentVersion": "v2"}, sess))["thread"]
    v2_rt = svc._thread_runtimes[(store_id, started_v2["id"])]
    assert v2_rt.agent_status == "pending_init"
    assert v2_rt.multi_agent_version == "v2"
    assert started_v2["id"] not in svc._thread_multi_agent_versions

    # 2. _notify_thread_status_changed transitions owner.agent_status cleanly.
    await svc._notify_thread_status_changed(started_v2["id"], {"type": "active", "activeFlags": []}, trigger_session=sess)
    assert v2_rt.agent_status == "running"

    await svc._notify_thread_status_changed(started_v2["id"], {"type": "idle"}, trigger_session=sess)
    assert v2_rt.agent_status == "completed"

    # Explicit interrupted status is preserved across idle notification.
    await svc._notify_thread_status_changed(started_v2["id"], {"type": "active", "activeFlags": []}, trigger_session=sess)
    svc._set_thread_agent_status(started_v2["id"], "interrupted", owner=v2_rt)
    await svc._notify_thread_status_changed(started_v2["id"], {"type": "idle"}, trigger_session=sess)
    assert v2_rt.agent_status == "interrupted"

    # Explicit errored detail dict is preserved across systemError notification.
    svc._set_thread_agent_status(started_v2["id"], {"errored": "provider timeout"}, owner=v2_rt)
    await svc._notify_thread_status_changed(started_v2["id"], {"type": "systemError"}, trigger_session=sess)
    assert v2_rt.agent_status == {"errored": "provider timeout"}

    # Plain systemError without pre-set detail writes "errored".
    await svc._notify_thread_status_changed(started_plain["id"], {"type": "systemError"}, trigger_session=sess)
    assert plain_rt.agent_status == "errored"

    # 3. handle_thread_fork inherits multi_agent_version from source runtime & sets pending_init.
    forked = (await svc.handle_thread_fork({"threadId": started_v2["id"], "cwd": ws}, sess))["thread"]
    fork_rt = svc._thread_runtimes[(store_id, forked["id"])]
    assert fork_rt.multi_agent_version == "v2"
    assert fork_rt.agent_status == "pending_init"

    # 4. Cold handle_thread_resume reads persisted context_snapshot.multi_agent_version.
    seeded_snap = _seed_thread(
        svc,
        title="persisted-v2-spawn",
        thread_source="subAgentThreadSpawn",
        parent_conversation_id=started_plain["id"],
        context_snapshot={"multi_agent_version": "v2"},
    )
    resumed_snap = (await svc.handle_thread_resume({"threadId": seeded_snap.id, "cwd": ws}, sess))["thread"]
    snap_rt = svc._thread_runtimes[(store_id, seeded_snap.id)]
    assert snap_rt.multi_agent_version == "v2"
    assert snap_rt.agent_status == "pending_init"
    assert resumed_snap["canAcceptDirectInput"] is False

    # Seeded spawned thread without explicit metadata stays multi_agent_version=None / canAcceptDirectInput=None.
    seeded_bare = _seed_thread(
        svc,
        title="bare-spawn",
        thread_source="subAgentThreadSpawn",
        parent_conversation_id=started_v2["id"],
    )
    resumed_bare = (await svc.handle_thread_resume({"threadId": seeded_bare.id, "cwd": ws}, sess))["thread"]
    bare_rt = svc._thread_runtimes[(store_id, seeded_bare.id)]
    assert bare_rt.multi_agent_version is None
    assert bare_rt.agent_status == "pending_init"
    assert resumed_bare["canAcceptDirectInput"] is None

    # 5. Fallback dicts are still written & cleared when no owner runtime exists.
    orphan_id = "orphan-no-runtime"
    svc._set_thread_multi_agent_version(orphan_id, "v1")
    svc._set_thread_agent_status(orphan_id, "running")
    assert svc._thread_multi_agent_versions[orphan_id] == "v1"
    assert svc._thread_agent_statuses[orphan_id] == "running"
    await svc._notify_thread_status_changed(orphan_id, {"type": "notLoaded"}, force=True, trigger_session=sess)
    assert orphan_id not in svc._thread_multi_agent_versions
    assert orphan_id not in svc._thread_agent_statuses


@pytest.mark.asyncio
async def test_runtime_agent_state_cleared_on_unload_not_loaded_archive_delete_and_shutdown(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    sess = _DummySession()
    store_id = svc._store_id()
    ws = str(svc.default_workspace)

    # A. notLoaded clears owner runtime & fallback dicts.
    t_nl = (await svc.handle_thread_start({"cwd": ws, "multiAgentVersion": "v2"}, sess))["thread"]["id"]
    rt_nl = svc._thread_runtimes[(store_id, t_nl)]
    svc._thread_multi_agent_versions[t_nl] = "stale-v1"
    svc._thread_agent_statuses[t_nl] = "running"
    await svc._notify_thread_status_changed(t_nl, {"type": "notLoaded"}, force=True, trigger_session=sess)
    assert rt_nl.multi_agent_version is None
    assert rt_nl.agent_status is None
    assert t_nl not in svc._thread_multi_agent_versions
    assert t_nl not in svc._thread_agent_statuses

    # B. _unload_idle_thread clears owner runtime (including retained ref) & fallback dicts.
    t_unload = (await svc.handle_thread_start({"cwd": ws, "multiAgentVersion": "v1"}, sess))["thread"]["id"]
    rt_unload = svc._thread_runtimes[(store_id, t_unload)]
    rt_unload.agent_status = "completed"
    svc._thread_multi_agent_versions[t_unload] = "v1"
    svc._thread_agent_statuses[t_unload] = "completed"
    svc._unsubscribe_thread(t_unload)
    assert await svc._unload_idle_thread(t_unload) is True
    assert (store_id, t_unload) not in svc._thread_runtimes
    assert rt_unload.multi_agent_version is None
    assert rt_unload.agent_status is None
    assert t_unload not in svc._thread_multi_agent_versions
    assert t_unload not in svc._thread_agent_statuses

    # C. _teardown_archived_thread clears owner runtime & fallback dicts.
    t_arch = (await svc.handle_thread_start({"cwd": ws, "multiAgentVersion": "v2"}, sess))["thread"]["id"]
    rt_arch = svc._thread_runtimes[(store_id, t_arch)]
    rt_arch.agent_status = "running"
    svc._thread_multi_agent_versions[t_arch] = "v2"
    svc._thread_agent_statuses[t_arch] = "running"
    await svc._teardown_archived_thread(t_arch, store_id=store_id, ws_manager=None)
    assert (store_id, t_arch) not in svc._thread_runtimes
    assert rt_arch.multi_agent_version is None
    assert rt_arch.agent_status is None
    assert t_arch not in svc._thread_multi_agent_versions
    assert t_arch not in svc._thread_agent_statuses

    # D. handle_thread_delete clears owner runtime & fallback dicts.
    t_del = (await svc.handle_thread_start({"cwd": ws, "multiAgentVersion": "v2"}, sess))["thread"]["id"]
    rt_del = svc._thread_runtimes[(store_id, t_del)]
    rt_del.agent_status = "completed"
    svc._thread_multi_agent_versions[t_del] = "v2"
    svc._thread_agent_statuses[t_del] = "completed"
    await svc.handle_thread_delete({"threadId": t_del}, sess)
    assert (store_id, t_del) not in svc._thread_runtimes
    assert rt_del.multi_agent_version is None
    assert rt_del.agent_status is None
    assert t_del not in svc._thread_multi_agent_versions
    assert t_del not in svc._thread_agent_statuses

    # E. shutdown clears remaining owner runtimes & fallback dicts.
    t_shut = (await svc.handle_thread_start({"cwd": ws, "multiAgentVersion": "v1"}, sess))["thread"]["id"]
    rt_shut = svc._thread_runtimes[(store_id, t_shut)]
    rt_shut.agent_status = "running"
    svc._thread_multi_agent_versions[t_shut] = "v1"
    svc._thread_agent_statuses[t_shut] = "running"
    await svc.shutdown()
    assert not svc._thread_runtimes
    assert rt_shut.multi_agent_version is None
    assert rt_shut.agent_status is None
    assert not svc._thread_multi_agent_versions
    assert not svc._thread_agent_statuses
