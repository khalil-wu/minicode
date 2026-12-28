"""Batch 18 parity tests for AppServerService projectId, sectionId, and raw toolOutput checks.

Cross-checked against codex-rs:
1. `thread/start` `projectId` validation (thread_processor.rs:1314-1335):
   - Empty `projectId` (`""`) returns INVALID_REQUEST (-32600) "projectId must not be empty".
   - Whitespace-only (`"   "`), missing, or deleted `projectId` returns INVALID_REQUEST (-32600)
     "project not found: <id>" (aligned to upstream raw `.is_empty()` in Batch 20 W7;
     `thread/list` stays INVALID_PARAMS -32602).
   - Valid `projectId` (by id or path) persists on durable threads and stays in-memory
     on ephemeral threads.
   - Non-project-supporting store returns METHOD_NOT_FOUND "projects is not supported yet".
   - Store read error returns INTERNAL_ERROR "failed to read project: <err>".
2. `thread/metadata/update` `projectId` validation (thread_processor.rs:2065-2087, 2124-2130;
   protocol/v2/thread.rs:1055-1059):
   - Missing, whitespace-only (`"   "`), or deleted `projectId` returns INVALID_REQUEST (-32600)
     "project not found: <id>" without mutating stored metadata or emitting `thread/project/updated`
     (aligned to upstream `invalid_request` and raw `.is_empty()` in Batch 19/20 W7).
   - Valid `projectId` updates and notifies only when changed.
   - `projectId: ""` clears assignment (Some(None)) and skips lookup (aligned in Batch 19 W7).
   - `projectId: null` is identical to omitted (`Option<String>`, NOT `Option<Option<String>>`)
     and leaves assignment unchanged (aligned in Batch 20 W7).
   - Non-project-supporting store returns METHOD_NOT_FOUND "projects is not supported yet".
   - Store read error returns INTERNAL_ERROR "failed to read project: <err>".
3. `thread/list` `projectId` unsupported store op (thread_processor.rs:2798-2800):
   - Non-project-supporting store rejects present `projectId` (string, empty, or null)
     with METHOD_NOT_FOUND "projects is not supported yet".
   - Omitted `projectId` continues to succeed.
4. `thread/list` `sectionId` parity (thread_processor.rs:2768,2896;
   state/src/runtime/threads.rs:1572-1580):
   - Unknown `sectionId` returns empty `data` without raising a not-found error.
5. `turn/start` `toolOutput` + raw `input` check (turn_processor.rs:563):
   - Whitespace-only or empty-text input items count as nonempty `input` when
     combined with `toolOutput` (`!params.input.is_empty()`), returning INVALID_REQUEST
     "`toolOutput` cannot be combined with nonempty `input`" before checking
     `toolOutput.name`.
"""
from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest

from backend.app_server.protocol import (
    INTERNAL_ERROR,
    INVALID_PARAMS,
    INVALID_REQUEST,
    METHOD_NOT_FOUND,
    JsonRpcError,
)
from backend.app_server.service import ActiveTurn, AppServerService
from backend.app_server.turn_bridge import _has_raw_turn_input, run_thread_turn
from backend.conversations.repository import ConversationRepository
from backend.tests.app_server.test_app_server_prompt_and_shell_lifecycle import _isolate_settings_env
from backend.workspace.recent_projects import RecentProjectStore


class _DummySession:
    def __init__(self) -> None:
        self.notifications: list[tuple[str, dict[str, Any]]] = []

    async def notify(self, method: str, params: dict[str, Any]) -> None:
        self.notifications.append((method, params))

    def after_response(self, cb: Any) -> None:
        return None


class _NoProjectsMethodStore:
    def supports_projects(self) -> bool:
        return False

    def list(self) -> list[Any]:
        raise AssertionError("list() must not be called when projects are unsupported")


class _NoProjectsAttrStore:
    supports_projects = False

    def list(self) -> list[Any]:
        raise AssertionError("list() must not be called when projects are unsupported")


def _make_service(tmp_path: Path, *, project_store: Any | None = None) -> AppServerService:
    ws = tmp_path / "ws"
    ws.mkdir(parents=True, exist_ok=True)
    store = project_store if project_store is not None else RecentProjectStore(tmp_path / "recent_projects.json")
    return AppServerService(
        repository=ConversationRepository(tmp_path / "repo"),
        default_workspace=ws,
        project_store=store,
    )


