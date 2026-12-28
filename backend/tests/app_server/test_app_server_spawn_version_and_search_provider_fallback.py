"""Batch 27 W7 parity tests: spawn-time multi_agent_version, thread/search fallback_provider, and turn_bridge runtime transitions.

Cross-checked against /Volumes/D/MiniCode/.tmp/codex-src/codex-rs/:
1. Spawn-time `multi_agent_version` propagation
   (core/src/thread_manager.rs:2154-2201,
    core/src/codex_thread.rs:1494-1497,
    app-server/src/request_processors/thread_enrichment.rs:14-90):
   - `execute_codex_app_tool("create_thread", ...)` resolves `multi_agent_version`
     (explicit arg/meta -> parent live `ConversationThreadRuntime` -> parent persisted
     `context_snapshot` -> config feature flags via `source_spawn_version`).
   - Stamps the resolved value onto the spawned child's persisted `context_snapshot`
     and live `ConversationThreadRuntime` before `_dispatch_cross_thread_turn`.
   - Rolls back both conversation and newly created runtime entry on dispatch failure.
2. `handle_thread_search` empty `modelProvider` fallback
   (app-server/src/request_processors/thread_processor.rs:3036-3046,
    thread_from_stored_thread at 6791-6795):
   - Empty stored `modelProvider` falls back to configured active provider on both
     `AppServerService` (`_serialize_thread_for_service`) and standalone mixin paths,
     while explicit stored providers are preserved unchanged.
3. End-to-end stubbed-LLM `turn_bridge.run_thread_turn`:
   - `ConversationThreadRuntime.agent_status` transitions across `turn/started`
     (`"running"`) -> `completed` (`"completed"`), `interrupted` (`"interrupted"`),
     and `failed` (`{"errored": ...}`).
   - Spawn-stamped `multi_agent_version` persists on the live runtime through all
     transitions and surfaces via `thread/search` and `thread/list`.
"""
from __future__ import annotations

import asyncio
from copy import deepcopy
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from backend.agent.message import AgentEvent
from backend.app_server import extended_handlers as eh
from backend.app_server.service import AppServerService
from backend.app_server.turn_bridge import ActiveTurn, run_thread_turn
from backend.config import AppConfig, LLMSettings
from backend.conversations.repository import ConversationRepository
from backend.services.codex_app_tools_service import execute_codex_app_tool
from backend.tests.app_server.test_app_server_prompt_and_shell_lifecycle import _isolate_settings_env
from backend.tools.registry import ToolRegistry
from backend.workspace.recent_projects import RecentProjectStore


class _DummySession:
    def __init__(self) -> None:
        self.notifications: list[tuple[str, dict[str, Any]]] = []
        self._after_response: list[Any] = []

    async def notify(self, method: str, params: dict[str, Any]) -> None:
        self.notifications.append((method, deepcopy(params)))

    def after_response(self, cb: Any) -> None:
        self._after_response.append(cb)


def _make_service(tmp_path: Path, *, llm_factory: Any = None) -> AppServerService:
    ws = tmp_path / "ws"
    ws.mkdir(parents=True, exist_ok=True)
    return AppServerService(
        repository=ConversationRepository(tmp_path / "repo"),
        default_workspace=ws,
        project_store=RecentProjectStore(tmp_path / "recent_projects.json"),
        llm_factory=llm_factory,
    )


async def _noop_dispatcher(**_kwargs: Any) -> dict[str, Any]:
    return {"admitted": True, "turnId": "turn-b27", "deliveryMode": "started"}


