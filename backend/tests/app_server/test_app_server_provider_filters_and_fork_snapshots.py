"""Batch 28 parity tests for AppServer fallback_provider and fork_thread multi_agent_version.

Upstream references:
- codex-rs/app-server/src/request_processors/thread_processor.rs:2910-2919 (thread/list fallback_provider)
- codex-rs/app-server/src/request_processors/thread_processor.rs:3236-3261 (thread/read fallback_provider)
- codex-rs/app-server/src/request_processors/thread_processor.rs:6740-6795 (thread_from_stored_thread)
- codex-rs/rollout/src/list.rs:951-974 (ProviderMatcher empty provider matches default)
- codex-rs/state/src/runtime/threads.rs:1600-1609 (state DB literal model_provider IN filter)
- codex-rs/app-server/src/request_processors/thread_processor.rs:5634-5715 (fork multi_agent_version inheritance)
"""

from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from backend.app_server.service import AppServerService, _serialize_thread
from backend.config import AppConfig, LLMSettings
from backend.conversations.repository import ConversationRepository
from backend.services.codex_app_tools_service import execute_codex_app_tool
from backend.ws.execution_context import ConversationExecutionRegistry


class _DummySession:
    def __init__(self) -> None:
        self.notifications: list[tuple[str, dict[str, Any]]] = []

    async def notify(self, method: str, params: dict[str, Any]) -> None:
        self.notifications.append((method, params))


