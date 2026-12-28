"""Batch 25 W7 parity tests: sub-agent spawn metadata propagation & native runtime fields.

Cross-checked against /Volumes/D/MiniCode/.tmp/codex-src/codex-rs/:
1. `SessionSource::SubAgent(SubAgentSource::ThreadSpawn { ... })` metadata persistence
   (core/src/tools/handlers/multi_agents_common.rs:141-165;
    core/src/tools/handlers/multi_agents/spawn.rs:157-176;
    core/src/tools/handlers/multi_agents_v2/spawn.rs:158-162;
    app-server/src/request_processors/thread_summary.rs:138-163):
   - `ConversationRepository.create_conversation(...)` accepts optional `cli_version`,
     `originator`, `agent_nickname`, `agent_role` kwargs defaulting to `""`, trims them,
     persists them across cold repository reload, and preserves ephemeral behavior.
   - `execute_codex_app_tool("create_thread", ...)` sets `thread_source="subAgentThreadSpawn"`
     when called from a parent thread and propagates `agent_nickname`, `agent_role`,
     `cli_version`, and `originator` (explicit args/meta, inherited from parent, or
     resolved from unified package version / `bootstrap.app_server._default_originator`).
   - End-to-end spawn -> `thread/list` / `thread/read` exposes `parentThreadId`,
     `agentNickname`, `agentRole`, `cliVersion`, `originator`, and
     `source.subAgent.thread_spawn` (with `depth == 1` and nested `depth == 2`).
2. `ConversationThreadRuntime` native `multi_agent_version` & `agent_status`
   (core/src/codex_thread.rs:950,1263;
    core/src/session/mod.rs:1283,5008;
    app-server/src/request_processors/thread_enrichment.rs:14-90;
    app-server/src/request_processors/thread_input.rs:12-21):
   - `ConversationThreadRuntime` defines `multi_agent_version: str | None = None` and
     `agent_status: Any = None`.
   - `AppServerService` prefers these native runtime attributes over its fallback dicts
     `_thread_multi_agent_versions` / `_thread_agent_statuses` during `thread/list` and
     `thread/read` enrichment.
3. `_SubagentLLMResolution.spawn_version` preservation in `backend/tools/subagent_support.py`.
"""
from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from backend.app_server.service import _APP_SERVER_CLI_VERSION, AppServerService
from backend.config import load_config
from backend.conversations.repository import ConversationRepository
from backend.agent.model_execution import ModelExecutionSnapshot
from backend.services.codex_app_tools_service import execute_codex_app_tool
from backend.tests.app_server.test_app_server_prompt_and_shell_lifecycle import _isolate_settings_env
from backend.tools.subagent_support import _SubagentLLMResolution, _resolve_subagent_llm
from backend.workspace.recent_projects import RecentProjectStore
from backend.ws.execution_context import ConversationThreadRuntime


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


async def _noop_dispatcher(**_kwargs: Any) -> dict[str, Any]:
    return {"admitted": True, "turnId": "turn-b25", "deliveryMode": "started"}


# ---------------------------------------------------------------------------
# 1. ConversationRepository.create_conversation metadata kwargs & cold reload
# ---------------------------------------------------------------------------


