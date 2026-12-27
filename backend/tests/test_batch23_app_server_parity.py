"""Batch 23 W7 parity tests for TurnToolOutput serde errors, enrich_loaded_threads, and metadata persistence.

Cross-checked against /Volumes/D/MiniCode/.tmp/codex-src/codex-rs/:
1. `TurnToolOutput` non-`name` serde errors
   (app-server-protocol/src/protocol/v2/turn.rs:160-167;
    app-server/src/message_processor.rs:121-126;
    app-server/src/request_processors/turn_processor.rs:562-571):
   - Non-object `toolOutput`, non-string `namespace`, and non-bool `retain`
     (including explicit `null` on `#[serde(default)] pub retain: bool`) fail
     with `INVALID_REQUEST` (-32600) and serde-formatted `"Invalid request: ..."`
     messages before `turn_processor.rs:563` checks nonempty `input`.
2. `enrich_loaded_threads` overlay on `thread/list`
   (app-server/src/request_processors/thread_processor.rs:2920-2926;
    app-server/src/request_processors/thread_enrichment.rs:14-90;
    app-server/src/request_processors.rs:622-635;
    app-server/src/thread_status.rs:287-301):
   - Unloaded threads stay `{"type": "notLoaded"}` with persisted settings.
   - Loaded threads surface live `status` (`idle`, `active` with flags,
     `systemError`, or active-turn promotion from `idle`) and overlay live
     `model`, `reasoningEffort`, and `environments`.
3. Persistence & population of `cli_version`, `originator`, `agent_nickname`,
   `agent_role` (+ `thread_rollout.py` `thread_spawn` metadata):
   - `handle_initialize` captures first non-excluded `clientInfo.name`
     (initialize_processor.rs:19,129,170-185).
   - `thread/start` persists `cli_version` and `originator` on
     `ConversationRecord`/`ConversationSummary` across restart and through
     SQLite directory `useStateDbOnly=True` without any DDL schema migration.
   - Legacy records / SQLite JSON rows lacking the 4 fields deserialize cleanly.
   - `session_source` projects `agent_nickname` and `agent_role` into
     `subAgent.thread_spawn` (thread_summary.rs:138-163).
   - `getConversationSummary` uses persisted `cli_version` with fallback to
     `_APP_SERVER_CLI_VERSION`.
"""
from __future__ import annotations

import asyncio
import json
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from backend.app_server.protocol import INVALID_REQUEST, JsonRpcError
from backend.app_server.service import _APP_SERVER_CLI_VERSION, AppServerService
from backend.app_server.thread_rollout import session_source
from backend.app_server.turn_bridge import ActiveTurn, validate_and_normalize_tool_output
from backend.conversations.models import ConversationRecord, ConversationSummary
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
    title: str = "batch23",
    model_selection: dict[str, str] | None = None,
    thread_source: str = "user",
    parent_conversation_id: str = "",
) -> ConversationRecord:
    rec = svc.repository.create_conversation(
        title=title,
        workspace_root=str(svc.default_workspace),
        execution_cwd=str(svc.default_workspace),
        model_selection=model_selection or {},
        thread_source=thread_source,
        parent_conversation_id=parent_conversation_id,
    )
    svc.repository.save_conversation(rec)
    return rec