def _isolate_settings_env(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    cfg_dir = tmp_path / "cfg"
    cfg_dir.mkdir(parents=True, exist_ok=True)
    monkeypatch.setenv("MINICODE_CONFIG_DIR", str(cfg_dir))
    monkeypatch.setenv("MINICODE_STATE_ROOT", str(tmp_path / "state"))
    monkeypatch.setenv("MINICODE_CREDENTIALS_STORE", "file")
    monkeypatch.setenv("CODEX_CREDENTIALS_STORE", "file")


def _make_service(tmp_path: Path) -> AppServerService:
    ws = tmp_path / "ws"
    ws.mkdir(parents=True, exist_ok=True)
    repo = ConversationRepository(tmp_path / "conversations")
    return AppServerService(repository=repo, default_workspace=ws)


# ---------------------------------------------------------------------------
# 1. thread/list and thread/read fallback_provider parity
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_thread_list_and_read_apply_fallback_provider_without_changing_serialize_thread(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    sess = _DummySession()

    empty_rec = svc.repository.create_conversation(
        title="empty-provider-thread",
        workspace_root=str(svc.default_workspace),
        execution_cwd=str(svc.default_workspace),
        model_selection={},
    )
    explicit_rec = svc.repository.create_conversation(
        title="explicit-provider-thread",
        workspace_root=str(svc.default_workspace),
        execution_cwd=str(svc.default_workspace),
        model_selection={"provider": "custom-stored", "model": "m-1"},
    )

    # _serialize_thread contract remains unchanged (test_app_server_thread_serialization_and_defaults.py:165).
    assert _serialize_thread(empty_rec)["modelProvider"] == ""
    assert _serialize_thread(explicit_rec)["modelProvider"] == "custom-stored"

    monkeypatch.setattr("backend.app_server.service.get_active_provider_id", lambda _s: "anthropic")

    # thread/list fills empty stored modelProvider and preserves explicit values.
    listed = await svc.handle_thread_list({}, sess)
    by_id = {row["id"]: row for row in listed["data"]}
    assert by_id[empty_rec.id]["modelProvider"] == "anthropic"
    assert by_id[explicit_rec.id]["modelProvider"] == "custom-stored"

    # thread/read (unloaded) fills empty stored modelProvider and preserves explicit values.
    read_empty = (await svc.handle_thread_read({"threadId": empty_rec.id}, sess))["thread"]
    assert read_empty["modelProvider"] == "anthropic"
    assert read_empty["status"] == {"type": "notLoaded"}

    read_explicit = (await svc.handle_thread_read({"threadId": explicit_rec.id}, sess))["thread"]
    assert read_explicit["modelProvider"] == "custom-stored"

    # thread/read (loaded with live settings) retains fallback modelProvider while overlaying model.
    svc._loaded_threads[empty_rec.id] = 60.0
    rt = svc.thread_runtime(svc._store_id(), empty_rec.id)
    rt.last_thread_settings = {"model": "live-model-override"}
    read_loaded = (await svc.handle_thread_read({"threadId": empty_rec.id}, sess))["thread"]
    assert read_loaded["modelProvider"] == "anthropic"
    assert read_loaded["model"] == "live-model-override"

    # Fallback cascades to cfg.llm.provider and then "openai" when active provider id is empty.
    monkeypatch.setattr("backend.app_server.service.get_active_provider_id", lambda _s: "")
    monkeypatch.setattr(
        "backend.app_server.service.load_config",
        lambda **_kw: AppConfig(llm=LLMSettings(api_key="", provider="deepseek")),
    )
    assert (await svc.handle_thread_read({"threadId": empty_rec.id}, sess))["thread"]["modelProvider"] == "deepseek"

    monkeypatch.setattr(
        "backend.app_server.service.load_config",
        lambda **_kw: AppConfig(llm=LLMSettings(api_key="", provider="")),
    )
    assert (await svc.handle_thread_read({"threadId": empty_rec.id}, sess))["thread"]["modelProvider"] == "openai"

    await svc.shutdown()


@pytest.mark.asyncio
async def test_thread_list_model_providers_filter_and_lazy_config_resolution(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    sess = _DummySession()

    explicit_openai = svc.repository.create_conversation(
        title="explicit-openai",
        workspace_root=str(svc.default_workspace),
        execution_cwd=str(svc.default_workspace),
        model_selection={"provider": "openai", "model": "gpt-5"},
    )
    explicit_anthropic = svc.repository.create_conversation(
        title="explicit-anthropic",
        workspace_root=str(svc.default_workspace),
        execution_cwd=str(svc.default_workspace),
        model_selection={"provider": "anthropic", "model": "claude"},
    )

    load_calls = 0

    def _counting_load_config(**_kw: Any) -> AppConfig:
        nonlocal load_calls
        load_calls += 1
        return AppConfig(llm=LLMSettings(api_key="", provider="anthropic"))

    monkeypatch.setattr("backend.app_server.service.load_config", _counting_load_config)
    monkeypatch.setattr("backend.app_server.service.get_active_provider_id", lambda _s: "anthropic")

    # Lazy: no empty stored providers means load_config is never invoked.
    res_no_empty = await svc.handle_thread_list({}, sess)
    assert {row["id"] for row in res_no_empty["data"]} == {explicit_openai.id, explicit_anthropic.id}
    assert load_calls == 0

    read_no_empty = await svc.handle_thread_read({"threadId": explicit_openai.id}, sess)
    assert read_no_empty["thread"]["modelProvider"] == "openai"
    assert load_calls == 0

    empty_rec = svc.repository.create_conversation(
        title="empty-stored",
        workspace_root=str(svc.default_workspace),
        execution_cwd=str(svc.default_workspace),
        model_selection={},
    )

    # Default rollout path (useStateDbOnly=False): empty stored provider matches default provider.
    by_anthropic = await svc.handle_thread_list({"modelProviders": ["anthropic"]}, sess)
    by_anthropic_map = {row["id"]: row for row in by_anthropic["data"]}
    assert set(by_anthropic_map.keys()) == {explicit_anthropic.id, empty_rec.id}
    assert by_anthropic_map[empty_rec.id]["modelProvider"] == "anthropic"
    assert load_calls == 1

    # Non-matching filter excludes empty stored provider.
    by_openai = await svc.handle_thread_list({"modelProviders": ["openai"]}, sess)
    assert {row["id"] for row in by_openai["data"]} == {explicit_openai.id}

    # State DB path (useStateDbOnly=True): compares stored values literally (no fallback match).
    by_anthropic_db = await svc.handle_thread_list(
        {"modelProviders": ["anthropic"], "useStateDbOnly": True},
        sess,
    )
    assert {row["id"] for row in by_anthropic_db["data"]} == {explicit_anthropic.id}

    # Empty modelProviders list on state DB path still returns empty-stored row with fallback applied.
    all_db = await svc.handle_thread_list(
        {"modelProviders": [], "useStateDbOnly": True},
        sess,
    )
    all_db_map = {row["id"]: row for row in all_db["data"]}
    assert set(all_db_map.keys()) == {explicit_openai.id, explicit_anthropic.id, empty_rec.id}
    assert all_db_map[empty_rec.id]["modelProvider"] == "anthropic"

    await svc.shutdown()


# ---------------------------------------------------------------------------
# 2. codex_app_tools_service.fork_thread multi_agent_version propagation
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_fork_thread_propagates_live_app_server_multi_agent_version_and_persists_snapshot(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    sess = _DummySession()
    store_id = svc._store_id()
    bootstrap = SimpleNamespace(app_server=svc)

    # Create a subAgentThreadSpawn parent whose multi_agent_version lives ONLY on runtime.
    parent = svc.repository.create_conversation(
        title="live-v2-parent",
        workspace_root=str(svc.default_workspace),
        execution_cwd=str(svc.default_workspace),
        thread_source="subAgentThreadSpawn",
        context_snapshot={"other_key": "keep"},
    )
    parent_rt = svc.thread_runtime(store_id, parent.id)
    parent_rt.multi_agent_version = "v2"
    svc._loaded_threads[parent.id] = 60.0

    fork_res = await execute_codex_app_tool(
        "fork_thread",
        {"threadId": parent.id, "title": "forked-v2-child"},
        meta={"threadId": parent.id},
        repository=svc.repository,
        bootstrap=bootstrap,
    )
    child_id = fork_res["threadId"]

    # Live child runtime inherits multi_agent_version="v2".
    child_rt = svc._thread_runtimes.get((store_id, child_id))
    assert child_rt is not None
    assert child_rt.multi_agent_version == "v2"

    # Persisted child context_snapshot contains multi_agent_version="v2" and existing keys.
    child_rec = svc.repository.get_conversation(child_id)
    assert child_rec is not None
    assert child_rec.context_snapshot["multi_agent_version"] == "v2"
    assert child_rec.context_snapshot["other_key"] == "keep"

    # thread/read reflects v2 policy (canAcceptDirectInput is False) when loaded.
    svc._loaded_threads[child_id] = 60.0
    read_child = (await svc.handle_thread_read({"threadId": child_id}, sess))["thread"]
    assert read_child["canAcceptDirectInput"] is False

    # Persisted snapshot precedence: source snapshot "v1" beats live runtime "v2".
    snap_parent = svc.repository.create_conversation(
        title="snap-v1-parent",
        workspace_root=str(svc.default_workspace),
        execution_cwd=str(svc.default_workspace),
        thread_source="subAgentThreadSpawn",
        context_snapshot={"multi_agent_version": "v1", "marker": 42},
    )
    svc.thread_runtime(store_id, snap_parent.id).multi_agent_version = "v2"
    snap_fork = await execute_codex_app_tool(
        "fork_thread",
        {"threadId": snap_parent.id},
        repository=svc.repository,
        bootstrap=bootstrap,
    )
    snap_child_id = snap_fork["threadId"]
    assert svc._thread_runtimes[(store_id, snap_child_id)].multi_agent_version == "v1"
    snap_child_rec = svc.repository.get_conversation(snap_child_id)
    assert snap_child_rec is not None
    assert snap_child_rec.context_snapshot == {"multi_agent_version": "v1", "marker": 42}

    # Forked history with no multi_agent_version keeps the legacy v1 surface.
    plain_parent = svc.repository.create_conversation(
        title="plain-parent",
        workspace_root=str(svc.default_workspace),
        execution_cwd=str(svc.default_workspace),
        context_snapshot={},
    )
    plain_fork = await execute_codex_app_tool(
        "fork_thread",
        {"threadId": plain_parent.id},
        repository=svc.repository,
        bootstrap=bootstrap,
    )
    plain_child_id = plain_fork["threadId"]
    assert svc._thread_runtimes[(store_id, plain_child_id)].multi_agent_version == "v1"
    plain_child_rec = svc.repository.get_conversation(plain_child_id)
    assert plain_child_rec is not None
    assert plain_child_rec.context_snapshot["multi_agent_version"] == "v1"

    await svc.shutdown()


@pytest.mark.asyncio
async def test_fork_thread_propagates_ws_runtime_and_normalizes_legacy_snapshot_keys(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    repo = ConversationRepository(tmp_path / "conversations")
    store_id = repo.store_instance_id()
    registry = ConversationExecutionRegistry()
    ws_manager = SimpleNamespace(execution_contexts=registry)

    # ws_manager-only live parent runtime (no app_server).
    ws_parent = repo.create_conversation(
        title="ws-live-v2",
        workspace_root=str(tmp_path / "ws"),
        execution_cwd=str(tmp_path / "ws"),
        thread_source="subAgentThreadSpawn",
        context_snapshot={},
    )
    registry.thread_runtime(store_id, ws_parent.id).multi_agent_version = "v2"

    ws_fork = await execute_codex_app_tool(
        "fork_thread",
        {"threadId": ws_parent.id},
        repository=repo,
        ws_manager=ws_manager,
    )
    ws_child_id = ws_fork["threadId"]
    ws_child_rt = registry.thread_runtime_for(store_id, ws_child_id)
    assert ws_child_rt is not None
    assert ws_child_rt.multi_agent_version == "v2"
    ws_child_rec = repo.get_conversation(ws_child_id)
    assert ws_child_rec is not None
    assert ws_child_rec.context_snapshot["multi_agent_version"] == "v2"

    # Legacy camelCase / source_spawn_version keys normalize to multi_agent_version on fork.
    for key, value in (("multiAgentVersion", "v2"), ("source_spawn_version", "v1")):
        src = repo.create_conversation(
            title=f"legacy-{key}",
            workspace_root=str(tmp_path / "ws"),
            execution_cwd=str(tmp_path / "ws"),
            context_snapshot={key: value, "preserve": True},
        )
        res = await execute_codex_app_tool(
            "fork_thread",
            {"threadId": src.id},
            repository=repo,
            ws_manager=ws_manager,
        )
        forked_id = res["threadId"]
        forked_rec = repo.get_conversation(forked_id)
        assert forked_rec is not None
        assert forked_rec.context_snapshot["multi_agent_version"] == value
        assert forked_rec.context_snapshot["preserve"] is True
        forked_rt = registry.thread_runtime_for(store_id, forked_id)
        assert forked_rt is not None
        assert forked_rt.multi_agent_version == value