# ---------------------------------------------------------------------------
# 1. Spawn-time multi_agent_version propagation in create_thread
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_create_thread_stamps_multi_agent_version_on_snapshot_and_live_runtime(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    sess = _DummySession()
    store_id = svc._store_id()
    ws = str(svc.default_workspace)
    bootstrap = SimpleNamespace(app_server=svc)

    # Top-level create_thread without explicit version does not stamp multi_agent_version.
    top = await execute_codex_app_tool(
        "create_thread",
        {"prompt": "standalone", "cwd": ws},
        repository=svc.repository,
        bootstrap=bootstrap,
        turn_dispatcher=_noop_dispatcher,
    )
    top_rec = svc.repository.get_conversation(top["threadId"])
    assert top_rec is not None
    assert not (top_rec.context_snapshot or {}).get("multi_agent_version")
    assert (store_id, top["threadId"]) not in svc._thread_runtimes

    # Parent with live runtime multi_agent_version="v2" passes it to child and grandchild.
    parent = (await svc.handle_thread_start({"cwd": ws, "multiAgentVersion": "v2"}, sess))["thread"]
    parent_id = parent["id"]
    assert svc._thread_runtimes[(store_id, parent_id)].multi_agent_version == "v2"

    seen_during_dispatch: list[str | None] = []

    async def _capturing_dispatcher(**kwargs: Any) -> dict[str, Any]:
        rt = svc._thread_runtimes.get((store_id, kwargs["target_id"]))
        seen_during_dispatch.append(getattr(rt, "multi_agent_version", None))
        return {"admitted": True, "turnId": "turn-b27-cap", "deliveryMode": "started"}

    child = await execute_codex_app_tool(
        "create_thread",
        {"prompt": "child v2 worker", "title": "childv2marker", "agentNickname": "Noether", "agentRole": "worker"},
        meta={"threadId": parent_id},
        repository=svc.repository,
        bootstrap=bootstrap,
        turn_dispatcher=_capturing_dispatcher,
    )
    child_id = child["threadId"]
    assert seen_during_dispatch == ["v2"]

    child_rec = svc.repository.get_conversation(child_id)
    assert child_rec is not None
    assert child_rec.context_snapshot["multi_agent_version"] == "v2"
    assert svc._thread_runtimes[(store_id, child_id)].multi_agent_version == "v2"

    # Explicit override beats parent live runtime version.
    child_v1 = await execute_codex_app_tool(
        "create_thread",
        {"prompt": "explicit v1 override", "title": "childv1marker", "multiAgentVersion": "v1"},
        meta={"threadId": parent_id},
        repository=svc.repository,
        bootstrap=bootstrap,
        turn_dispatcher=_noop_dispatcher,
    )
    child_v1_id = child_v1["threadId"]
    child_v1_rec = svc.repository.get_conversation(child_v1_id)
    assert child_v1_rec is not None
    assert child_v1_rec.context_snapshot["multi_agent_version"] == "v1"
    assert svc._thread_runtimes[(store_id, child_v1_id)].multi_agent_version == "v1"

    # Grandchild inherits parent's live v2 runtime.
    grandchild = await execute_codex_app_tool(
        "create_thread",
        {"prompt": "nested v2", "title": "nestedv2marker"},
        meta={"threadId": child_id, "spawn_version": ""},
        repository=svc.repository,
        bootstrap=bootstrap,
        turn_dispatcher=_noop_dispatcher,
    )
    grandchild_id = grandchild["threadId"]
    assert svc._thread_runtimes[(store_id, grandchild_id)].multi_agent_version == "v2"
    grandchild_rec = svc.repository.get_conversation(grandchild_id)
    assert grandchild_rec is not None
    assert grandchild_rec.context_snapshot["multi_agent_version"] == "v2"

    # Live thread/search & thread/list surface canAcceptDirectInput from stamped runtime.
    svc._loaded_threads[child_id] = 60.0
    svc._loaded_threads[child_v1_id] = 60.0
    searched_v2 = await svc.handle_thread_search({"searchTerm": "childv2marker"}, sess)
    assert len(searched_v2["data"]) == 1
    assert searched_v2["data"][0]["thread"]["id"] == child_id
    assert searched_v2["data"][0]["thread"]["canAcceptDirectInput"] is False
    searched_v1 = await svc.handle_thread_search({"searchTerm": "childv1marker"}, sess)
    assert len(searched_v1["data"]) == 1
    assert searched_v1["data"][0]["thread"]["id"] == child_v1_id
    assert searched_v1["data"][0]["thread"]["canAcceptDirectInput"] is True

    # Cold reload + thread/resume still restores persisted context_snapshot.multi_agent_version.
    cold_svc = _make_service(tmp_path)
    resumed = (await cold_svc.handle_thread_resume({"threadId": grandchild_id, "cwd": ws}, sess))["thread"]
    assert cold_svc._thread_runtimes[(cold_svc._store_id(), grandchild_id)].multi_agent_version == "v2"
    assert resumed["canAcceptDirectInput"] is False


@pytest.mark.asyncio
async def test_create_thread_multi_agent_version_parent_snapshot_config_fallback_and_rollback(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    store_id = svc._store_id()
    ws = str(svc.default_workspace)
    bootstrap = SimpleNamespace(app_server=svc)

    # Parent with no live runtime but persisted context_snapshot.multi_agent_version="v2".
    snap_parent = svc.repository.create_conversation(
        title="snap-parent",
        workspace_root=ws,
        context_snapshot={"multi_agent_version": "v2"},
    )
    from_snap = await execute_codex_app_tool(
        "create_thread",
        {"prompt": "inherit from snapshot"},
        meta={"threadId": snap_parent.id},
        repository=svc.repository,
        bootstrap=bootstrap,
        turn_dispatcher=_noop_dispatcher,
    )
    snap_child_rec = svc.repository.get_conversation(from_snap["threadId"])
    assert snap_child_rec is not None
    assert snap_child_rec.context_snapshot["multi_agent_version"] == "v2"
    assert svc._thread_runtimes[(store_id, from_snap["threadId"])].multi_agent_version == "v2"

    # Bare parent falls back to config feature flags (default multi_agent=True -> "v1").
    bare_parent = svc.repository.create_conversation(title="bare-parent", workspace_root=ws)
    from_cfg = await execute_codex_app_tool(
        "create_thread",
        {"prompt": "inherit from config default"},
        meta={"threadId": bare_parent.id},
        repository=svc.repository,
        bootstrap=bootstrap,
        turn_dispatcher=_noop_dispatcher,
    )
    cfg_child_rec = svc.repository.get_conversation(from_cfg["threadId"])
    assert cfg_child_rec is not None
    assert cfg_child_rec.context_snapshot["multi_agent_version"] == "v1"
    assert svc._thread_runtimes[(store_id, from_cfg["threadId"])].multi_agent_version == "v1"

    # Failed dispatch rolls back conversation, newly created runtime, and fallback dict.
    before_ids = {row.id for row in svc.repository.list_conversations()}
    before_rt_keys = set(svc._thread_runtimes.keys())

    async def _failing_dispatcher(**_kwargs: Any) -> dict[str, Any]:
        raise RuntimeError("dispatch boom")

    with pytest.raises(RuntimeError, match="dispatch boom"):
        await execute_codex_app_tool(
            "create_thread",
            {"prompt": "should rollback", "multiAgentVersion": "v2"},
            meta={"threadId": snap_parent.id},
            repository=svc.repository,
            bootstrap=bootstrap,
            turn_dispatcher=_failing_dispatcher,
        )

    assert {row.id for row in svc.repository.list_conversations()} == before_ids
    assert set(svc._thread_runtimes.keys()) == before_rt_keys
    assert not svc._thread_multi_agent_versions


# ---------------------------------------------------------------------------
# 2. handle_thread_search fallback_provider parity
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_handle_thread_search_applies_configured_fallback_provider_for_empty_stored_provider(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    sess = _DummySession()

    empty_rec = svc.repository.create_conversation(
        title="emptyprovider searchtok",
        workspace_root=str(svc.default_workspace),
        execution_cwd=str(svc.default_workspace),
        model_selection={},
    )
    explicit_rec = svc.repository.create_conversation(
        title="explicitprovider searchtok",
        workspace_root=str(svc.default_workspace),
        execution_cwd=str(svc.default_workspace),
        model_selection={"provider": "custom-stored", "model": "m-1"},
    )

    monkeypatch.setattr("backend.app_server.service.get_active_provider_id", lambda _s: "anthropic")
    monkeypatch.setattr("backend.app_server.extended_handlers.get_active_provider_id", lambda _s: "anthropic")

    # AppServerService path (_serialize_thread_for_service returns modelProvider="" when empty).
    res = await svc.handle_thread_search({"searchTerm": "searchtok"}, sess)
    by_id = {entry["thread"]["id"]: entry["thread"] for entry in res["data"]}
    assert by_id[empty_rec.id]["modelProvider"] == "anthropic"
    assert by_id[explicit_rec.id]["modelProvider"] == "custom-stored"

    # Standalone mixin fallback path (no _serialize_thread_for_service).
    class _StandaloneSearch(eh.AppServerExtendedHandlersMixin):
        def __init__(self) -> None:
            self.default_workspace = svc.default_workspace
            hits = [
                {
                    "summary": SimpleNamespace(
                        id="s-empty",
                        title="standalone searchtok empty",
                        summary="empty",
                        archived=False,
                        created_at=1_700_000_010,
                        updated_at=1_700_000_010,
                        model_selection={},
                        execution_cwd=str(svc.default_workspace),
                        workspace_root=str(svc.default_workspace),
                    ),
                    "preview": "empty",
                    "snippet": "empty",
                },
                {
                    "summary": SimpleNamespace(
                        id="s-explicit",
                        title="standalone searchtok explicit",
                        summary="explicit",
                        archived=False,
                        created_at=1_700_000_009,
                        updated_at=1_700_000_009,
                        model_selection={"provider": "gcp"},
                        execution_cwd=str(svc.default_workspace),
                        workspace_root=str(svc.default_workspace),
                    ),
                    "preview": "explicit",
                    "snippet": "explicit",
                },
            ]
            self.repository = SimpleNamespace(
                search_threads_fts=lambda _term, *, archived=False: [] if archived else list(hits)
            )

    standalone = _StandaloneSearch()
    s_res = await standalone.handle_thread_search({"searchTerm": "searchtok"}, sess)  # type: ignore[arg-type]
    s_by_id = {entry["thread"]["id"]: entry["thread"] for entry in s_res["data"]}
    assert s_by_id["s-empty"]["modelProvider"] == "anthropic"
    assert s_by_id["s-explicit"]["modelProvider"] == "gcp"


# ---------------------------------------------------------------------------
# 3. End-to-end stubbed-LLM turn_bridge.run_thread_turn runtime transitions
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("outcome", "expected_status", "expected_agent_status"),
    [
        ("completed", "completed", "completed"),
        ("interrupted", "interrupted", "interrupted"),
        ("failed", "failed", {"errored": "stub provider boom"}),
    ],
)
async def test_run_thread_turn_updates_runtime_agent_status_and_preserves_multi_agent_version(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    outcome: str,
    expected_status: str,
    expected_agent_status: Any,
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path, llm_factory=lambda _cfg: object())
    sess = _DummySession()
    store_id = svc._store_id()
    ws = str(svc.default_workspace)
    bootstrap = SimpleNamespace(app_server=svc)

    # Spawn a v2 child thread via create_thread so multi_agent_version is stamped at spawn time.
    parent = (await svc.handle_thread_start({"cwd": ws, "multiAgentVersion": "v2"}, sess))["thread"]
    child = await execute_codex_app_tool(
        "create_thread",
        {"prompt": "run turn", "title": f"turnchild-{outcome}"},
        meta={"threadId": parent["id"]},
        repository=svc.repository,
        bootstrap=bootstrap,
        turn_dispatcher=_noop_dispatcher,
    )
    tid = child["threadId"]
    runtime = svc._thread_runtimes[(store_id, tid)]
    assert runtime.multi_agent_version == "v2"
    svc._loaded_threads[tid] = 60.0
    svc._subscribe_thread(tid, sess)

    observed_during_turn: list[tuple[Any, Any]] = []
    active = ActiveTurn(tid, f"turn-{outcome}", asyncio.Event(), cwd=svc.default_workspace)

    class _StubSDK:
        closed = False

        async def query(self, _prompt: str, **_kwargs: Any):
            observed_during_turn.append((runtime.agent_status, runtime.multi_agent_version))
            if outcome == "completed":
                yield AgentEvent.agent_message_delta("ok reply", item_id="reply-ok")
                yield AgentEvent.done(status="completed")
            elif outcome == "interrupted":
                active.cancel_event.set()
                yield AgentEvent.done(status="cancelled")
            else:
                yield AgentEvent.error("stub provider boom", recoverable=False)
                yield AgentEvent.done(status="failed", reason="api_error")

        async def aclose(self) -> None:
            self.closed = True

    stub_sdk = _StubSDK()
    config = AppConfig(llm=LLMSettings(api_key=""))
    monkeypatch.setattr("backend.config.load_config", lambda **_: config)
    monkeypatch.setattr("backend.sdk.create_session", lambda **_: stub_sdk)
    monkeypatch.setattr("backend.services.tool_registry_factory.build_tool_registry", lambda *_, **__: ToolRegistry())

    await run_thread_turn(
        session=sess,
        service=svc,
        thread_id=tid,
        turn_id=active.turn_id,
        params={"input": [{"type": "text", "text": f"Check {outcome}"}]},
        active_turn=active,
    )

    assert stub_sdk.closed is True
    # At turn/started (before query yields terminal event), agent_status is "running" and mav stays "v2".
    assert observed_during_turn == [("running", "v2")]
    # After turn completion, agent_status matches exact upstream AgentStatus representation.
    assert runtime.agent_status == expected_agent_status
    assert runtime.multi_agent_version == "v2"

    completed = [params["turn"] for method, params in sess.notifications if method == "turn/completed"]
    assert len(completed) == 1
    assert completed[0]["status"] == expected_status

    # thread/search and thread/list agree on projected status & canAcceptDirectInput.
    searched = await svc.handle_thread_search({"searchTerm": f"turnchild-{outcome}"}, sess)
    assert len(searched["data"]) == 1
    s_thread = searched["data"][0]["thread"]
    expected_wire_status = {"type": "systemError"} if outcome == "failed" else {"type": "idle"}
    assert s_thread["status"] == expected_wire_status
    assert s_thread["canAcceptDirectInput"] is False

    listed = {
        row["id"]: row
        for row in (await svc.handle_thread_list({"sourceKinds": ["subAgentThreadSpawn"]}, sess))["data"]
    }
    assert listed[tid]["status"] == expected_wire_status
    assert listed[tid]["canAcceptDirectInput"] is False
    await svc.shutdown()
