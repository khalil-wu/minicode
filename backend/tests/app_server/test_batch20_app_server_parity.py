"""Batch 20 W7 parity tests for AppServerService metadata, raw .is_empty(), and error codes.

Cross-checked against /Volumes/D/MiniCode/.tmp/codex-src/codex-rs/:
1. `thread/metadata/update` null vs omitted & whitespace `projectId`
   (protocol/v2/thread.rs:1053-1071; thread_processor.rs:2065-2087, 2124-2132):
   - `projectId`, `gitInfo`, and `daybreakEnabled` are `Option<T>` (NOT
     `Option<Option<T>>`), so `null` behaves identically to omitted and leaves
     the stored field unchanged.
   - All-omitted or all-`null` updates return INVALID_REQUEST (-32600)
     `"thread metadata update must include at least one field"`.
   - `projectId: ""` clears the assignment (`Some(None)`) and skips lookup.
   - `projectId: "   "` and padded `"  <id>  "` are NOT trimmed (raw `!is_empty()`);
     they go to project lookup and return INVALID_REQUEST (-32600)
     `"project not found: <raw>"` (or METHOD_NOT_FOUND on unsupported stores),
     running before empty-update and `gitInfo` checks.
2. `thread/metadata/update` `gitInfo` error codes & messages
   (thread_processor.rs:2097, 2212):
   - Empty `gitInfo: {}` returns INVALID_REQUEST (-32600)
     `"gitInfo must include at least one field"`.
   - Empty/whitespace `gitInfo.{branch,sha,originUrl}` returns INVALID_REQUEST
     (-32600) `"gitInfo.<field> must not be empty"`.
3. `thread/start` and `thread/list` raw `.is_empty()` without `.strip()`
   (thread_processor.rs:1314-1331, 2798-2816):
   - `thread/start`: `""` -> INVALID_REQUEST `"projectId must not be empty"`
     before lookup; `"   "` -> lookup (METHOD_NOT_FOUND if unsupported, or
     INVALID_REQUEST `"project not found:    "`); padded valid ID -> not found.
   - `thread/list`: `""` -> INVALID_PARAMS `"projectId must not be empty"`;
     `"   "` and padded valid ID -> INVALID_PARAMS `"project not found: <raw>"`.
4. `thread/section/move` adjacent error codes & guards
   (thread_processor.rs:807-817):
   - `sectionId: ""` or `"   "` -> INVALID_REQUEST (-32600) `"sectionId must not be empty"`.
   - `sectionId: null` with non-null `beforeThreadId` -> INVALID_REQUEST (-32600)
     `"beforeThreadId requires a non-null sectionId"`.
"""
from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest

from backend.app_server.protocol import (
    INVALID_PARAMS,
    INVALID_REQUEST,
    METHOD_NOT_FOUND,
    JsonRpcError,
)
from backend.app_server.service import AppServerService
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
    title: str = "batch20",
    project_id: str | None = None,
    daybreak_enabled: bool | None = None,
) -> Any:
    rec = svc.repository.create_conversation(
        title=title,
        workspace_root=str(svc.default_workspace),
        execution_cwd=str(svc.default_workspace),
    )
    if project_id is not None:
        rec.project_id = project_id
    if daybreak_enabled is not None:
        rec.context_snapshot = {"daybreak_enabled": daybreak_enabled}
    svc.repository.save_conversation(rec)
    return rec