def test_create_conversation_persists_spawn_metadata_and_defaults(tmp_path: Path) -> None:
    repo = ConversationRepository(tmp_path / "repo")

    # Existing callers omitting new kwargs remain compatible.
    plain = repo.create_conversation(title="plain")
    assert plain.cli_version == ""
    assert plain.originator == ""
    assert plain.agent_nickname == ""
    assert plain.agent_role == ""

    # Whitespace-only values normalize cleanly to "".
    ws_only = repo.create_conversation(
        title="ws-only",
        cli_version="   ",
        originator="\t",
        agent_nickname=" ",
        agent_role="\n",
    )
    assert (ws_only.cli_version, ws_only.originator, ws_only.agent_nickname, ws_only.agent_role) == (
        "",
        "",
        "",
        "",
    )

    spawned = repo.create_conversation(
        title="worker-child",
        thread_source="subAgentThreadSpawn",
        parent_conversation_id=plain.id,
        cli_version=" 0.2.4 ",
        originator=" codex_cli_rs ",
        agent_nickname=" Kepler ",
        agent_role=" explorer ",
    )
    assert spawned.thread_source == "subAgentThreadSpawn"
    assert spawned.cli_version == "0.2.4"
    assert spawned.originator == "codex_cli_rs"
    assert spawned.agent_nickname == "Kepler"
    assert spawned.agent_role == "explorer"

    # Verify cold reload from disk preserves all fields on both record and summary.
    cold = ConversationRepository(repo.storage_root)
    loaded = cold.get_conversation(spawned.id)
    assert loaded is not None
    assert loaded.thread_source == "subAgentThreadSpawn"
    assert loaded.parent_conversation_id == plain.id
    assert loaded.cli_version == "0.2.4"
    assert loaded.originator == "codex_cli_rs"
    assert loaded.agent_nickname == "Kepler"
    assert loaded.agent_role == "explorer"

    summary = cold.get_conversation_summary(spawned.id)
    assert summary is not None
    assert summary.cli_version == "0.2.4"
    assert summary.originator == "codex_cli_rs"
    assert summary.agent_nickname == "Kepler"
    assert summary.agent_role == "explorer"

    # Ephemeral live thread keeps metadata in memory without persisting to disk.
    eph = repo.create_conversation(
        title="eph-child",
        thread_source="subAgentThreadSpawn",
        parent_conversation_id=plain.id,
        cli_version="0.2.4",
        originator="codex_cli_rs",
        agent_nickname="Noether",
        agent_role="worker",
        ephemeral=True,
    )
    assert eph.agent_nickname == "Noether"
    assert eph.agent_role == "worker"
    assert cold.get_conversation(eph.id) is None
    assert repo.get_conversation_summary(eph.id).agent_nickname == "Noether"


