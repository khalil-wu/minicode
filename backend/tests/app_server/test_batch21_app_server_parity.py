"""Batch 21 W7 parity tests for AppServerService SanitizedGitUrl, ordering, and serialization.

Cross-checked against /Volumes/D/MiniCode/.tmp/codex-src/codex-rs/:
1. `thread/metadata/update` `gitInfo.originUrl` sanitization & validation
   (app-server/src/request_processors/thread_processor.rs:2100-2109;
    protocol/src/sanitized_git_url.rs:26-114;
    protocol/src/sanitized_git_url_tests.rs:1-305):
   - Invalid Git remotes return INVALID_REQUEST (-32600) with static message
     `"gitInfo.originUrl must be a valid Git remote"` without echoing secrets.
   - Strips credentials across http(s), ssh, git, file, remote-helper prefixes,
     and SCP-style IPv4/IPv6 remotes while preserving `git@` only on SSH/SCP
     remotes without a password and keeping percent-encoded paths verbatim.
   - Rejects remote-helper command payloads containing whitespace and handles
     4,096 nested `hg::` prefixes iteratively.
2. `thread/metadata/update` validation, ephemeral, and not-found ordering
   (thread_processor.rs:2065-2167, 6710-6719):
   - Project lookup, empty-update check, and `gitInfo` validation (including
     `originUrl` before `sha` before `branch`) execute BEFORE thread existence
     or ephemeral persistence checks.
   - Missing durable threads return INVALID_REQUEST (-32600) `"thread not found: <id>"`
     (matching `core_thread_write_error` and `read_thread` mapping).
   - Live ephemeral threads return `"thread not found: <id>"` when `projectId`
     is present (`thread_store.read_thread` runs before `update_thread_metadata`),
     and `"ephemeral thread does not support metadata updates: <id>"` when only
     `gitInfo` and/or `daybreakEnabled` are updated.
3. `_serialize_thread` nullability and verbatim `project_id`
   (app-server-protocol/src/protocol/v2/thread_data.rs:238-243, 290-292;
    thread_processor.rs:6788, 6812; thread_summary.rs:294):
   - `daybreakEnabled` is always serialized (`null` when unset, never omitted).
   - `projectId` is always serialized verbatim without `.strip()`.
4. `turn_bridge.py` `toolOutput.name` raw `.is_empty()` and verbatim name
   (turn_processor.rs:568-570, 630):
   - Only `""` is rejected as empty (`INVALID_REQUEST` ``"`toolOutput.name` must not be empty"``).
   - Non-empty whitespace / padded names are preserved verbatim in both
     `validate_and_normalize_tool_output` and `build_turn_tool_output_message`.
"""
from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from backend.app_server.protocol import INVALID_REQUEST, JsonRpcError
from backend.app_server.service import (
    AppServerService,
    _sanitize_git_origin_url,
    _serialize_thread,
)
from backend.app_server.turn_bridge import (
    build_turn_tool_output_message,
    validate_and_normalize_tool_output,
)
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


def _seed_thread(svc: AppServerService, *, title: str = "batch21") -> Any:
    rec = svc.repository.create_conversation(
        title=title,
        workspace_root=str(svc.default_workspace),
        execution_cwd=str(svc.default_workspace),
    )
    svc.repository.save_conversation(rec)
    return rec