# ---------------------------------------------------------------------------
# 1. thread/metadata/update: null vs omitted & empty update guard
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "patch",
    [
        {},
        {"projectId": None},
        {"gitInfo": None},
        {"daybreakEnabled": None},
        {"projectId": None, "gitInfo": None, "daybreakEnabled": None},
    ],
)
async def test_thread_metadata_update_omitted_or_all_null_rejected(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, patch: dict[str, Any]
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    sess = _DummySession()
    rec = _seed_thread(svc, project_id="proj_keep", daybreak_enabled=True)

    with pytest.raises(JsonRpcError) as exc:
        await svc.handle_thread_metadata_update({"threadId": rec.id, **patch}, sess)
    assert exc.value.code == INVALID_REQUEST == -32600
    assert exc.value.message == "thread metadata update must include at least one field"

    stored = svc.repository.get_conversation(rec.id)
    assert stored is not None
    assert stored.project_id == "proj_keep"
    assert stored.context_snapshot.get("daybreak_enabled") is True
    assert sess.notifications == []


@pytest.mark.asyncio
async def test_thread_metadata_update_null_fields_preserve_existing_values(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    sess = _DummySession()

    root = tmp_path / "proj_keep"
    root.mkdir()
    proj = (await svc.handle_project_create({"name": "Keep", "roots": [str(root)]}, sess))["project"]
    rec = _seed_thread(svc, project_id=proj["id"], daybreak_enabled=True)
    sess.notifications.clear()

    # Updating gitInfo while passing projectId: null and daybreakEnabled: null leaves both untouched.
    updated = await svc.handle_thread_metadata_update(
        {
            "threadId": rec.id,
            "projectId": None,
            "daybreakEnabled": None,
            "gitInfo": {"branch": "main"},
        },
        sess,
    )
    assert updated["thread"]["projectId"] == proj["id"]
    assert updated["thread"]["daybreakEnabled"] is True
    assert updated["thread"]["gitInfo"] == {"sha": None, "branch": "main", "originUrl": None}
    assert sess.notifications == []

    # Updating daybreakEnabled: false while passing gitInfo: null leaves gitInfo untouched.
    updated2 = await svc.handle_thread_metadata_update(
        {
            "threadId": rec.id,
            "gitInfo": None,
            "daybreakEnabled": False,
        },
        sess,
    )
    assert updated2["thread"]["daybreakEnabled"] is False
    assert updated2["thread"]["gitInfo"] == {"sha": None, "branch": "main", "originUrl": None}
    assert updated2["thread"]["projectId"] == proj["id"]

    # Explicit "" clears projectId without disturbing gitInfo or daybreakEnabled.
    cleared = await svc.handle_thread_metadata_update(
        {"threadId": rec.id, "projectId": ""},
        sess,
    )
    assert cleared["thread"]["projectId"] is None
    assert cleared["thread"]["daybreakEnabled"] is False
    assert cleared["thread"]["gitInfo"] == {"sha": None, "branch": "main", "originUrl": None}
    assert sess.notifications == [("thread/project/updated", {"threadId": rec.id, "projectId": None})]


# ---------------------------------------------------------------------------
# 2. thread/metadata/update: whitespace & padded projectId, lookup order, gitInfo codes
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_thread_metadata_update_raw_project_id_and_git_info_error_codes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    sess = _DummySession()

    root = tmp_path / "alpha"
    root.mkdir()
    proj = (await svc.handle_project_create({"name": "Alpha", "roots": [str(root)]}, sess))["project"]
    rec = _seed_thread(svc, project_id=proj["id"])
    sess.notifications.clear()

    # Whitespace-only and padded valid IDs are NOT trimmed; both hit project lookup (-32600).
    for raw in ("   ", "\t", f" {proj['id']} "):
        with pytest.raises(JsonRpcError) as exc:
            await svc.handle_thread_metadata_update(
                {"threadId": rec.id, "projectId": raw, "gitInfo": {}},
                sess,
            )
        assert exc.value.code == INVALID_REQUEST == -32600
        # Project lookup also runs BEFORE gitInfo empty-object validation (lines 2065 before 2097).
        assert exc.value.message == f"project not found: {raw}"
    assert svc.repository.get_conversation(rec.id).project_id == proj["id"]
    assert sess.notifications == []

    # On an unsupported project store, whitespace-only projectId hits supports_projects (-32601).
    svc_unsup = _make_service(tmp_path / "unsup", project_store=_NoProjectsStore())
    rec_unsup = _seed_thread(svc_unsup, project_id="legacy")
    with pytest.raises(JsonRpcError) as unsup_exc:
        await svc_unsup.handle_thread_metadata_update(
            {"threadId": rec_unsup.id, "projectId": "   "},
            sess,
        )
    assert unsup_exc.value.code == METHOD_NOT_FOUND
    assert unsup_exc.value.message == "projects is not supported yet"

    # gitInfo: {} -> INVALID_REQUEST (-32600) "gitInfo must include at least one field".
    with pytest.raises(JsonRpcError) as empty_git:
        await svc.handle_thread_metadata_update({"threadId": rec.id, "gitInfo": {}}, sess)
    assert empty_git.value.code == INVALID_REQUEST == -32600
    assert empty_git.value.message == "gitInfo must include at least one field"

    # gitInfo.{branch,sha,originUrl} empty/whitespace -> INVALID_REQUEST (-32600)
    # "gitInfo.<field> must not be empty".
    for field in ("branch", "sha", "originUrl"):
        for blank in ("", "   "):
            with pytest.raises(JsonRpcError) as blank_git:
                await svc.handle_thread_metadata_update(
                    {"threadId": rec.id, "gitInfo": {field: blank}},
                    sess,
                )
            assert blank_git.value.code == INVALID_REQUEST == -32600
            assert blank_git.value.message == f"gitInfo.{field} must not be empty"

    # Non-string gitInfo field remains INVALID_PARAMS (-32602).
    with pytest.raises(JsonRpcError) as bad_git_type:
        await svc.handle_thread_metadata_update(
            {"threadId": rec.id, "gitInfo": {"sha": 123}},
            sess,
        )
    assert bad_git_type.value.code == INVALID_PARAMS == -32602


# ---------------------------------------------------------------------------
# 3. thread/start & thread/list raw .is_empty() without .strip()
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_thread_start_and_list_raw_project_id_is_empty(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    sess = _DummySession()
    ws = str(svc.default_workspace)

    root = tmp_path / "beta"
    root.mkdir()
    proj = (await svc.handle_project_create({"name": "Beta", "roots": [str(root)]}, sess))["project"]

    # thread/start: "" -> empty error; whitespace & padded ID -> project not found (INVALID_REQUEST).
    with pytest.raises(JsonRpcError) as exc:
        await svc.handle_thread_start({"cwd": ws, "projectId": ""}, sess)
    assert exc.value.code == INVALID_REQUEST == -32600
    assert exc.value.message == "projectId must not be empty"

    for raw in ("   ", f" {proj['id']} "):
        with pytest.raises(JsonRpcError) as exc:
            await svc.handle_thread_start({"cwd": ws, "projectId": raw}, sess)
        assert exc.value.code == INVALID_REQUEST == -32600
        assert exc.value.message == f"project not found: {raw}"

    # thread/start on unsupported store: "" hits empty check first; "   " hits unsupported store.
    svc_unsup = _make_service(tmp_path / "unsup_start", project_store=_NoProjectsStore())
    ws_unsup = str(svc_unsup.default_workspace)
    with pytest.raises(JsonRpcError) as exc:
        await svc_unsup.handle_thread_start({"cwd": ws_unsup, "projectId": ""}, sess)
    assert exc.value.code == INVALID_REQUEST == -32600
    assert exc.value.message == "projectId must not be empty"

    with pytest.raises(JsonRpcError) as exc:
        await svc_unsup.handle_thread_start({"cwd": ws_unsup, "projectId": "   "}, sess)
    assert exc.value.code == METHOD_NOT_FOUND
    assert exc.value.message == "projects is not supported yet"

    # thread/list: "" -> empty error; whitespace & padded ID -> project not found (INVALID_PARAMS).
    with pytest.raises(JsonRpcError) as exc:
        await svc.handle_thread_list({"projectId": ""}, sess)
    assert exc.value.code == INVALID_PARAMS == -32602
    assert exc.value.message == "projectId must not be empty"

    for raw in ("   ", f" {proj['id']} "):
        with pytest.raises(JsonRpcError) as exc:
            await svc.handle_thread_list({"projectId": raw}, sess)
        assert exc.value.code == INVALID_PARAMS == -32602
        assert exc.value.message == f"project not found: {raw}"


# ---------------------------------------------------------------------------
# 4. thread/section/move adjacent INVALID_REQUEST guards
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_thread_section_move_invalid_request_guards(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    sess = _DummySession()
    rec = _seed_thread(svc)
    other = _seed_thread(svc, title="other")

    # Empty or whitespace sectionId -> INVALID_REQUEST (-32600) "sectionId must not be empty".
    for blank in ("", "   "):
        with pytest.raises(JsonRpcError) as exc:
            await svc.handle_thread_section_move({"threadId": rec.id, "sectionId": blank}, sess)
        assert exc.value.code == INVALID_REQUEST == -32600
        assert exc.value.message == "sectionId must not be empty"

    # sectionId: null with non-null beforeThreadId -> INVALID_REQUEST (-32600).
    with pytest.raises(JsonRpcError) as exc:
        await svc.handle_thread_section_move(
            {"threadId": rec.id, "sectionId": None, "beforeThreadId": other.id},
            sess,
        )
    assert exc.value.code == INVALID_REQUEST == -32600
    assert exc.value.message == "beforeThreadId requires a non-null sectionId"

    # Non-string sectionId stays INVALID_PARAMS (-32602).
    with pytest.raises(JsonRpcError) as exc:
        await svc.handle_thread_section_move({"threadId": rec.id, "sectionId": 123}, sess)
    assert exc.value.code == INVALID_PARAMS == -32602

    # Valid unsectioned move (beforeThreadId omitted/null) still succeeds.
    assert await svc.handle_thread_section_move({"threadId": rec.id, "sectionId": None}, sess) == {}
