"""Batch 24 W7 parity tests for TurnToolOutput.output serde, unified package version, and sub-agent enrichment.

Cross-checked against /Volumes/D/MiniCode/.tmp/codex-src/codex-rs/:
1. `TurnToolOutput.output` (`FunctionCallOutputBody`) serde errors
   (app-server-protocol/src/protocol/v2/turn.rs:160-167;
    protocol/src/models.rs:957-960,994-999,2312-2334,2420-2425;
    app-server/src/message_processor.rs:121-126;
    app-server/src/request_processors/turn_processor.rs:562-571):
   - Missing `output` fails with `INVALID_REQUEST` (-32600) `"Invalid request: missing field `output`"`.
   - Values that match neither `String` nor `Vec<FunctionCallOutputContentItem>` fail with
     `INVALID_REQUEST` (-32600)
     `"Invalid request: data did not match any variant of untagged enum FunctionCallOutputBody"`.
   - All serde checks run before `!input.is_empty()` and `name.is_empty()`.
   - Valid `Text`, empty `[]`, `input_text`, `input_image` (`image_url` / `file_id`, optional
     lowercase `detail`), `input_audio`, and `encrypted_content` deserialize cleanly.
2. Unified version source matching `pyproject.toml:7` (`0.2.4`)
   (app-server/src/request_processors/thread_processor.rs:6989;
    login/src/auth/default_client.rs:152-167):
   - `_APP_SERVER_CLI_VERSION` and `handle_initialize` `userAgent` derive from the single
     `_resolve_package_version()` helper (`importlib.metadata` with `pyproject.toml` fallback).
   - `thread/start`, `thread/read`, `thread/list`, and `getConversationSummary` emit `0.2.4`.
3. Sub-agent `agent_status` & `canAcceptDirectInput` in `_enrich_loaded_threads`
   (app-server/src/request_processors/thread_enrichment.rs:14-90;
    app-server/src/request_processors/thread_input.rs:12-21):
   - Non-spawn loaded threads are unaffected by sub-agent status overrides.
   - Spawned threads apply `running`, `pending_init`, `interrupted`, `completed`, `errored`,
     `shutdown`, and `not_found` (string or single-key enum dict forms).
   - `watched_status` suppresses `running`/`pending_init`/`interrupted`/`completed` overwrites,
     while `errored` forces `systemError` and `shutdown`/`not_found` force `notLoaded` with
     early return (leaving `canAcceptDirectInput` unset).
   - `canAcceptDirectInput` evaluates `multi_agent_version` (`v1` -> `True`, `v2` -> `False`,
     unset -> `None`) on `thread/list`, `thread/read`, and lifecycle responses.
"""
from __future__ import annotations

import importlib.metadata
import tomllib
from pathlib import Path
from typing import Any

import pytest

from backend.app_server.protocol import INVALID_REQUEST, JsonRpcError
from backend.app_server.service import (
    _APP_SERVER_CLI_VERSION,
    AppServerService,
    _can_accept_direct_input,
    _normalize_agent_status,
    _resolve_package_version,
)
from backend.app_server.turn_bridge import (
    build_turn_tool_output_message,
    validate_and_normalize_tool_output,
)
from backend.conversations.models import ConversationRecord
from backend.conversations.repository import ConversationRepository
from backend.tests.app_server.test_app_server_prompt_and_shell_lifecycle import _isolate_settings_env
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
    title: str = "batch24",
    thread_source: str = "user",
    parent_conversation_id: str = "",
) -> ConversationRecord:
    rec = svc.repository.create_conversation(
        title=title,
        workspace_root=str(svc.default_workspace),
        execution_cwd=str(svc.default_workspace),
        thread_source=thread_source,
        parent_conversation_id=parent_conversation_id,
    )
    svc.repository.save_conversation(rec)
    return rec


# ---------------------------------------------------------------------------
# 1. TurnToolOutput.output (FunctionCallOutputBody) serde parity
# ---------------------------------------------------------------------------

_BODY_ERR = "Invalid request: data did not match any variant of untagged enum FunctionCallOutputBody"