# ---------------------------------------------------------------------------
# 1. TurnToolOutput non-name serde error parity (INVALID_REQUEST -32600)
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("raw_tool_output", "expected_message"),
    [
        # Non-object toolOutput (Option<Box<TurnToolOutput>>).
        ("hello", 'Invalid request: invalid type: string "hello", expected struct TurnToolOutput'),
        (42, "Invalid request: invalid type: integer `42`, expected struct TurnToolOutput"),
        (True, "Invalid request: invalid type: boolean `true`, expected struct TurnToolOutput"),
        (2.5, "Invalid request: invalid type: floating point `2.5`, expected struct TurnToolOutput"),
        (["a"], "Invalid request: invalid type: sequence, expected struct TurnToolOutput"),
        # Non-string namespace (Option<String>).
        ({"name": "fn", "namespace": 7, "output": "ok"}, "Invalid request: invalid type: integer `7`, expected a string"),
        ({"name": "fn", "namespace": False, "output": "ok"}, "Invalid request: invalid type: boolean `false`, expected a string"),
        ({"name": "fn", "namespace": 1.25, "output": "ok"}, "Invalid request: invalid type: floating point `1.25`, expected a string"),
        ({"name": "fn", "namespace": ["ns"], "output": "ok"}, "Invalid request: invalid type: sequence, expected a string"),
        ({"name": "fn", "namespace": {"k": "v"}, "output": "ok"}, "Invalid request: invalid type: map, expected a string"),
        # Non-bool retain (#[serde(default)] pub retain: bool — null is invalid!).
        ({"name": "fn", "retain": None, "output": "ok"}, "Invalid request: invalid type: null, expected a boolean"),
        ({"name": "fn", "retain": "true", "output": "ok"}, 'Invalid request: invalid type: string "true", expected a boolean'),
        ({"name": "fn", "retain": 1, "output": "ok"}, "Invalid request: invalid type: integer `1`, expected a boolean"),
        ({"name": "fn", "retain": 0.5, "output": "ok"}, "Invalid request: invalid type: floating point `0.5`, expected a boolean"),
        ({"name": "fn", "retain": [True], "output": "ok"}, "Invalid request: invalid type: sequence, expected a boolean"),
        ({"name": "fn", "retain": {"v": 1}, "output": "ok"}, "Invalid request: invalid type: map, expected a boolean"),
    ],
)
@pytest.mark.asyncio
async def test_turn_tool_output_non_name_serde_errors_return_invalid_request(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    raw_tool_output: Any,
    expected_message: str,
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    sess = _DummySession()
    rec = _seed_thread(svc)

    # Serde runs before !input.is_empty() check (message_processor.rs:125 before turn_processor.rs:563).
    for non_empty in (False, True):
        with pytest.raises(ValueError) as vexc:
            validate_and_normalize_tool_output(raw_tool_output, has_non_empty_input=non_empty)
        assert str(vexc.value) == expected_message

    with pytest.raises(JsonRpcError) as rpc_exc:
        await svc.handle_turn_start(
            {
                "threadId": rec.id,
                "input": [{"type": "text", "text": "hi"}],
                "toolOutput": raw_tool_output,
            },
            sess,
        )
    assert rpc_exc.value.code == INVALID_REQUEST == -32600
    assert rpc_exc.value.message == expected_message


def test_turn_tool_output_valid_namespace_and_retain_defaults() -> None:
    omitted = validate_and_normalize_tool_output({"name": "fn", "output": "ok"}, has_non_empty_input=False)
    assert omitted is not None
    assert omitted["namespace"] is None
    assert omitted["retain"] is False

    explicit = validate_and_normalize_tool_output(
        {"name": "fn", "namespace": None, "retain": True, "output": "ok"},
        has_non_empty_input=False,
    )
    assert explicit is not None
    assert explicit["namespace"] is None
    assert explicit["retain"] is True

    # Valid serde with empty name still triggers nonempty input check first (turn_processor.rs:563).
    with pytest.raises(ValueError) as exc:
        validate_and_normalize_tool_output({"name": "", "output": "ok"}, has_non_empty_input=True)
    assert str(exc.value) == "`toolOutput` cannot be combined with nonempty `input`"


# ---------------------------------------------------------------------------
# 2. enrich_loaded_threads overlay on thread/list
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_thread_list_enriches_loaded_threads_with_live_status_and_settings(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    sess = _DummySession()
    ws = str(svc.default_workspace)

    cold = _seed_thread(
        svc,
        title="cold",
        model_selection={"provider": "openai", "model": "gpt-persisted", "reasoning_effort": "low"},
    )
    loaded_idle = (await svc.handle_thread_start({"cwd": ws, "model": "gpt-idle"}, sess))["thread"]
    loaded_active = (await svc.handle_thread_start({"cwd": ws, "model": "gpt-start"}, sess))["thread"]
    loaded_flagged = (await svc.handle_thread_start({"cwd": ws, "model": "gpt-flag"}, sess))["thread"]
    loaded_error = (await svc.handle_thread_start({"cwd": ws, "model": "gpt-err"}, sess))["thread"]

    # Mutate live owner settings for loaded_active (and leave persisted record stale).
    live_envs = [{"environmentId": "local", "cwd": Path(ws).resolve().as_uri()}]
    active_owner = svc.thread_runtime(svc._store_id(), loaded_active["id"])
    active_owner.last_thread_settings = {
        "model": "gpt-live-override",
        "effort": "high",
        "environments": live_envs,
    }
    # Active turn in _active_turns promotes idle -> active (thread_status.rs:287-301).
    svc._active_turns[(loaded_active["id"], "turn_live_1")] = ActiveTurn(
        thread_id=loaded_active["id"],
        turn_id="turn_live_1",
        cancel_event=asyncio.Event(),
    )
    # Cached activeFlags and systemError are preserved verbatim.
    svc._thread_status_cache[loaded_flagged["id"]] = {
        "type": "active",
        "activeFlags": ["waitingOnApproval"],
    }
    svc._thread_status_cache[loaded_error["id"]] = {"type": "systemError"}

    # Even if a cold thread somehow has stale last_thread_settings, unloaded stays untouched.
    cold_owner = svc.thread_runtime(svc._store_id(), cold.id)
    cold_owner.last_thread_settings = {
        "model": "gpt-should-not-leak",
        "effort": "xhigh",
        "environments": live_envs,
    }

    listed = await svc.handle_thread_list({}, sess)
    by_id = {t["id"]: t for t in listed["data"]}

    # Unloaded thread keeps persisted state and status=notLoaded.
    assert by_id[cold.id]["status"] == {"type": "notLoaded"}
    assert by_id[cold.id]["model"] == "gpt-persisted"
    assert by_id[cold.id]["reasoningEffort"] == "low"
    assert by_id[cold.id]["environments"] is None

    # Loaded idle thread surfaces idle status.
    assert by_id[loaded_idle["id"]]["status"] == {"type": "idle"}

    # Loaded active thread promotes idle->active and overlays live model/effort/environments.
    assert by_id[loaded_active["id"]]["status"] == {"type": "active", "activeFlags": []}
    assert by_id[loaded_active["id"]]["model"] == "gpt-live-override"
    assert by_id[loaded_active["id"]]["reasoningEffort"] == "high"
    assert by_id[loaded_active["id"]]["environments"] == live_envs

    # Cached activeFlags and systemError are preserved.
    assert by_id[loaded_flagged["id"]]["status"] == {
        "type": "active",
        "activeFlags": ["waitingOnApproval"],
    }
    assert by_id[loaded_error["id"]]["status"] == {"type": "systemError"}

    # Unloading loaded_active reverts thread/list to notLoaded and clears live overlay.
    svc._active_turns.pop((loaded_active["id"], "turn_live_1"), None)
    svc._loaded_threads.pop(loaded_active["id"], None)
    svc._thread_status_cache.pop(loaded_active["id"], None)
    after_unload = {t["id"]: t for t in (await svc.handle_thread_list({}, sess))["data"]}
    assert after_unload[loaded_active["id"]]["status"] == {"type": "notLoaded"}
    assert after_unload[loaded_active["id"]]["model"] == "gpt-start"
    assert after_unload[loaded_active["id"]]["environments"] is None


# ---------------------------------------------------------------------------
# 3. Persistence & population of cli_version, originator, agent_nickname, agent_role
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_originator_and_cli_version_persist_across_restart_and_sqlite_directory(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    sess = _DummySession()
    ws = str(svc.default_workspace)

    # Non-originating client names must NOT become default originator (initialize_processor.rs:19).
    await svc.handle_initialize({"clientInfo": {"name": "codex_app_server_daemon", "version": "1.0"}}, sess)
    assert svc._default_originator == ""
    await svc.handle_initialize({"clientInfo": {"name": "codex-backend", "version": "1.0"}}, sess)
    assert svc._default_originator == ""

    # First originating client sticks; subsequent originating clients do not overwrite.
    await svc.handle_initialize({"clientInfo": {"name": "codex_cli_rs", "version": "1.2.3"}}, sess)
    await svc.handle_initialize({"clientInfo": {"name": "other_client", "version": "2.0.0"}}, sess)
    assert svc._default_originator == "codex_cli_rs"

    started = (await svc.handle_thread_start({"cwd": ws}, sess))["thread"]
    tid = started["id"]
    assert started["cliVersion"] == _APP_SERVER_CLI_VERSION
    assert started["originator"] == "codex_cli_rs"

    # Persist custom agent metadata on the record and verify round-trip through repo + SQLite directory.
    rec = svc.repository.get_conversation(tid)
    assert rec is not None
    assert rec.cli_version == _APP_SERVER_CLI_VERSION
    assert rec.originator == "codex_cli_rs"
    rec.agent_nickname = "ember"
    rec.agent_role = "explorer"
    rec.cli_version = "0.2.4"
    svc.repository.save_conversation(rec)

    # Restart a fresh service over the same storage root.
    svc2 = _make_service(tmp_path)
    read_res = (await svc2.handle_thread_read({"threadId": tid}, sess))["thread"]
    assert read_res["cliVersion"] == "0.2.4"
    assert read_res["originator"] == "codex_cli_rs"
    assert read_res["agentNickname"] == "ember"
    assert read_res["agentRole"] == "explorer"

    for use_db in (False, True):
        listed = (await svc2.handle_thread_list({"useStateDbOnly": use_db}, sess))["data"]
        row = next(t for t in listed if t["id"] == tid)
        assert row["cliVersion"] == "0.2.4"
        assert row["originator"] == "codex_cli_rs"
        assert row["agentNickname"] == "ember"
        assert row["agentRole"] == "explorer"

    # Materialize rollout path and verify getConversationSummary reads persisted cli_version.
    from backend.app_server.thread_rollout import rollout_path

    rpath = rollout_path(svc2._store_id(), tid)
    rpath.parent.mkdir(parents=True, exist_ok=True)
    rpath.write_text('{"type":"session_meta"}\n', encoding="utf-8")
    summary_res = await svc2.handle_get_conversation_summary({"conversationId": tid}, sess)
    assert summary_res["summary"]["cliVersion"] == "0.2.4"


def test_legacy_record_and_sqlite_directory_migration_compatibility(tmp_path: Path) -> None:
    repo = ConversationRepository(tmp_path / "repo")
    # Build a legacy dict without cli_version / originator / agent_nickname / agent_role.
    legacy_payload = {
        "id": "conv_legacy_meta_001",
        "title": "legacy",
        "created_at": "2026-01-01T00:00:00+00:00",
        "updated_at": "2026-01-01T00:00:00+00:00",
        "thread_source": "vscode",
        "workspace_root": str(tmp_path),
        "execution_cwd": str(tmp_path),
    }
    summary = ConversationSummary.from_dict(legacy_payload)
    record = ConversationRecord.from_dict(legacy_payload)
    assert (summary.cli_version, summary.originator, summary.agent_nickname, summary.agent_role) == ("", "", "", "")
    assert (record.cli_version, record.originator, record.agent_nickname, record.agent_role) == ("", "", "", "")

    # Force SQLite directory creation, then strip the 4 new keys from stored JSON payload
    # to simulate an existing pre-Batch-23 .conversation-directory.sqlite3 database.
    seeded = repo.create_conversation(title="pre-b23", workspace_root=str(tmp_path), execution_cwd=str(tmp_path))
    repo.save_conversation(seeded)
    try:
        _ = repo.directory.page({})
        with repo.directory.connect() as conn:
            row = conn.execute("SELECT payload FROM threads WHERE id=?", (seeded.id,)).fetchone()
            assert row is not None
            decoded = json.loads(row[0])
            for key in ("cli_version", "originator", "agent_nickname", "agent_role"):
                decoded.pop(key, None)
            conn.execute("UPDATE threads SET payload=? WHERE id=?", (json.dumps(decoded), seeded.id))

        page = repo.directory.page({})
        raw_item = next(item for item in page["data"] if item["id"] == seeded.id)
        reloaded = ConversationSummary.from_dict(raw_item)
        assert (reloaded.cli_version, reloaded.originator, reloaded.agent_nickname, reloaded.agent_role) == ("", "", "", "")
    finally:
        repo.directory.close()


def test_session_source_projects_agent_metadata_for_thread_spawn() -> None:
    parent = SimpleNamespace(
        id="conv_parent",
        thread_source="cli",
        parent_conversation_id="",
        agent_nickname="",
        agent_role="",
    )
    child_with_meta = SimpleNamespace(
        id="conv_child_meta",
        thread_source="subAgentThreadSpawn",
        parent_conversation_id="conv_parent",
        agent_nickname="atlas",
        agent_role="researcher",
    )
    child_empty_meta = SimpleNamespace(
        id="conv_child_empty",
        thread_source="subAgentThreadSpawn",
        parent_conversation_id="conv_parent",
        agent_nickname="",
        agent_role="",
    )
    rows = {parent.id: parent, child_with_meta.id: child_with_meta, child_empty_meta.id: child_empty_meta}

    assert session_source(child_with_meta, rows.get) == {
        "subAgent": {
            "thread_spawn": {
                "parent_thread_id": "conv_parent",
                "depth": 1,
                "agent_path": None,
                "agent_nickname": "atlas",
                "agent_role": "researcher",
            }
        }
    }
    assert session_source(child_empty_meta, rows.get) == {
        "subAgent": {
            "thread_spawn": {
                "parent_thread_id": "conv_parent",
                "depth": 1,
                "agent_path": None,
                "agent_nickname": None,
                "agent_role": None,
            }
        }
    }


def test_cli_version_audit_documents_mismatch_with_pyproject() -> None:
    pyproject_text = Path("pyproject.toml").read_text(encoding="utf-8")
    assert 'version = "0.2.4"' in pyproject_text
    # Currently pinned to 0.1.0 to match handle_initialize userAgent; unifying both
    # to pyproject.toml (0.2.4) mirrors upstream env!("CARGO_PKG_VERSION").
    assert _APP_SERVER_CLI_VERSION == "0.1.0"
