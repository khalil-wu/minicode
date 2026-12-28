"""Batch 22 W7 parity tests for AppServer Thread fields, Git URL status, and toolOutput.name serde errors.

Cross-checked against /Volumes/D/MiniCode/.tmp/codex-src/codex-rs/:
1. `Thread` struct unconditional serialization
   (app-server-protocol/src/protocol/v2/thread_data.rs:205-299;
    app-server/src/request_processors/thread_processor.rs:6740-6815, 6951-7005):
   - `struct Thread` has zero `skip_serializing_if` attributes; all 33 upstream
     fields (including nullable `environments`, `extra`, `model`, `reasoningEffort`,
     `path`, `originator`, `canAcceptDirectInput`, `agentNickname`, `agentRole`,
     and non-nullable `status`, `cliVersion`, `source`, `modelProvider`) must be
     present on `_serialize_thread`, `thread/start`, `thread/read`, `thread/list`,
     and `thread/metadata/update`.
   - `_thread_lifecycle_response` populates `reasoningEffort` and
     `canAcceptDirectInput` (`True` for loaded non-spawned threads, `None` for
     spawned threads until `multi_agent_version` is tracked).
2. `SanitizedGitUrl` bare local filesystem path status
   (protocol/src/sanitized_git_url.rs:26-114; Cargo.lock:8593-8594):
   - `file:///path/to/repo.git` is accepted and credential-sanitized.
   - Bare local filesystem paths (e.g. `/path/to/repo.git`, `./repo.git`,
     `../repo.git`) are currently rejected because `gix-url 0.40.0` crate source
     is not available locally on `/Volumes/D` to confirm exact edge-case rules
     (tracked as a Batch 23 gap).
3. `turn/start` `toolOutput.name` serde deserialization parity
   (app-server-protocol/src/protocol/v2/turn.rs:160-167;
    app-server/src/message_processor.rs:121-126;
    app-server/src/error_code.rs:3;
    app-server/src/request_processors/turn_processor.rs:568-570):
   - Missing `name`, `name: null`, and non-string `name` (`bool`/`int`/`float`/`list`/`dict`)
     all fail with `INVALID_REQUEST` (-32600) `"Invalid request: ..."`.
   - Empty `name: ""` fails with `INVALID_REQUEST` (-32600) ``"`toolOutput.name` must not be empty"``.
   - Non-empty whitespace `name` is accepted verbatim.
"""
from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from backend.app_server.protocol import INVALID_REQUEST, JsonRpcError
from backend.app_server.service import (
    _APP_SERVER_CLI_VERSION,
    AppServerService,
    _sanitize_git_origin_url,
    _serialize_thread,
)
from backend.app_server.turn_bridge import validate_and_normalize_tool_output
from backend.conversations.repository import ConversationRepository
from backend.tests.app_server.test_app_server_prompt_and_shell_lifecycle import _isolate_settings_env
from backend.workspace.recent_projects import RecentProjectStore

# Exact 33 wire fields of codex-rs/app-server-protocol/src/protocol/v2/thread_data.rs:205-299.
UPSTREAM_THREAD_FIELDS = frozenset(
    {
        "id",
        "environments",
        "extra",
        "sessionId",
        "forkedFromId",
        "attachedToThreadId",
        "parentThreadId",
        "preview",
        "ephemeral",
        "section",
        "sectionEnteredAt",
        "projectId",
        "historyMode",
        "modelProvider",
        "model",
        "reasoningEffort",
        "createdAt",
        "updatedAt",
        "recencyAt",
        "status",
        "path",
        "cwd",
        "cliVersion",
        "originator",
        "source",
        "canAcceptDirectInput",
        "threadSource",
        "agentNickname",
        "agentRole",
        "gitInfo",
        "name",
        "daybreakEnabled",
        "turns",
    }
)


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
    title: str = "batch22",
    model_selection: dict[str, str] | None = None,
    thread_source: str = "user",
    parent_conversation_id: str = "",
) -> Any:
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
# 1. _serialize_thread emits all 33 upstream Thread fields unconditionally
# ---------------------------------------------------------------------------