# ---------------------------------------------------------------------------
# 2. End-to-end codex_app create_thread -> thread/list & thread/read parity
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_create_thread_spawn_propagates_metadata_to_thread_list_and_read(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    sess = _DummySession()

    await svc.handle_initialize(
        {"clientInfo": {"name": "codex_cli_rs", "version": "1.0.0"}},
        sess,
    )
    parent = (await svc.handle_thread_start({"cwd": str(svc.default_workspace)}, sess))["thread"]
    parent_id = parent["id"]
    bootstrap = SimpleNamespace(app_server=svc)

    # Top-level create_thread (no calling_thread_id) stays non-spawn "user".
    top = await execute_codex_app_tool(
        "create_thread",
        {"prompt": "Standalone check", "cwd": str(svc.default_workspace)},
        repository=svc.repository,
        bootstrap=bootstrap,
        turn_dispatcher=_noop_dispatcher,
    )
    top_rec = svc.repository.get_conversation(top["threadId"])
    assert top_rec is not None
    assert top_rec.thread_source == "user"
    assert top_rec.cli_version == _APP_SERVER_CLI_VERSION
    assert top_rec.originator == "codex_cli_rs"

    # Spawned child inherits cli_version & originator from parent and propagates nickname & role.
    child = await execute_codex_app_tool(
        "create_thread",
        {
            "prompt": "Explore the repo",
            "title": "Explorer child",
            "agentNickname": "Curie",
            "agentRole": "explorer",
        },
        meta={"threadId": parent_id},
        repository=svc.repository,
        bootstrap=bootstrap,
        turn_dispatcher=_noop_dispatcher,
    )
    child_id = child["threadId"]

    # Nested spawn (grandchild) passes metadata via `meta` to verify depth=2 and meta fallback.
    grandchild = await execute_codex_app_tool(
        "create_thread",
        {"prompt": "Verify leaf behavior", "title": "Worker grandchild"},
        meta={
            "threadId": child_id,
            "agent_nickname": "Turing",
            "agent_role": "worker",
            "cli_version": "0.2.4",
            "originator": "custom_originator",
        },
        repository=svc.repository,
        bootstrap=bootstrap,
        turn_dispatcher=_noop_dispatcher,
    )
    grandchild_id = grandchild["threadId"]

    # Cold reload ensures disk persistence before reading via app-server RPCs.
    svc.repository = ConversationRepository(svc.repository.storage_root)

    listed = (await svc.handle_thread_list({"sourceKinds": ["subAgentThreadSpawn"]}, sess))["data"]
    by_id = {row["id"]: row for row in listed}
    assert set(by_id) == {child_id, grandchild_id}

    child_row = by_id[child_id]
    assert child_row["parentThreadId"] == parent_id
    assert child_row["agentNickname"] == "Curie"
    assert child_row["agentRole"] == "explorer"
    assert child_row["cliVersion"] == _APP_SERVER_CLI_VERSION
    assert child_row["originator"] == "codex_cli_rs"
    assert child_row["source"] == {
        "subAgent": {
            "thread_spawn": {
                "parent_thread_id": parent_id,
                "depth": 1,
                "agent_path": None,
                "agent_nickname": "Curie",
                "agent_role": "explorer",
            }
        }
    }

    grandchild_row = by_id[grandchild_id]
    assert grandchild_row["parentThreadId"] == child_id
    assert grandchild_row["agentNickname"] == "Turing"
    assert grandchild_row["agentRole"] == "worker"
    assert grandchild_row["cliVersion"] == "0.2.4"
    assert grandchild_row["originator"] == "custom_originator"
    assert grandchild_row["source"]["subAgent"]["thread_spawn"]["depth"] == 2

    # thread/read matches thread/list projection.
    child_read = (await svc.handle_thread_read({"threadId": child_id}, sess))["thread"]
    assert child_read["parentThreadId"] == parent_id
    assert child_read["agentNickname"] == "Curie"
    assert child_read["agentRole"] == "explorer"
    assert child_read["cliVersion"] == _APP_SERVER_CLI_VERSION
    assert child_read["originator"] == "codex_cli_rs"
    assert child_read["source"] == child_row["source"]


# ---------------------------------------------------------------------------
# 3. ConversationThreadRuntime native multi_agent_version & agent_status
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_runtime_native_multi_agent_version_and_agent_status_precedence(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    sess = _DummySession()

    parent = svc.repository.create_conversation(
        title="parent",
        workspace_root=str(svc.default_workspace),
        execution_cwd=str(svc.default_workspace),
    )
    child = svc.repository.create_conversation(
        title="spawned-child",
        workspace_root=str(svc.default_workspace),
        execution_cwd=str(svc.default_workspace),
        thread_source="subAgentThreadSpawn",
        parent_conversation_id=parent.id,
        agent_nickname="Euler",
        agent_role="worker",
        cli_version=_APP_SERVER_CLI_VERSION,
        originator="codex_cli_rs",
    )

    store_id = svc._store_id()
    runtime = ConversationThreadRuntime(store_identity=store_id, conversation_id=child.id)
    assert runtime.multi_agent_version is None
    assert runtime.agent_status is None
    svc._thread_runtimes[(store_id, child.id)] = runtime
    svc._loaded_threads[child.id] = object()

    # When native runtime fields are None, fallback dicts are still consulted.
    svc._thread_multi_agent_versions[child.id] = "v2"
    svc._thread_agent_statuses[child.id] = "completed"
    assert svc._resolve_thread_multi_agent_version(child.id, runtime) == "v2"
    assert svc._resolve_thread_agent_status(child.id, runtime) == "completed"

    # Native runtime fields take precedence over fallback dicts.
    runtime.multi_agent_version = "v1"
    runtime.agent_status = "running"
    listed = (await svc.handle_thread_list({"sourceKinds": ["subAgentThreadSpawn"]}, sess))["data"]
    row = next(r for r in listed if r["id"] == child.id)
    assert row["status"] == {"type": "active", "activeFlags": []}
    assert row["canAcceptDirectInput"] is True

    read_res = (await svc.handle_thread_read({"threadId": child.id}, sess))["thread"]
    assert read_res["canAcceptDirectInput"] is True
    # _enrich_loaded_threads() (service.py:9155-9196) runs on thread/list and thread/search
    # (extended_handlers.py:399-401, matching thread_processor.rs:2921,3049).
    # handle_thread_read (service.py:9215+) intentionally does not call _enrich_loaded_threads(),
    # so agent_status is overlaid on thread/list and thread/search only.
    assert read_res["status"] == {"type": "idle"}

    # v2 disables direct input; errored forces systemError on thread/list.
    runtime.multi_agent_version = "v2"
    runtime.agent_status = {"errored": "boom"}
    listed_err = (await svc.handle_thread_list({"sourceKinds": ["subAgentThreadSpawn"]}, sess))["data"]
    row_err = next(r for r in listed_err if r["id"] == child.id)
    assert row_err["status"] == {"type": "systemError"}
    assert row_err["canAcceptDirectInput"] is False
    read_err = (await svc.handle_thread_read({"threadId": child.id}, sess))["thread"]
    assert read_err["canAcceptDirectInput"] is False

    # shutdown forces notLoaded and leaves canAcceptDirectInput unset (None) on thread/list.
    runtime.agent_status = "shutdown"
    listed_down = (await svc.handle_thread_list({"sourceKinds": ["subAgentThreadSpawn"]}, sess))["data"]
    row_down = next(r for r in listed_down if r["id"] == child.id)
    assert row_down["status"] == {"type": "notLoaded"}
    assert row_down["canAcceptDirectInput"] is None

    # Non-spawn thread is unaffected even if its runtime carries agent_status / version.
    parent_rt = ConversationThreadRuntime(
        store_identity=store_id,
        conversation_id=parent.id,
        multi_agent_version="v1",
        agent_status={"errored": "ignored"},
    )
    svc._thread_runtimes[(store_id, parent.id)] = parent_rt
    svc._loaded_threads[parent.id] = object()
    parent_listed = (await svc.handle_thread_list({}, sess))["data"]
    parent_row = next(r for r in parent_listed if r["id"] == parent.id)
    assert parent_row["status"] != {"type": "systemError"}
    assert parent_row["canAcceptDirectInput"] is None
    parent_read = (await svc.handle_thread_read({"threadId": parent.id}, sess))["thread"]
    assert parent_read["status"] != {"type": "systemError"}
    assert parent_read["canAcceptDirectInput"] is True


# ---------------------------------------------------------------------------
# 4. _SubagentLLMResolution carries spawn_version cleanly
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_resolve_subagent_llm_preserves_spawn_version(tmp_path: Path) -> None:
    cfg = load_config(cwd=tmp_path)
    empty_res = _SubagentLLMResolution(
        llm=object(),
        config=cfg,
        provider="openai",
        model="gpt-5",
        effort="low",
    )
    assert empty_res.spawn_version == ""

    fake_llm = SimpleNamespace(
        _settings=SimpleNamespace(provider="openai", model="gpt-5", reasoning_effort="low")
    )
    snapshot = ModelExecutionSnapshot(
        llm=fake_llm,
        config=cfg,
        provider="openai",
        model="gpt-5",
        thinking_level="low",
        available_models=(),
        model_info=None,
        model_runtime=None,
    )
    resolution = await _resolve_subagent_llm(
        fake_llm,
        parent_metadata={},
        model_execution=snapshot,
        agent_type="explorer",
        workspace_root=tmp_path,
        build_adapter=False,
        multi_agent_version="v2",
    )
    assert resolution.spawn_version == "v2"
    assert resolution.source_role_name == "explorer"
    assert resolution.nickname_candidates
