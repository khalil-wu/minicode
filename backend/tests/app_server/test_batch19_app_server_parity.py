"""Batch 19 W7 parity tests for AppServerService projectId and sectionId contracts.

Cross-checked against /Volumes/D/MiniCode/.tmp/codex-src/codex-rs/:
1. `projectId` error codes (error_code.rs:3,5):
   - `thread/start` (thread_processor.rs:1315-1316, 1329):
     empty (`""`) returns INVALID_REQUEST (-32600) "projectId must not be empty";
     whitespace-only (`"   "`) and missing/deleted return INVALID_REQUEST (-32600)
     "project not found: <id>" (raw `.is_empty()` aligned in Batch 20 W7).
   - `thread/metadata/update` (thread_processor.rs:2065-2081; projects.rs:979):
     whitespace-only/missing/deleted `projectId` returns INVALID_REQUEST (-32600)
     without mutating adjacent fields (e.g. `gitInfo`) or emitting `thread/project/updated`.
   - `thread/list` (thread_processor.rs:2803, 2808; projects.rs:948):
     empty (`""`) returns INVALID_PARAMS (-32602) "projectId must not be empty";
     whitespace-only (`"   "`) and missing/deleted stay on INVALID_PARAMS (-32602)
     "project not found: <id>".
2. `thread/metadata/update` `projectId: ""` clear semantics
   (protocol/v2/thread.rs:1055-1059; thread_processor.rs:2124-2130; projects.rs:362-375):
   - `""` clears an assigned project (`Some(None)`), skips project lookup (even on
     unsupported stores), emits `thread/project/updated` with `projectId: null` only
     when previously assigned, and returns `thread.projectId: null`.
3. `_serialize_thread` `projectId` emission (protocol/v2/thread_data.rs:238-242):
   - `projectId` key is always present (required & nullable) on `thread/start`
     (durable & ephemeral), `thread/started`, `thread/read`, `thread/resume`,
     `thread/list`, and `thread/metadata/update`.
4. `thread/list` empty/whitespace `sectionId`
   (state/src/runtime/threads.rs:1572-1580; thread-store/src/in_memory.rs:1040-1042):
   - Exact equality match with no empty/whitespace rejection; `""`, `"   "`, padded
     IDs, and unknown IDs return empty `data` instead of INVALID_PARAMS.
   - Non-string `sectionId` still raises INVALID_PARAMS.
"""
from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from backend.app_server.protocol import (
    INTERNAL_ERROR,
    INVALID_PARAMS,
    INVALID_REQUEST,
    METHOD_NOT_FOUND,
    JsonRpcError,
)
from backend.app_server.service import AppServerService, _serialize_thread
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

    async def flush_after_response(self) -> None:
        callbacks, self._after_response = self._after_response, []
        for cb in callbacks:
            await cb()