def test_serialize_thread_emits_all_upstream_fields_with_defaults() -> None:
    record = SimpleNamespace(
        id="conv_b22_defaults",
        project_id=None,
        model_selection={},
        created_at=None,
        updated_at=None,
        content_updated_at=None,
        parent_conversation_id="",
        branch_kind="",
        attached_to_thread_id="",
        ephemeral=False,
        execution_cwd="/Volumes/D/ws",
        workspace_root="/Volumes/D/ws",
        archived=False,
        permission_mode="confirm",
        context_snapshot={},
        thread_source="vscode",
    )
    payload = _serialize_thread(record)
    missing = UPSTREAM_THREAD_FIELDS - set(payload.keys())
    assert not missing, f"Missing upstream Thread fields: {sorted(missing)}"

    assert payload["environments"] is None
    assert payload["extra"] is None
    assert payload["modelProvider"] == ""
    assert payload["model"] is None
    assert payload["reasoningEffort"] is None
    assert payload["status"] == {"type": "notLoaded"}
    assert payload["path"] is None
    assert payload["cliVersion"] == _APP_SERVER_CLI_VERSION
    assert payload["originator"] is None
    assert payload["source"] == "vscode"
    assert payload["canAcceptDirectInput"] is None
    assert payload["agentNickname"] is None
    assert payload["agentRole"] is None

    active_payload = _serialize_thread(record, active_turn_ids=("turn_1",))
    assert active_payload["status"] == {"type": "active", "activeFlags": []}


def test_serialize_thread_preserves_optional_metadata_when_present() -> None:
    record = SimpleNamespace(
        id="conv_b22_meta",
        project_id="proj_1",
        model_selection={"provider": "openai", "model": "gpt-5", "reasoning_effort": "high"},
        created_at=None,
        updated_at=None,
        content_updated_at=None,
        parent_conversation_id="",
        branch_kind="",
        attached_to_thread_id="",
        ephemeral=False,
        execution_cwd="/Volumes/D/ws",
        workspace_root="/Volumes/D/ws",
        archived=False,
        permission_mode="confirm",
        context_snapshot={},
        thread_source="cli",
        cli_version="0.9.9",
        originator="codex_cli_rs",
        agent_nickname="ember",
        agent_role="explorer",
    )
    payload = _serialize_thread(record)
    assert payload["modelProvider"] == "openai"
    assert payload["model"] == "gpt-5"
    assert payload["reasoningEffort"] == "high"
    assert payload["cliVersion"] == "0.9.9"
    assert payload["originator"] == "codex_cli_rs"
    assert payload["source"] == "cli"
    assert payload["agentNickname"] == "ember"
    assert payload["agentRole"] == "explorer"