@pytest.mark.parametrize(
    ("raw_tool_output", "expected_message"),
    [
        # Missing required `output` field (no serde(default), no content/contentItems alias).
        ({"name": "fn"}, "Invalid request: missing field `output`"),
        ({"name": "fn", "contentItems": [{"type": "input_text", "text": "x"}]}, "Invalid request: missing field `output`"),
        ({"name": "fn", "content": "x"}, "Invalid request: missing field `output`"),
        # Non-string, non-sequence values fail FunctionCallOutputBody untagged enum.
        ({"name": "fn", "output": None}, _BODY_ERR),
        ({"name": "fn", "output": 42}, _BODY_ERR),
        ({"name": "fn", "output": True}, _BODY_ERR),
        ({"name": "fn", "output": 3.5}, _BODY_ERR),
        ({"name": "fn", "output": {"text": "x"}}, _BODY_ERR),
        # Invalid ContentItems elements.
        ({"name": "fn", "output": ["not-an-object"]}, _BODY_ERR),
        ({"name": "fn", "output": [{"type": "unknown"}]}, _BODY_ERR),
        ({"name": "fn", "output": [{"type": "inputText", "text": "camelCase"}]}, _BODY_ERR),
        ({"name": "fn", "output": [{"type": "input_text"}]}, _BODY_ERR),
        ({"name": "fn", "output": [{"type": "input_text", "text": 123}]}, _BODY_ERR),
        ({"name": "fn", "output": [{"type": "input_image"}]}, _BODY_ERR),
        ({"name": "fn", "output": [{"type": "input_image", "image_url": 99}]}, _BODY_ERR),
        ({"name": "fn", "output": [{"type": "input_image", "file_id": None}]}, _BODY_ERR),
        (
            {"name": "fn", "output": [{"type": "input_image", "image_url": "data:image/png;base64,AA==", "detail": "ultra"}]},
            _BODY_ERR,
        ),
        (
            {"name": "fn", "output": [{"type": "input_image", "image_url": "data:image/png;base64,AA==", "detail": "HIGH"}]},
            _BODY_ERR,
        ),
        ({"name": "fn", "output": [{"type": "input_audio"}]}, _BODY_ERR),
        ({"name": "fn", "output": [{"type": "input_audio", "audio_url": 7}]}, _BODY_ERR),
        ({"name": "fn", "output": [{"type": "encrypted_content"}]}, _BODY_ERR),
        ({"name": "fn", "output": [{"type": "encrypted_content", "encrypted_content": False}]}, _BODY_ERR),
        # Empty name still loses to serde error on `output`.
        ({"name": "", "output": 123}, _BODY_ERR),
        ({"name": ""}, "Invalid request: missing field `output`"),
    ],
)
@pytest.mark.asyncio
async def test_turn_tool_output_body_serde_errors_return_invalid_request(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    raw_tool_output: dict[str, Any],
    expected_message: str,
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    sess = _DummySession()
    rec = _seed_thread(svc)

    # Serde runs before !input.is_empty() and name.is_empty() (message_processor.rs:121-126).
    for non_empty in (False, True):
        with pytest.raises(ValueError) as vexc:
            validate_and_normalize_tool_output(raw_tool_output, has_non_empty_input=non_empty)
        assert str(vexc.value) == expected_message

    with pytest.raises(JsonRpcError) as rpc_exc:
        await svc.handle_turn_start(
            {
                "threadId": rec.id,
                "input": [{"type": "text", "text": "nonempty"}],
                "toolOutput": raw_tool_output,
            },
            sess,
        )
    assert rpc_exc.value.code == INVALID_REQUEST == -32600
    assert rpc_exc.value.message == expected_message


def test_turn_tool_output_body_valid_variants_and_message_projection() -> None:
    # Plain text variant.
    text_spec = validate_and_normalize_tool_output({"name": "lookup", "output": "ok"}, has_non_empty_input=False)
    assert text_spec is not None and text_spec["output"] == "ok"

    # Empty list variant.
    empty_spec = validate_and_normalize_tool_output({"name": "lookup", "output": []}, has_non_empty_input=False)
    assert empty_spec is not None and empty_spec["output"] == []

    # All four FunctionCallOutputContentItem variants including ImageReference::File and detail.
    items = [
        {"type": "input_text", "text": "hello"},
        {"type": "input_image", "image_url": "data:image/png;base64,AA==", "detail": "high"},
        {"type": "input_image", "file_id": "file_abc123", "detail": "original"},
        {"type": "input_image", "file_id": "file_nodetail", "detail": None},
        {"type": "input_audio", "audio_url": "data:audio/wav;base64,AA=="},
        {"type": "encrypted_content", "encrypted_content": "enc_blob"},
    ]
    spec = validate_and_normalize_tool_output({"name": "lookup", "output": items}, has_non_empty_input=False)
    assert spec is not None
    msg = build_turn_tool_output_message(spec)
    projected = msg.provider_items[0]["output"]
    assert projected[0] == {"type": "input_text", "text": "hello"}
    assert projected[1] == {"type": "input_image", "image_url": "data:image/png;base64,AA==", "detail": "high"}
    assert projected[2] == {"type": "input_image", "file_id": "file_abc123", "detail": "original"}
    assert projected[3] == {"type": "input_image", "file_id": "file_nodetail"}
    assert projected[4] == {"type": "input_audio", "audio_url": "data:audio/wav;base64,AA=="}
    assert projected[5] == {"type": "encrypted_content", "encrypted_content": "enc_blob"}


# ---------------------------------------------------------------------------
# 2. Unified package version source (pyproject.toml:7 == 0.2.4)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_unified_cli_version_and_user_agent_match_pyproject(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    pyproject_version = tomllib.loads(Path("pyproject.toml").read_text(encoding="utf-8"))["project"]["version"]
    assert pyproject_version == "0.2.4"
    assert _APP_SERVER_CLI_VERSION == pyproject_version

    # Verify importlib.metadata path takes precedence when installed and falls back cleanly.
    monkeypatch.setattr(importlib.metadata, "version", lambda pkg: "9.8.7" if pkg == "minicode" else "")
    assert _resolve_package_version() == "9.8.7"

    def _not_found(_pkg: str) -> str:
        raise importlib.metadata.PackageNotFoundError("minicode")

    monkeypatch.setattr(importlib.metadata, "version", _not_found)
    assert _resolve_package_version() == pyproject_version

    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    sess = _DummySession()

    init_named = await svc.handle_initialize(
        {"clientInfo": {"name": "codex_cli_rs", "version": "1.2.3"}},
        sess,
    )
    assert init_named["userAgent"] == "minicode-app-server/0.2.4 (codex_cli_rs; 1.2.3)"

    init_no_ver = await svc.handle_initialize({"clientInfo": {"name": "codex_cli_rs", "version": ""}}, sess)
    assert init_no_ver["userAgent"] == "minicode-app-server/0.2.4 (codex_cli_rs; 0.0.0)"

    with pytest.raises(JsonRpcError) as bad_name:
        await svc.handle_initialize({"clientInfo": {"name": "", "version": ""}}, sess)
    assert bad_name.value.code == INVALID_REQUEST

    started = (await svc.handle_thread_start({"cwd": str(svc.default_workspace)}, sess))["thread"]
    tid = started["id"]
    assert started["cliVersion"] == "0.2.4"

    read_res = (await svc.handle_thread_read({"threadId": tid}, sess))["thread"]
    assert read_res["cliVersion"] == "0.2.4"

    listed = (await svc.handle_thread_list({}, sess))["data"]
    assert next(row for row in listed if row["id"] == tid)["cliVersion"] == "0.2.4"

    from backend.app_server.thread_rollout import rollout_path

    rpath = rollout_path(svc._store_id(), tid)
    rpath.parent.mkdir(parents=True, exist_ok=True)
    rpath.write_text('{"type":"session_meta"}\n', encoding="utf-8")
    summary_res = await svc.handle_get_conversation_summary({"conversationId": tid}, sess)
    assert summary_res["summary"]["cliVersion"] == "0.2.4"


# ---------------------------------------------------------------------------
# 3. Sub-agent agent_status & canAcceptDirectInput in _enrich_loaded_threads
# ---------------------------------------------------------------------------


def test_can_accept_direct_input_and_agent_status_helpers() -> None:
    assert _can_accept_direct_input("v2", is_thread_spawn=True) is False
    assert _can_accept_direct_input("V2", is_thread_spawn=True) is False
    assert _can_accept_direct_input("v1", is_thread_spawn=True) is True
    assert _can_accept_direct_input(None, is_thread_spawn=True) is True
    assert _can_accept_direct_input("v2", is_thread_spawn=False) is True

    assert _normalize_agent_status("running") == "running"
    assert _normalize_agent_status("PendingInit") == "pending_init"
    assert _normalize_agent_status("interrupted") == "interrupted"
    assert _normalize_agent_status({"completed": "done"}) == "completed"
    assert _normalize_agent_status({"errored": "boom"}) == "errored"
    assert _normalize_agent_status("shutdown") == "shutdown"
    assert _normalize_agent_status("notFound") == "not_found"
    assert _normalize_agent_status("unknown") is None


@pytest.mark.parametrize(
    ("agent_status", "watched_status", "expected_status", "expected_direct"),
    [
        ("running", None, {"type": "active", "activeFlags": []}, False),
        ("running", {"type": "active", "activeFlags": ["waitingOnApproval"]}, {"type": "active", "activeFlags": ["waitingOnApproval"]}, False),
        ("pending_init", None, {"type": "idle"}, False),
        ("pending_init", {"type": "active", "activeFlags": ["waitingOnApproval"]}, {"type": "active", "activeFlags": ["waitingOnApproval"]}, False),
        ("interrupted", None, {"type": "idle"}, False),
        ({"completed": "ok"}, None, {"type": "idle"}, False),
        ({"errored": "crash"}, None, {"type": "systemError"}, False),
        # errored overrides watched_status (thread_enrichment.rs:77-79).
        ({"errored": "crash"}, {"type": "active", "activeFlags": ["waitingOnApproval"]}, {"type": "systemError"}, False),
        # shutdown / not_found force notLoaded and return early without setting canAcceptDirectInput.
        ("shutdown", None, {"type": "notLoaded"}, None),
        ("shutdown", {"type": "active", "activeFlags": []}, {"type": "notLoaded"}, None),
        ("not_found", None, {"type": "notLoaded"}, None),
    ],
)
@pytest.mark.asyncio
async def test_enrich_loaded_threads_subagent_status_matrix(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    agent_status: Any,
    watched_status: dict[str, Any] | None,
    expected_status: dict[str, Any],
    expected_direct: bool | None,
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    sess = _DummySession()
    parent = _seed_thread(svc, title="parent")
    child = _seed_thread(
        svc,
        title="child",
        thread_source="subAgentThreadSpawn",
        parent_conversation_id=parent.id,
    )
    svc._loaded_threads[child.id] = object()
    svc._thread_agent_statuses[child.id] = agent_status
    svc._thread_multi_agent_versions[child.id] = "v2"
    if watched_status is not None:
        svc._thread_status_cache[child.id] = watched_status

    listed = (await svc.handle_thread_list({"sourceKinds": ["subAgentThreadSpawn"]}, sess))["data"]
    row = next(t for t in listed if t["id"] == child.id)
    assert row["status"] == expected_status
    assert row["canAcceptDirectInput"] is expected_direct


@pytest.mark.asyncio
async def test_enrich_loaded_threads_multi_agent_version_and_non_spawn_isolation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    sess = _DummySession()
    ws = str(svc.default_workspace)

    parent = _seed_thread(svc, title="parent")
    child_v1 = _seed_thread(
        svc,
        title="child-v1",
        thread_source="subAgentThreadSpawn",
        parent_conversation_id=parent.id,
    )
    child_v2 = _seed_thread(
        svc,
        title="child-v2",
        thread_source="subAgentThreadSpawn",
        parent_conversation_id=parent.id,
    )
    child_unset = _seed_thread(
        svc,
        title="child-unset",
        thread_source="subAgentThreadSpawn",
        parent_conversation_id=parent.id,
    )
    regular = (await svc.handle_thread_start({"cwd": ws}, sess))["thread"]

    for child in (child_v1, child_v2, child_unset):
        svc._loaded_threads[child.id] = object()

    # v1 on service dict; v2 on owner attribute overriding service dict "v1".
    svc._thread_multi_agent_versions[child_v1.id] = "v1"
    svc._thread_multi_agent_versions[child_v2.id] = "v1"
    owner_v2 = svc.thread_runtime(svc._store_id(), child_v2.id)
    setattr(owner_v2, "multi_agent_version", "v2")
    setattr(owner_v2, "agent_status", "running")

    # Non-spawn thread ignores stray sub-agent status entry.
    svc._thread_agent_statuses[regular["id"]] = "shutdown"

    listed = {
        t["id"]: t
        for t in (
            await svc.handle_thread_list(
                {"sourceKinds": ["cli", "vscode", "exec", "appServer", "unknown", "subAgentThreadSpawn"]},
                sess,
            )
        )["data"]
    }
    assert listed[child_v1.id]["canAcceptDirectInput"] is True
    assert listed[child_v2.id]["canAcceptDirectInput"] is False
    assert listed[child_v2.id]["status"] == {"type": "active", "activeFlags": []}
    assert listed[child_unset.id]["canAcceptDirectInput"] is None
    assert listed[regular["id"]]["status"] == {"type": "idle"}

    # thread/read matches the same canAcceptDirectInput policy.
    assert (await svc.handle_thread_read({"threadId": child_v1.id}, sess))["thread"]["canAcceptDirectInput"] is True
    assert (await svc.handle_thread_read({"threadId": child_v2.id}, sess))["thread"]["canAcceptDirectInput"] is False
    assert (await svc.handle_thread_read({"threadId": child_unset.id}, sess))["thread"]["canAcceptDirectInput"] is None

    # Archive teardown clears tracked sub-agent state.
    await svc._teardown_archived_thread(child_v1.id, store_id=svc._store_id(), ws_manager=None)
    assert child_v1.id not in svc._thread_multi_agent_versions
    assert child_v1.id not in svc._thread_agent_statuses

    # Lifecycle response reflects tracked multi_agent_version for spawned threads.
    resumed = (await svc.handle_thread_resume({"threadId": child_v2.id, "cwd": ws}, sess))["thread"]
    assert resumed["canAcceptDirectInput"] is False