# ---------------------------------------------------------------------------
# 1. SanitizedGitUrl::try_from parity (sanitized_git_url_tests.rs)
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        # HTTPS / HTTP credentials & query/fragment authority boundaries.
        ("https://github.com/org/repo.git", "https://github.com/org/repo.git"),
        ("https://alice:secret@github.com/org/repo.git", "https://github.com/org/repo.git"),
        ("https://secret-token@github.com/org/repo.git", "https://github.com/org/repo.git"),
        ("https://:secret@github.com/org/repo.git", "https://github.com/org/repo.git"),
        ("https://alice:@github.com/org/repo.git", "https://github.com/org/repo.git"),
        (
            "https://alice%40example.com:secret%3Atoken@github.com/org/repo.git",
            "https://github.com/org/repo.git",
        ),
        ("https://alice:secret@github.com:443/org/repo.git", "https://github.com:443/org/repo.git"),
        ("https://alice:secret@[::1]:8443/org/repo.git", "https://[::1]:8443/org/repo.git"),
        ("http://example.com?@github.com/a/b", "http://example.com?@github.com/a/b"),
        ("http://user:password@example.com?@github.com/a/b", "http://example.com?@github.com/a/b"),
        ("https://example.com#@github.com/a/b", "https://example.com#@github.com/a/b"),
        ("https://user:password@example.com#@github.com/a/b", "https://example.com#@github.com/a/b"),
        # Non-HTTP credentials can contain '?' and '#'.
        ("ssh://user:synthetic?value@example.com/org/repo", "ssh://example.com/org/repo"),
        ("ssh://user:synthetic#value@example.com/org/repo", "ssh://example.com/org/repo"),
        ("git://user:synthetic?value@example.com/org/repo", "git://example.com/org/repo"),
        ("git://user:synthetic#value@example.com/org/repo", "git://example.com/org/repo"),
        ("file://user:synthetic?value@example.com/org/repo", "file://example.com/org/repo"),
        ("file://user:synthetic#value@example.com/org/repo", "file://example.com/org/repo"),
        # file:// userinfo and local path URL.
        ("file://alice:secret@localhost/repo.git", "file://localhost/repo.git"),
        ("file://secret-token@server/share/a%2Fb.git", "file://server/share/a%2Fb.git"),
        ("file://git:secret@server/share/repo.git", "file://server/share/repo.git"),
        ("file:///abs/path/repo.git", "file:///abs/path/repo.git"),
        # Remote helpers (including nested iterative stripping).
        ("hg::https://example.invalid/org/repo.git", "hg::https://example.invalid/org/repo.git"),
        (
            "hg::https://alice:secret@example.invalid/org/repo.git",
            "hg::https://example.invalid/org/repo.git",
        ),
        (
            "remote-hg::git@github.com:org/repo.git",
            "remote-hg::git@github.com:org/repo.git",
        ),
        (
            "remote-hg::file://alice:secret@server/share/repo.git",
            "remote-hg::file://server/share/repo.git",
        ),
        (
            "hg::" * 4096 + "https://alice:secret@example.invalid/org/repo.git",
            "hg::" * 4096 + "https://example.invalid/org/repo.git",
        ),
        # Percent-encoded path delimiters preserved verbatim.
        (
            "https://example.invalid/org/a%2Fb%3Fc%23d.git",
            "https://example.invalid/org/a%2Fb%3Fc%23d.git",
        ),
        (
            "https://alice:secret@example.invalid/org/a%2Fb%3Fc%23d.git",
            "https://example.invalid/org/a%2Fb%3Fc%23d.git",
        ),
        (
            "hg::https://alice:secret@example.invalid/org/a%2Fb.git",
            "hg::https://example.invalid/org/a%2Fb.git",
        ),
        # SSH/SCP `git` user preservation rules.
        ("git@github.com:org/repo.git", "git@github.com:org/repo.git"),
        ("ssh://git@github.com/org/repo.git", "ssh://git@github.com/org/repo.git"),
        ("ssh://git:secret@github.com/org/repo.git", "ssh://git@github.com/org/repo.git"),
        ("SSH://git@github.com/org/repo.git", "SSH://git@github.com/org/repo.git"),
        ("SSH://git:secret@github.com/org/repo.git", "SSH://git@github.com/org/repo.git"),
        ("alice@github.com:org/repo.git", "github.com:org/repo.git"),
        ("ssh://alice@github.com/org/repo.git", "ssh://github.com/org/repo.git"),
        ("https://git@github.com/org/repo.git", "https://github.com/org/repo.git"),
        # SCP-style IPv6 remotes with usernames and opaque paths.
        ("git@[2001:db8::1]:org/repo.git", "git@[2001:db8::1]:org/repo.git"),
        ("alice@[2001:db8::1]:org/repo.git", "[2001:db8::1]:org/repo.git"),
        ("alice@[::1]:dir name/repo", "[::1]:dir name/repo"),
        ("alice@[::1]:repo%FF.git", "[::1]:repo%FF.git"),
        ("git@[::1]:dir name/repo", "git@[::1]:dir name/repo"),
    ],
)
def test_sanitize_git_origin_url_accepts_and_sanitizes(raw: str, expected: str) -> None:
    assert _sanitize_git_origin_url(raw) == expected