@pytest.mark.asyncio
async def test_thread_endpoints_emit_all_upstream_thread_fields(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    sess = _DummySession()
    ws = str(svc.default_workspace)

    started = await svc.handle_thread_start({"cwd": ws}, sess)
    tid = started["thread"]["id"]
    assert not (UPSTREAM_THREAD_FIELDS - set(started["thread"].keys()))
    assert started["thread"]["canAcceptDirectInput"] is True
    assert started["thread"]["status"] == {"type": "idle"}
    assert started["thread"]["cliVersion"] == _APP_SERVER_CLI_VERSION
    assert started["thread"]["originator"] is None
    assert started["thread"]["agentNickname"] is None
    assert started["thread"]["agentRole"] is None
    assert started["thread"]["extra"] is None
    assert started["thread"]["reasoningEffort"] == started["reasoningEffort"]

    read = await svc.handle_thread_read({"threadId": tid}, sess)
    assert not (UPSTREAM_THREAD_FIELDS - set(read["thread"].keys()))
    assert read["thread"]["canAcceptDirectInput"] is True
    assert read["thread"]["status"] == {"type": "idle"}

    listed = await svc.handle_thread_list({}, sess)
    by_id = {t["id"]: t for t in listed["data"]}
    assert tid in by_id
    assert not (UPSTREAM_THREAD_FIELDS - set(by_id[tid].keys()))
    assert by_id[tid]["path"] is not None
    assert by_id[tid]["source"] == "vscode"

    updated = await svc.handle_thread_metadata_update(
        {"threadId": tid, "gitInfo": {"branch": "main"}},
        sess,
    )
    assert not (UPSTREAM_THREAD_FIELDS - set(updated["thread"].keys()))

    # codex-rs thread_processor.rs:6995-6998 & thread_input.rs:12-21: non-V2 spawned
    # subagents (multi_agent_version != Some(V2)) accept direct input (True).
    child = _seed_thread(
        svc,
        title="spawned-child",
        thread_source="subAgentThreadSpawn",
        parent_conversation_id=tid,
    )
    child_resumed = await svc.handle_thread_resume({"threadId": child.id}, sess)
    assert not (UPSTREAM_THREAD_FIELDS - set(child_resumed["thread"].keys()))
    assert child_resumed["thread"]["canAcceptDirectInput"] is True


# ---------------------------------------------------------------------------
# 2. _sanitize_git_origin_url: file:// vs bare local filesystem paths
# ---------------------------------------------------------------------------


def test_sanitize_git_origin_url_file_scheme_and_bare_path_status() -> None:
    assert _sanitize_git_origin_url("file:///path/to/repo.git") == "file:///path/to/repo.git"
    assert (
        _sanitize_git_origin_url("file://user:secret@localhost/repo.git")
        == "file://localhost/repo.git"
    )
    # Current documented behavior: bare local paths are rejected pending local
    # gix-url 0.40.0 crate source verification (Batch 23 gap).
    for bare_path in ("/path/to/repo.git", "./repo.git", "../repo.git"):
        with pytest.raises(ValueError) as exc:
            _sanitize_git_origin_url(bare_path)
        assert str(exc.value) == "invalid git remote URL"


# ---------------------------------------------------------------------------
# 3. turn/start toolOutput.name serde deserialization error parity
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("raw_tool_output", "expected_message"),
    [
        ({"output": "ok"}, "Invalid request: missing field `name`"),
        ({"name": None, "output": "ok"}, "Invalid request: invalid type: null, expected a string"),
        ({"name": 123, "output": "ok"}, "Invalid request: invalid type: integer `123`, expected a string"),
        ({"name": True, "output": "ok"}, "Invalid request: invalid type: boolean `true`, expected a string"),
        ({"name": 1.5, "output": "ok"}, "Invalid request: invalid type: floating point `1.5`, expected a string"),
        ({"name": ["a"], "output": "ok"}, "Invalid request: invalid type: sequence, expected a string"),
        ({"name": {"k": "v"}, "output": "ok"}, "Invalid request: invalid type: map, expected a string"),
    ],
)
@pytest.mark.asyncio
async def test_turn_start_tool_output_name_serde_errors_return_invalid_request(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    raw_tool_output: dict[str, Any],
    expected_message: str,
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    sess = _DummySession()
    rec = _seed_thread(svc)

    with pytest.raises(ValueError) as vexc:
        validate_and_normalize_tool_output(raw_tool_output, has_non_empty_input=False)
    assert str(vexc.value) == expected_message

    with pytest.raises(JsonRpcError) as rpc_exc:
        await svc.handle_turn_start(
            {"threadId": rec.id, "input": [], "toolOutput": raw_tool_output},
            sess,
        )
    assert rpc_exc.value.code == INVALID_REQUEST == -32600
    assert rpc_exc.value.message == expected_message


@pytest.mark.asyncio
async def test_turn_start_tool_output_empty_name_keeps_turn_processor_error(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    sess = _DummySession()
    rec = _seed_thread(svc)

    with pytest.raises(JsonRpcError) as empty_exc:
        await svc.handle_turn_start(
            {"threadId": rec.id, "input": [], "toolOutput": {"name": "", "output": "ok"}},
            sess,
        )
    assert empty_exc.value.code == INVALID_REQUEST == -32600
    assert empty_exc.value.message == "`toolOutput.name` must not be empty"

    # Whitespace-only name deserializes and passes raw .is_empty().
    spec = validate_and_normalize_tool_output({"name": "   ", "output": "ok"}, has_non_empty_input=False)
    assert spec is not None
    assert spec["name"] == "   "