class _NoProjectsStore:
    def supports_projects(self) -> bool:
        return False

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
    title: str = "batch19",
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
# 1. Exact upstream projectId error codes across start / update / list
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_project_id_error_codes_match_upstream_per_method(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    sess = _DummySession()
    ws = str(svc.default_workspace)
    rec = _seed_thread(svc)

    # thread/start: empty -> INVALID_REQUEST "projectId must not be empty";
    # whitespace-only -> INVALID_REQUEST "project not found:    " (raw .is_empty()).
    with pytest.raises(JsonRpcError) as exc:
        await svc.handle_thread_start({"cwd": ws, "projectId": ""}, sess)
    assert exc.value.code == INVALID_REQUEST == -32600
    assert exc.value.message == "projectId must not be empty"

    with pytest.raises(JsonRpcError) as exc:
        await svc.handle_thread_start({"cwd": ws, "projectId": "   "}, sess)
    assert exc.value.code == INVALID_REQUEST == -32600
    assert exc.value.message == "project not found:    "

    with pytest.raises(JsonRpcError) as exc:
        await svc.handle_thread_start({"cwd": ws, "projectId": "proj_missing"}, sess)
    assert exc.value.code == INVALID_REQUEST == -32600
    assert exc.value.message == "project not found: proj_missing"

    # thread/start: non-string -> INVALID_PARAMS (-32602)
    with pytest.raises(JsonRpcError) as exc:
        await svc.handle_thread_start({"cwd": ws, "projectId": 123}, sess)
    assert exc.value.code == INVALID_PARAMS == -32602

    # thread/metadata/update: missing -> INVALID_REQUEST (-32600) and leaves gitInfo untouched
    with pytest.raises(JsonRpcError) as exc:
        await svc.handle_thread_metadata_update(
            {
                "threadId": rec.id,
                "projectId": "proj_missing",
                "gitInfo": {"sha": "abc123"},
            },
            sess,
        )
    assert exc.value.code == INVALID_REQUEST == -32600
    assert exc.value.message == "project not found: proj_missing"
    unchanged = await svc.handle_thread_read({"threadId": rec.id}, sess)
    assert unchanged["thread"]["gitInfo"] is None
    assert unchanged["thread"]["projectId"] is None
    assert sess.notifications == []

    # thread/list: empty -> INVALID_PARAMS "projectId must not be empty";
    # whitespace-only -> INVALID_PARAMS "project not found:    " (raw .is_empty()).
    with pytest.raises(JsonRpcError) as exc:
        await svc.handle_thread_list({"projectId": ""}, sess)
    assert exc.value.code == INVALID_PARAMS == -32602
    assert exc.value.message == "projectId must not be empty"

    with pytest.raises(JsonRpcError) as exc:
        await svc.handle_thread_list({"projectId": "   "}, sess)
    assert exc.value.code == INVALID_PARAMS == -32602
    assert exc.value.message == "project not found:    "

    with pytest.raises(JsonRpcError) as exc:
        await svc.handle_thread_list({"projectId": "proj_missing"}, sess)
    assert exc.value.code == INVALID_PARAMS == -32602
    assert exc.value.message == "project not found: proj_missing"


@pytest.mark.asyncio
async def test_project_id_unsupported_and_internal_error_preserved(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc_unsup = _make_service(tmp_path / "unsup", project_store=_NoProjectsStore())
    sess = _DummySession()
    rec = _seed_thread(svc_unsup, project_id="keep_proj")

    with pytest.raises(JsonRpcError) as exc:
        await svc_unsup.handle_thread_start(
            {"cwd": str(svc_unsup.default_workspace), "projectId": "proj_1"},
            sess,
        )
    assert exc.value.code == METHOD_NOT_FOUND

    with pytest.raises(JsonRpcError) as exc:
        await svc_unsup.handle_thread_metadata_update(
            {"threadId": rec.id, "projectId": "proj_1"},
            sess,
        )
    assert exc.value.code == METHOD_NOT_FOUND

    svc_err = _make_service(tmp_path / "err")
    rec_err = _seed_thread(svc_err, project_id="keep_proj")

    def _boom(_project_id: str) -> Any:
        raise RuntimeError("disk fault")

    monkeypatch.setattr(svc_err, "_find_project_by_id", _boom)
    with pytest.raises(JsonRpcError) as exc:
        await svc_err.handle_thread_start(
            {"cwd": str(svc_err.default_workspace), "projectId": "proj_1"},
            sess,
        )
    assert exc.value.code == INTERNAL_ERROR
    with pytest.raises(JsonRpcError) as exc:
        await svc_err.handle_thread_metadata_update(
            {"threadId": rec_err.id, "projectId": "proj_1"},
            sess,
        )
    assert exc.value.code == INTERNAL_ERROR


# ---------------------------------------------------------------------------
# 2. thread/metadata/update projectId: "" clear semantics
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_thread_metadata_update_empty_string_clears_project_id(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    sess = _DummySession()

    root = tmp_path / "proj_work"
    root.mkdir()
    proj = (await svc.handle_project_create({"name": "Work", "roots": [str(root)]}, sess))["project"]
    started = await svc.handle_thread_start(
        {"cwd": str(svc.default_workspace), "projectId": proj["id"]},
        sess,
    )
    tid = started["thread"]["id"]
    assert started["thread"]["projectId"] == proj["id"]

    # Clearing via "" unassigns, emits thread/project/updated(projectId=None),
    # and returns thread.projectId == None.
    sess.notifications.clear()
    cleared = await svc.handle_thread_metadata_update(
        {"threadId": tid, "projectId": ""},
        sess,
    )
    assert "projectId" in cleared["thread"]
    assert cleared["thread"]["projectId"] is None
    assert sess.notifications == [("thread/project/updated", {"threadId": tid, "projectId": None})]

    # Persists across thread/read and thread/list(projectId=None).
    read_back = await svc.handle_thread_read({"threadId": tid}, sess)
    assert "projectId" in read_back["thread"]
    assert read_back["thread"]["projectId"] is None
    unassigned = await svc.handle_thread_list({"projectId": None}, sess)
    assert [row["id"] for row in unassigned["data"]] == [tid]

    # Redundant "" clear does not emit another notification.
    sess.notifications.clear()
    redundant = await svc.handle_thread_metadata_update(
        {"threadId": tid, "projectId": ""},
        sess,
    )
    assert redundant["thread"]["projectId"] is None
    assert sess.notifications == []

    # Re-assigning updates and emits notification.
    reassigned = await svc.handle_thread_metadata_update(
        {"threadId": tid, "projectId": proj["id"]},
        sess,
    )
    assert reassigned["thread"]["projectId"] == proj["id"]
    assert sess.notifications == [("thread/project/updated", {"threadId": tid, "projectId": proj["id"]})]

    # Clearing via "" skips read_project even on a store without projects support.
    svc_unsup = _make_service(tmp_path / "unsup_clear", project_store=_NoProjectsStore())
    rec_unsup = _seed_thread(svc_unsup, project_id="legacy_proj")
    sess_unsup = _DummySession()
    res_unsup = await svc_unsup.handle_thread_metadata_update(
        {"threadId": rec_unsup.id, "projectId": ""},
        sess_unsup,
    )
    assert res_unsup["thread"]["projectId"] is None
    assert sess_unsup.notifications == [
        ("thread/project/updated", {"threadId": rec_unsup.id, "projectId": None})
    ]


# ---------------------------------------------------------------------------
# 3. _serialize_thread emits required nullable projectId across endpoints
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        (None, None),
        ("", None),
        # codex-rs thread_processor.rs:6788 & thread_data.rs:243: emitted verbatim (no .trim()).
        ("   ", "   "),
        ("proj_123", "proj_123"),
        ("  proj_trimmed  ", "  proj_trimmed  "),
    ],
)
def test_serialize_thread_always_emits_project_id(raw: Any, expected: str | None) -> None:
    record = SimpleNamespace(
        id="conv_abc123",
        project_id=raw,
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
    assert "projectId" in payload
    assert payload["projectId"] == expected


@pytest.mark.asyncio
async def test_thread_endpoints_serialize_project_id(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    sess = _DummySession()
    ws = str(svc.default_workspace)

    # Unassigned durable thread -> explicit null key.
    unassigned_start = await svc.handle_thread_start({"cwd": ws}, sess)
    await sess.flush_after_response()
    assert "projectId" in unassigned_start["thread"]
    assert unassigned_start["thread"]["projectId"] is None
    unassigned_notifs = [p for m, p in sess.notifications if m == "thread/started"]
    assert unassigned_notifs
    assert "projectId" in unassigned_notifs[-1]["thread"]
    assert unassigned_notifs[-1]["thread"]["projectId"] is None

    # Assigned durable + ephemeral threads -> exact id in response, notification, read, resume, list.
    root = tmp_path / "beta"
    root.mkdir()
    proj = (await svc.handle_project_create({"name": "Beta", "roots": [str(root)]}, sess))["project"]
    sess.notifications.clear()
    assigned_start = await svc.handle_thread_start({"cwd": ws, "projectId": proj["id"]}, sess)
    await sess.flush_after_response()
    tid = assigned_start["thread"]["id"]
    assert assigned_start["thread"]["projectId"] == proj["id"]
    started_notifs = [p for m, p in sess.notifications if m == "thread/started"]
    assert started_notifs and started_notifs[-1]["thread"]["projectId"] == proj["id"]

    sess.notifications.clear()
    eph_start = await svc.handle_thread_start({"cwd": ws, "ephemeral": True, "projectId": proj["id"]}, sess)
    await sess.flush_after_response()
    assert eph_start["thread"]["projectId"] == proj["id"]
    eph_notifs = [p for m, p in sess.notifications if m == "thread/started"]
    assert eph_notifs and eph_notifs[-1]["thread"]["projectId"] == proj["id"]

    read_res = await svc.handle_thread_read({"threadId": tid}, sess)
    assert read_res["thread"]["projectId"] == proj["id"]

    resumed_res = await svc.handle_thread_resume({"threadId": tid}, sess)
    assert resumed_res["thread"]["projectId"] == proj["id"]

    listed_res = await svc.handle_thread_list({}, sess)
    by_id = {row["id"]: row for row in listed_res["data"]}
    assert by_id[tid]["projectId"] == proj["id"]
    assert "projectId" in by_id[unassigned_start["thread"]["id"]]
    assert by_id[unassigned_start["thread"]["id"]]["projectId"] is None


# ---------------------------------------------------------------------------
# 4. thread/list empty/whitespace sectionId returns empty data
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_thread_list_empty_or_whitespace_section_id_returns_empty(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    sess = _DummySession()

    t_unassigned = _seed_thread(svc, title="unassigned")
    t_in_sec = _seed_thread(svc, title="in-section")
    sec_id = (await svc.handle_thread_section_create({"name": "Focus"}, sess))["section"]["id"]
    await svc.handle_thread_section_move({"threadId": t_in_sec.id, "sectionId": sec_id}, sess)

    for unmatched in ("", "   ", "\t\n", f" {sec_id} ", "sec_unknown"):
        res = await svc.handle_thread_list({"sectionId": unmatched}, sess)
        assert res["data"] == [], f"expected empty data for sectionId={unmatched!r}"

    # Valid exact match and null filter still work.
    res_exact = await svc.handle_thread_list({"sectionId": sec_id}, sess)
    assert [row["id"] for row in res_exact["data"]] == [t_in_sec.id]

    res_null = await svc.handle_thread_list({"sectionId": None}, sess)
    assert [row["id"] for row in res_null["data"]] == [t_unassigned.id]

    # Non-string sectionId still raises INVALID_PARAMS.
    with pytest.raises(JsonRpcError) as exc:
        await svc.handle_thread_list({"sectionId": 99}, sess)
    assert exc.value.code == INVALID_PARAMS