def _seed_thread(
    svc: AppServerService,
    *,
    title: str = "batch18",
    project_id: str | None = None,
) -> Any:
    rec = svc.repository.create_conversation(
        title=title,
        workspace_root=str(svc.default_workspace),
        execution_cwd=str(svc.default_workspace),
    )
    if project_id is not None:
        rec.project_id = project_id
        svc.repository.save_conversation(rec)
    return rec


# ---------------------------------------------------------------------------
# 1. thread/start projectId validation
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_thread_start_project_id_validation_and_persistence(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    sess = _DummySession()
    ws = str(svc.default_workspace)

    # Non-string, empty, and whitespace projectId rejected without creating threads.
    with pytest.raises(JsonRpcError) as bad_type:
        await svc.handle_thread_start({"cwd": ws, "projectId": 42}, sess)
    assert bad_type.value.code == INVALID_PARAMS
    assert bad_type.value.message == "projectId must be a non-empty string or null"

    # Empty projectId rejected before lookup; whitespace-only runs lookup (raw .is_empty()).
    with pytest.raises(JsonRpcError) as empty_exc:
        await svc.handle_thread_start({"cwd": ws, "projectId": ""}, sess)
    # codex-rs thread_processor.rs:1315-1316: invalid_request (-32600).
    assert empty_exc.value.code == INVALID_REQUEST
    assert empty_exc.value.message == "projectId must not be empty"

    with pytest.raises(JsonRpcError) as ws_exc:
        await svc.handle_thread_start({"cwd": ws, "projectId": "   "}, sess)
    # codex-rs thread_processor.rs:1315-1330: raw .is_empty() passes "   " to read_project.
    assert ws_exc.value.code == INVALID_REQUEST
    assert ws_exc.value.message == "project not found:    "

    # Missing projectId rejected without creating threads.
    with pytest.raises(JsonRpcError) as missing_exc:
        await svc.handle_thread_start({"cwd": ws, "projectId": "proj_missing"}, sess)
    # codex-rs thread_processor.rs:1329: invalid_request (-32600).
    assert missing_exc.value.code == INVALID_REQUEST
    assert missing_exc.value.message == "project not found: proj_missing"
    assert svc.repository.list_conversations() == []

    # Create a real project and start a durable thread with its id.
    root = tmp_path / "alpha"
    root.mkdir()
    proj = (await svc.handle_project_create({"name": "Alpha", "roots": [str(root)]}, sess))["project"]

    started = await svc.handle_thread_start({"cwd": ws, "projectId": proj["id"]}, sess)
    tid = started["thread"]["id"]
    persisted = svc.repository.get_conversation(tid)
    assert persisted is not None
    assert persisted.project_id == proj["id"]

    listed = await svc.handle_thread_list({"projectId": proj["id"]}, sess)
    assert [row["id"] for row in listed["data"]] == [tid]

    # Ephemeral thread keeps project_id in memory only without persisting to disk.
    eph = await svc.handle_thread_start({"cwd": ws, "ephemeral": True, "projectId": proj["id"]}, sess)
    eph_id = eph["thread"]["id"]
    eph_rec = svc.repository.get_conversation(eph_id)
    assert eph_rec is not None
    assert eph_rec.project_id == proj["id"]
    assert all(row.id != eph_id for row in svc.repository.list_conversations())

    # Deleted projectId is rejected on subsequent thread/start.
    await svc.handle_project_delete({"projectId": proj["id"]}, sess)
    with pytest.raises(JsonRpcError) as deleted_exc:
        await svc.handle_thread_start({"cwd": ws, "projectId": proj["id"]}, sess)
    # codex-rs thread_processor.rs:1329: invalid_request (-32600).
    assert deleted_exc.value.code == INVALID_REQUEST
    assert deleted_exc.value.message == f"project not found: {proj['id']}"

    # projectId: null skips lookup and creates an unassigned thread.
    null_started = await svc.handle_thread_start({"cwd": ws, "projectId": None}, sess)
    null_rec = svc.repository.get_conversation(null_started["thread"]["id"])
    assert null_rec is not None
    assert not null_rec.project_id


@pytest.mark.asyncio
async def test_thread_start_project_id_unsupported_and_read_error(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path, project_store=_NoProjectsMethodStore())
    sess = _DummySession()
    ws = str(svc.default_workspace)

    # Empty check still runs before read_project / unsupported store check.
    with pytest.raises(JsonRpcError) as empty_exc:
        await svc.handle_thread_start({"cwd": ws, "projectId": ""}, sess)
    # codex-rs thread_processor.rs:1315-1316: invalid_request (-32600).
    assert empty_exc.value.code == INVALID_REQUEST
    assert empty_exc.value.message == "projectId must not be empty"

    with pytest.raises(JsonRpcError) as unsup_exc:
        await svc.handle_thread_start({"cwd": ws, "projectId": "proj_any"}, sess)
    assert unsup_exc.value.code == METHOD_NOT_FOUND
    assert unsup_exc.value.message == "projects is not supported yet"
    assert svc.repository.list_conversations() == []

    svc_err = _make_service(tmp_path / "err_case")

    def _boom(_project_id: str) -> Any:
        raise OSError("storage unavailable")

    monkeypatch.setattr(svc_err, "_find_project_by_id", _boom)
    with pytest.raises(JsonRpcError) as read_exc:
        await svc_err.handle_thread_start({"cwd": str(svc_err.default_workspace), "projectId": "proj_1"}, sess)
    assert read_exc.value.code == INTERNAL_ERROR
    assert read_exc.value.message == "failed to read project: storage unavailable"
    assert svc_err.repository.list_conversations() == []


# ---------------------------------------------------------------------------
# 2. thread/metadata/update projectId validation
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_thread_metadata_update_project_id_validation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    sess = _DummySession()

    root_a = tmp_path / "meta_a"
    root_b = tmp_path / "meta_b"
    root_a.mkdir()
    root_b.mkdir()
    proj_a = (await svc.handle_project_create({"name": "A", "roots": [str(root_a)]}, sess))["project"]
    proj_b = (await svc.handle_project_create({"name": "B", "roots": [str(root_b)]}, sess))["project"]

    rec = _seed_thread(svc, project_id=proj_a["id"])
    sess.notifications.clear()

    # Non-string projectId rejected without mutation.
    with pytest.raises(JsonRpcError) as bad_exc:
        await svc.handle_thread_metadata_update({"threadId": rec.id, "projectId": 99}, sess)
    assert bad_exc.value.code == INVALID_PARAMS
    assert bad_exc.value.message == "projectId must be a non-empty string or null"

    # Whitespace-only projectId is non-empty under raw !project_id.is_empty() -> project lookup.
    with pytest.raises(JsonRpcError) as ws_exc:
        await svc.handle_thread_metadata_update({"threadId": rec.id, "projectId": "   "}, sess)
    # codex-rs thread_processor.rs:2065-2081: invalid_request (-32600).
    assert ws_exc.value.code == INVALID_REQUEST
    assert ws_exc.value.message == "project not found:    "
    assert svc.repository.get_conversation(rec.id).project_id == proj_a["id"]
    assert sess.notifications == []

    # Missing projectId rejected without mutating existing project_id or notifying.
    with pytest.raises(JsonRpcError) as missing_exc:
        await svc.handle_thread_metadata_update({"threadId": rec.id, "projectId": "proj_missing"}, sess)
    # codex-rs thread_processor.rs:2079: invalid_request (-32600).
    assert missing_exc.value.code == INVALID_REQUEST
    assert missing_exc.value.message == "project not found: proj_missing"
    assert svc.repository.get_conversation(rec.id).project_id == proj_a["id"]
    assert sess.notifications == []

    # Same valid projectId succeeds with no notification.
    await svc.handle_thread_metadata_update({"threadId": rec.id, "projectId": proj_a["id"]}, sess)
    assert sess.notifications == []

    # Valid new projectId updates and emits notification.
    await svc.handle_thread_metadata_update({"threadId": rec.id, "projectId": proj_b["id"]}, sess)
    assert svc.repository.get_conversation(rec.id).project_id == proj_b["id"]
    assert sess.notifications == [("thread/project/updated", {"threadId": rec.id, "projectId": proj_b["id"]})]

    # Deleted projectId rejected without mutation.
    await svc.handle_project_delete({"projectId": proj_b["id"]}, sess)
    sess.notifications.clear()
    with pytest.raises(JsonRpcError) as deleted_exc:
        await svc.handle_thread_metadata_update({"threadId": rec.id, "projectId": proj_b["id"]}, sess)
    # codex-rs thread_processor.rs:2079: invalid_request (-32600).
    assert deleted_exc.value.code == INVALID_REQUEST
    assert deleted_exc.value.message == f"project not found: {proj_b['id']}"
    assert sess.notifications == []

    # Null is treated as omitted (Option<String>, not Option<Option<String>>).
    with pytest.raises(JsonRpcError) as null_exc:
        await svc.handle_thread_metadata_update({"threadId": rec.id, "projectId": None}, sess)
    assert null_exc.value.code == INVALID_REQUEST
    assert null_exc.value.message == "thread metadata update must include at least one field"
    assert svc.repository.get_conversation(rec.id).project_id == proj_b["id"]
    assert sess.notifications == []

    # Empty string "" clears project_id.
    await svc.handle_thread_metadata_update({"threadId": rec.id, "projectId": ""}, sess)
    cleared = svc.repository.get_conversation(rec.id)
    assert cleared is not None and not cleared.project_id
    assert sess.notifications == [("thread/project/updated", {"threadId": rec.id, "projectId": None})]


@pytest.mark.asyncio
async def test_thread_metadata_update_project_id_unsupported_and_read_error(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path, project_store=_NoProjectsAttrStore())
    sess = _DummySession()
    rec = _seed_thread(svc, project_id="old_proj")

    with pytest.raises(JsonRpcError) as unsup_exc:
        await svc.handle_thread_metadata_update({"threadId": rec.id, "projectId": "proj_x"}, sess)
    assert unsup_exc.value.code == METHOD_NOT_FOUND
    assert unsup_exc.value.message == "projects is not supported yet"
    assert svc.repository.get_conversation(rec.id).project_id == "old_proj"

    # Clearing via "" skips read_project even when store lacks projects support;
    # null behaves as omitted and leaves old_proj untouched.
    with pytest.raises(JsonRpcError) as null_unsup_exc:
        await svc.handle_thread_metadata_update({"threadId": rec.id, "projectId": None}, sess)
    assert null_unsup_exc.value.code == INVALID_REQUEST
    assert null_unsup_exc.value.message == "thread metadata update must include at least one field"
    assert svc.repository.get_conversation(rec.id).project_id == "old_proj"

    await svc.handle_thread_metadata_update({"threadId": rec.id, "projectId": ""}, sess)
    assert not svc.repository.get_conversation(rec.id).project_id

    svc_err = _make_service(tmp_path / "meta_err")
    rec_err = _seed_thread(svc_err, project_id="keep_me")

    def _boom(_project_id: str) -> Any:
        raise OSError("io error")

    monkeypatch.setattr(svc_err, "_find_project_by_id", _boom)
    with pytest.raises(JsonRpcError) as read_exc:
        await svc_err.handle_thread_metadata_update({"threadId": rec_err.id, "projectId": "proj_x"}, sess)
    assert read_exc.value.code == INTERNAL_ERROR
    assert read_exc.value.message == "failed to read project: io error"
    assert svc_err.repository.get_conversation(rec_err.id).project_id == "keep_me"


# ---------------------------------------------------------------------------
# 3. thread/list projectId unsupported store gating
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize("store_cls", [_NoProjectsMethodStore, _NoProjectsAttrStore])
async def test_thread_list_project_id_unsupported_store(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, store_cls: type[Any]
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path, project_store=store_cls())
    sess = _DummySession()
    rec = _seed_thread(svc)

    # Omitted projectId still succeeds on stores without project support.
    res = await svc.handle_thread_list({}, sess)
    assert [row["id"] for row in res["data"]] == [rec.id]

    # Present projectId (string, empty, or null) returns METHOD_NOT_FOUND matching upstream.
    for val in ("proj_any", "", None):
        with pytest.raises(JsonRpcError) as exc:
            await svc.handle_thread_list({"projectId": val}, sess)
        assert exc.value.code == METHOD_NOT_FOUND
        assert exc.value.message == "projects is not supported yet"


@pytest.mark.asyncio
async def test_thread_list_project_id_reraises_method_not_found(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    sess = _DummySession()

    def _unsupported(_project_id: str) -> Any:
        raise JsonRpcError(METHOD_NOT_FOUND, "projects is not supported yet")

    monkeypatch.setattr(svc, "_find_project_by_id", _unsupported)
    with pytest.raises(JsonRpcError) as exc:
        await svc.handle_thread_list({"projectId": "proj_any"}, sess)
    assert exc.value.code == METHOD_NOT_FOUND
    assert exc.value.message == "projects is not supported yet"


# ---------------------------------------------------------------------------
# 4. thread/list sectionId parity (no existence check upstream)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_thread_list_unknown_section_id_returns_empty(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    sess = _DummySession()
    t_unassigned = _seed_thread(svc, title="unassigned")
    t_in_sec = _seed_thread(svc, title="in-section")

    created = await svc.handle_thread_section_create({"name": "Focus"}, sess)
    sec_id = created["section"]["id"]
    await svc.handle_thread_section_move({"threadId": t_in_sec.id, "sectionId": sec_id}, sess)

    # Unknown sectionId returns empty data (matching upstream SQL equality filter).
    res_unknown = await svc.handle_thread_list({"sectionId": "sec_does_not_exist"}, sess)
    assert res_unknown["data"] == []

    # Valid sectionId returns only its member thread.
    res_known = await svc.handle_thread_list({"sectionId": sec_id}, sess)
    assert [row["id"] for row in res_known["data"]] == [t_in_sec.id]

    # sectionId: null returns only unassigned non-pinned threads.
    res_null = await svc.handle_thread_list({"sectionId": None}, sess)
    assert [row["id"] for row in res_null["data"]] == [t_unassigned.id]


# ---------------------------------------------------------------------------
# 5. turn/start toolOutput + raw input check (!params.input.is_empty())
# ---------------------------------------------------------------------------


def test_has_raw_turn_input_helper() -> None:
    assert _has_raw_turn_input(None) is False
    assert _has_raw_turn_input([]) is False
    assert _has_raw_turn_input("") is False
    assert _has_raw_turn_input("   ") is True
    assert _has_raw_turn_input([{"type": "text", "text": ""}]) is True
    assert _has_raw_turn_input([{"type": "text", "text": "   "}]) is True
    assert _has_raw_turn_input([{"type": "text", "text": "hello"}]) is True


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "raw_input",
    [
        [{"type": "text", "text": "   "}],
        [{"type": "text", "text": "\n\t"}],
        [{"type": "text", "text": ""}],
        "   ",
    ],
)
async def test_turn_start_tool_output_rejects_raw_nonempty_input(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, raw_input: Any
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    sess = _DummySession()
    rec = _seed_thread(svc)

    with pytest.raises(JsonRpcError) as exc:
        await svc.handle_turn_start(
            {
                "threadId": rec.id,
                "input": raw_input,
                "toolOutput": {"name": "lookup", "output": "ok"},
            },
            sess,
        )
    assert exc.value.code == INVALID_REQUEST
    assert exc.value.message == "`toolOutput` cannot be combined with nonempty `input`"


@pytest.mark.asyncio
async def test_turn_start_tool_output_input_check_precedes_name_check(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    sess = _DummySession()
    rec = _seed_thread(svc)

    # Whitespace-only input item + empty toolOutput.name -> input error first (line 563 before 568).
    with pytest.raises(JsonRpcError) as exc:
        await svc.handle_turn_start(
            {
                "threadId": rec.id,
                "input": [{"type": "text", "text": "   "}],
                "toolOutput": {"name": "", "output": "ok"},
            },
            sess,
        )
    assert exc.value.code == INVALID_REQUEST
    assert exc.value.message == "`toolOutput` cannot be combined with nonempty `input`"

    # Empty list input + empty toolOutput.name -> name error (turn_processor.rs:568 raw .is_empty()).
    with pytest.raises(JsonRpcError) as name_exc:
        await svc.handle_turn_start(
            {
                "threadId": rec.id,
                "input": [],
                "toolOutput": {"name": "", "output": "ok"},
            },
            sess,
        )
    assert name_exc.value.code == INVALID_REQUEST
    assert name_exc.value.message == "`toolOutput.name` must not be empty"


@pytest.mark.asyncio
async def test_run_thread_turn_rejects_whitespace_only_input_with_tool_output(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import asyncio

    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    sess = _DummySession()
    rec = _seed_thread(svc)
    active = ActiveTurn(
        thread_id=rec.id,
        turn_id="turn_ws_tool_output",
        cancel_event=asyncio.Event(),
        task=None,
        cwd=svc.default_workspace,
    )
    active.turn_input_queue.begin_turn(active.turn_id)

    await run_thread_turn(
        session=sess,
        service=svc,
        thread_id=rec.id,
        turn_id=active.turn_id,
        params={
            "threadId": rec.id,
            "input": [{"type": "text", "text": "   "}],
            "toolOutput": {"name": "lookup", "output": "ok"},
        },
        active_turn=active,
    )
    error_msgs = [
        str((payload.get("error") or {}).get("message") or "")
        for method, payload in sess.notifications
        if method == "error"
    ]
    assert any("`toolOutput` cannot be combined with nonempty `input`" in msg for msg in error_msgs)
    completed = [
        payload for method, payload in sess.notifications if method == "turn/completed"
    ]
    assert len(completed) == 1
    assert completed[0]["turn"]["status"] == "failed"