@pytest.mark.parametrize(
    "raw",
    [
        "ext::sshpass -p secret-token ssh alice@example.com git-upload-pack /repo",
        "ext::ssh alice:secret-token@example.com git-upload-pack /repo",
        "https://alice:secret-token@[invalid",
        "not-a-url",
        "https://",
        "https:///repo.git",
        "https://github.com:99999/org/repo.git",
        "https://github.com:/org/repo.git",
        "https://bad host/repo.git",
        "file://",
        "git@",
        "@github.com:org/repo.git",
        "github.com:",
        "foo/bar:baz",
        "C:/repo.git",
        "alice@[invalid]:org/repo.git",
        "alice@[::1]:",
        "git:secret@[::1]:org/repo.git",
        "alice:secret@github.com:org/repo.git",
        "ext::",
        "https://example.com\n/org/repo.git",
        "ssh://alice@:22/repo.git",
    ],
)
def test_sanitize_git_origin_url_rejects_invalid_without_leaking_secret(raw: str) -> None:
    with pytest.raises(ValueError) as exc:
        _sanitize_git_origin_url(raw)
    assert str(exc.value) == "invalid git remote URL"
    assert "secret-token" not in str(exc.value)


@pytest.mark.asyncio
async def test_thread_metadata_update_enforces_sanitized_git_url(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    sess = _DummySession()
    rec = _seed_thread(svc)

    # Valid remote sanitizes before persisting.
    updated = await svc.handle_thread_metadata_update(
        {
            "threadId": rec.id,
            "gitInfo": {
                "originUrl": "ssh://git:super-secret@example.invalid/org/a%2Fb.git",
                "branch": "main",
            },
        },
        sess,
    )
    assert updated["thread"]["gitInfo"] == {
        "sha": None,
        "branch": "main",
        "originUrl": "ssh://git@example.invalid/org/a%2Fb.git",
    }

    # Invalid remote returns INVALID_REQUEST (-32600) with static message and preserves prior state.
    for bad in (
        "https://alice:secret-token@[invalid",
        "ext::sshpass -p secret-token ssh alice@example.com git-upload-pack /repo",
        "not-a-url",
    ):
        with pytest.raises(JsonRpcError) as exc:
            await svc.handle_thread_metadata_update(
                {"threadId": rec.id, "gitInfo": {"originUrl": bad, "branch": "   "}},
                sess,
            )
        assert exc.value.code == INVALID_REQUEST == -32600
        # originUrl validation runs before branch (thread_processor.rs:2100 before 2114).
        assert exc.value.message == "gitInfo.originUrl must be a valid Git remote"
        assert "secret-token" not in exc.value.message

    stored = svc.repository.get_conversation(rec.id)
    assert stored is not None
    assert stored.git_origin_url == "ssh://git@example.invalid/org/a%2Fb.git"
    assert stored.git_branch == "main"


# ---------------------------------------------------------------------------
# 2. thread/metadata/update ordering & core_thread_write_error
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_thread_metadata_update_validation_precedes_missing_and_ephemeral_checks(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    sess = _DummySession()
    ws = str(svc.default_workspace)

    missing_tid = "conv_does_not_exist"
    eph_tid = (await svc.handle_thread_start({"cwd": ws, "ephemeral": True}, sess))["thread"]["id"]

    root = tmp_path / "proj"
    root.mkdir()
    proj = (await svc.handle_project_create({"name": "P", "roots": [str(root)]}, sess))["project"]

    for tid in (missing_tid, eph_tid):
        # 1. project lookup runs before empty-update, gitInfo, and thread checks.
        with pytest.raises(JsonRpcError) as p_exc:
            await svc.handle_thread_metadata_update(
                {"threadId": tid, "projectId": "proj_missing", "gitInfo": {}},
                sess,
            )
        assert p_exc.value.code == INVALID_REQUEST == -32600
        assert p_exc.value.message == "project not found: proj_missing"

        # 2. Empty update runs before thread lookup / ephemeral check.
        with pytest.raises(JsonRpcError) as e_exc:
            await svc.handle_thread_metadata_update({"threadId": tid}, sess)
        assert e_exc.value.code == INVALID_REQUEST == -32600
        assert e_exc.value.message == "thread metadata update must include at least one field"

        # 3. Empty gitInfo runs before thread lookup / ephemeral check.
        with pytest.raises(JsonRpcError) as g_exc:
            await svc.handle_thread_metadata_update({"threadId": tid, "gitInfo": {}}, sess)
        assert g_exc.value.code == INVALID_REQUEST == -32600
        assert g_exc.value.message == "gitInfo must include at least one field"

        # 4. Invalid originUrl runs before sha/branch and before thread lookup / ephemeral check.
        with pytest.raises(JsonRpcError) as u_exc:
            await svc.handle_thread_metadata_update(
                {"threadId": tid, "gitInfo": {"originUrl": "not-a-remote", "sha": "  "}},
                sess,
            )
        assert u_exc.value.code == INVALID_REQUEST == -32600
        assert u_exc.value.message == "gitInfo.originUrl must be a valid Git remote"

    # Missing durable thread with valid update -> INVALID_REQUEST "thread not found: <tid>"
    # (core_thread_write_error, thread_processor.rs:6710-6714 & read_thread at 2145-2147).
    for valid_patch in (
        {"gitInfo": {"branch": "main"}},
        {"daybreakEnabled": True},
        {"projectId": proj["id"]},
        {"projectId": ""},
    ):
        with pytest.raises(JsonRpcError) as nf_exc:
            await svc.handle_thread_metadata_update({"threadId": missing_tid, **valid_patch}, sess)
        assert nf_exc.value.code == INVALID_REQUEST == -32600
        assert nf_exc.value.message == f"thread not found: {missing_tid}"

    # Ephemeral thread:
    # - with projectId -> thread_store.read_thread runs first -> "thread not found: <tid>".
    for proj_patch in ({"projectId": proj["id"]}, {"projectId": ""}):
        with pytest.raises(JsonRpcError) as eph_p_exc:
            await svc.handle_thread_metadata_update({"threadId": eph_tid, **proj_patch}, sess)
        assert eph_p_exc.value.code == INVALID_REQUEST == -32600
        assert eph_p_exc.value.message == f"thread not found: {eph_tid}"

    # - without projectId -> update_thread_metadata rejects ephemeral thread.
    for non_proj_patch in ({"gitInfo": {"branch": "feat"}}, {"daybreakEnabled": False}):
        with pytest.raises(JsonRpcError) as eph_exc:
            await svc.handle_thread_metadata_update({"threadId": eph_tid, **non_proj_patch}, sess)
        assert eph_exc.value.code == INVALID_REQUEST == -32600
        assert eph_exc.value.message == f"ephemeral thread does not support metadata updates: {eph_tid}"


# ---------------------------------------------------------------------------
# 3. _serialize_thread: daybreakEnabled nullable & raw project_id
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("snapshot", "expected_daybreak"),
    [
        ({}, None),
        ({"daybreak_enabled": None}, None),
        ({"daybreak_enabled": True}, True),
        ({"daybreak_enabled": False}, False),
        ({"daybreak_enabled": "yes"}, None),
    ],
)
@pytest.mark.parametrize(
    ("raw_project_id", "expected_project_id"),
    [
        (None, None),
        ("", None),
        ("   ", "   "),
        ("  proj_raw  ", "  proj_raw  "),
    ],
)
def test_serialize_thread_daybreak_nullable_and_raw_project_id(
    snapshot: dict[str, Any],
    expected_daybreak: bool | None,
    raw_project_id: str | None,
    expected_project_id: str | None,
) -> None:
    record = SimpleNamespace(
        id="conv_ser_1",
        project_id=raw_project_id,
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
        context_snapshot=snapshot,
        thread_source="vscode",
    )
    payload = _serialize_thread(record)
    assert "daybreakEnabled" in payload
    assert payload["daybreakEnabled"] is expected_daybreak
    assert "projectId" in payload
    assert payload["projectId"] == expected_project_id


@pytest.mark.asyncio
async def test_thread_start_read_list_always_emit_nullable_daybreak_enabled(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    svc = _make_service(tmp_path)
    sess = _DummySession()
    ws = str(svc.default_workspace)

    started = await svc.handle_thread_start({"cwd": ws}, sess)
    tid = started["thread"]["id"]
    assert "daybreakEnabled" in started["thread"]
    assert started["thread"]["daybreakEnabled"] is None

    read = await svc.handle_thread_read({"threadId": tid}, sess)
    assert "daybreakEnabled" in read["thread"]
    assert read["thread"]["daybreakEnabled"] is None

    listed = await svc.handle_thread_list({}, sess)
    by_id = {t["id"]: t for t in listed["data"]}
    assert "daybreakEnabled" in by_id[tid]
    assert by_id[tid]["daybreakEnabled"] is None


# ---------------------------------------------------------------------------
# 4. turn_bridge.py toolOutput.name raw .is_empty() & verbatim name
# ---------------------------------------------------------------------------


def test_tool_output_name_raw_is_empty_and_preserved_verbatim() -> None:
    # Empty string rejected.
    with pytest.raises(ValueError) as empty_exc:
        validate_and_normalize_tool_output({"name": "", "output": "ok"}, has_non_empty_input=False)
    assert str(empty_exc.value) == "toolOutput.name must be a non-empty string"

    # Non-string rejected as serde deserialization error (INVALID_REQUEST upstream).
    with pytest.raises(ValueError) as type_exc:
        validate_and_normalize_tool_output({"name": 42, "output": "ok"}, has_non_empty_input=False)
    assert str(type_exc.value) == "Invalid request: invalid type: integer `42`, expected a string"

    # Whitespace-only and padded names are non-empty under raw .is_empty() and kept verbatim.
    for raw_name in ("   ", "\t", "  lookup  "):
        spec = validate_and_normalize_tool_output(
            {"name": raw_name, "output": "ok"},
            has_non_empty_input=False,
        )
        assert spec is not None
        assert spec["name"] == raw_name
        msg = build_turn_tool_output_message(spec)
        assert msg.name == raw_name
        assert msg.provider_items[0]["name"] == raw_name
        assert msg.content_metadata["tool_name"] == raw_name


@pytest.mark.asyncio
async def test_turn_start_tool_output_name_type_and_empty_checks(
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

    with pytest.raises(JsonRpcError) as type_exc:
        await svc.handle_turn_start(
            {"threadId": rec.id, "input": [], "toolOutput": {"name": 123, "output": "ok"}},
            sess,
        )
    assert type_exc.value.code == INVALID_REQUEST == -32600
    assert type_exc.value.message == "Invalid request: invalid type: integer `123`, expected a string"
