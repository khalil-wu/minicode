"""Batch 7 parity tests for codex-rs catalog, mcp, and feedback RPC contracts."""
from __future__ import annotations

import json
from pathlib import Path
from types import SimpleNamespace
from typing import Any
import zipfile

import pytest

from backend.app_server import extended_handlers as eh
from backend.app_server.protocol import INVALID_PARAMS, INVALID_REQUEST, JsonRpcError
from backend.app_server.service import AppServerService
from backend.conversations.repository import ConversationRepository


class _DummySession:
    def __init__(self) -> None:
        self.notifications: list[tuple[str, dict[str, Any]]] = []

    async def notify(self, method: str, params: dict[str, Any]) -> None:
        self.notifications.append((method, params))


def _make_service(tmp_path: Path, mcp_manager: Any = None) -> AppServerService:
    ws = tmp_path / "ws"
    ws.mkdir(exist_ok=True)
    svc = AppServerService(repository=ConversationRepository(tmp_path / "repo"), default_workspace=ws)
    svc.mcp_manager = mcp_manager
    return svc


# ---------------------------------------------------------------------------
# 1. experimentalFeature/list & permissionProfile/list cursor parsing
#    (codex-rs catalog_processor.rs:451-462, 514-525)
# ---------------------------------------------------------------------------

@pytest.mark.asyncio
async def test_experimental_feature_list_strict_ascii_cursor(tmp_path: Path) -> None:
    svc = _make_service(tmp_path)
    session = _DummySession()

    for bad_cursor in ("²", " 1", "1 ", "", "-1", "abc", "1.5"):
        with pytest.raises(JsonRpcError) as exc:
            await svc.handle_experimental_feature_list({"cursor": bad_cursor}, session)  # type: ignore[arg-type]
        assert exc.value.code == INVALID_REQUEST
        assert exc.value.message == f"invalid cursor: {bad_cursor}"

    for non_str in (12, True, ["0"]):
        with pytest.raises(JsonRpcError) as exc:
            await svc.handle_experimental_feature_list({"cursor": non_str}, session)  # type: ignore[arg-type]
        assert exc.value.code == INVALID_PARAMS

    page = await svc.handle_experimental_feature_list({"cursor": "0", "limit": 1}, session)  # type: ignore[arg-type]
    assert len(page["data"]) == 1

    with pytest.raises(JsonRpcError) as over_exc:
        await svc.handle_experimental_feature_list({"cursor": "9999"}, session)  # type: ignore[arg-type]
    assert over_exc.value.code == INVALID_REQUEST
    assert "exceeds total feature flags" in over_exc.value.message


@pytest.mark.asyncio
async def test_permission_profile_list_strict_ascii_cursor(tmp_path: Path) -> None:
    svc = _make_service(tmp_path)
    session = _DummySession()

    for bad_cursor in ("²", " 0", "0 ", "", "-1", "abc"):
        with pytest.raises(JsonRpcError) as exc:
            await svc.handle_permission_profile_list({"cursor": bad_cursor}, session)  # type: ignore[arg-type]
        assert exc.value.code == INVALID_REQUEST
        assert exc.value.message == f"invalid cursor: {bad_cursor}"

    with pytest.raises(JsonRpcError) as non_str:
        await svc.handle_permission_profile_list({"cursor": 0}, session)  # type: ignore[arg-type]
    assert non_str.value.code == INVALID_PARAMS

    with pytest.raises(JsonRpcError) as over_exc:
        await svc.handle_permission_profile_list({"cursor": "9999"}, session)  # type: ignore[arg-type]
    assert over_exc.value.code == INVALID_REQUEST
    assert "exceeds total permission profiles" in over_exc.value.message


# ---------------------------------------------------------------------------
# 2. mcpResource/read reserved _meta, originCallId, target validation
#    (codex-rs mcp_processor.rs:630-709, codex-mcp/src/connection_pool.rs:43)
# ---------------------------------------------------------------------------

class _StubReadClient:
    def __init__(self) -> None:
        self.read_uris: list[str] = []

    async def read_resource(self, uri: str) -> list[dict[str, Any]]:
        self.read_uris.append(uri)
        return [{"uri": uri, "text": "ok"}]


@pytest.mark.asyncio
async def test_mcp_resource_read_upstream_validation(tmp_path: Path) -> None:
    clients = {"demo": _StubReadClient(), "codex_apps": _StubReadClient()}
    mgr = SimpleNamespace(get_client=lambda name: clients.get(name))
    svc = _make_service(tmp_path, mcp_manager=mgr)
    session = _DummySession()

    # Non-object _meta -> INVALID_PARAMS
    with pytest.raises(JsonRpcError) as meta_type_exc:
        await svc.handle_mcp_resource_read(
            {"server": "demo", "uri": "res://a", "_meta": "bad"},
            session,  # type: ignore[arg-type]
        )
    assert meta_type_exc.value.code == INVALID_PARAMS

    # Globally reserved keys -> INVALID_REQUEST
    for key in ("x-codex-turn-metadata", "threadId", "codex/connectionLease"):
        with pytest.raises(JsonRpcError) as exc:
            await svc.handle_mcp_resource_read(
                {"server": "demo", "uri": "res://a", "_meta": {key: "v"}},
                session,  # type: ignore[arg-type]
            )
        assert exc.value.code == INVALID_REQUEST
        assert exc.value.message == f"reserved resource read metadata key: {key}"

    # codex_apps-specific reserved keys
    for meta, expected_key in (
        ({"connector_id": "conn-1"}, "connector_id"),
        ({"link_id": "link-1"}, "link_id"),
        ({"_codex_apps": {"resource_uri": "app://x"}}, "_codex_apps.resource_uri"),
    ):
        with pytest.raises(JsonRpcError) as exc:
            await svc.handle_mcp_resource_read(
                {"server": "codex_apps", "uri": "res://a", "_meta": meta},
                session,  # type: ignore[arg-type]
            )
        assert exc.value.code == INVALID_REQUEST
        assert exc.value.message == f"reserved resource read metadata key: {expected_key}"

    # Non-codex_apps server allows connector_id in _meta.
    res = await svc.handle_mcp_resource_read(
        {"server": "demo", "uri": "res://allowed", "_meta": {"connector_id": "conn-ok"}},
        session,  # type: ignore[arg-type]
    )
    assert res == {"contents": [{"uri": "res://allowed", "text": "ok"}]}

    # originCallId requires threadId -> INVALID_REQUEST
    with pytest.raises(JsonRpcError) as origin_exc:
        await svc.handle_mcp_resource_read(
            {"server": "codex_apps", "uri": "res://a", "originCallId": "call-1"},
            session,  # type: ignore[arg-type]
        )
    assert origin_exc.value.code == INVALID_REQUEST
    assert origin_exc.value.message == "originCallId requires threadId"

    # target validation -> INVALID_REQUEST
    for server, target in (
        ("demo", {"connectorId": "c1", "linkId": "l1"}),
        ("codex_apps", {"connectorId": "   ", "linkId": "l1"}),
        ("codex_apps", {"connectorId": "c1", "linkId": "  "}),
        ("codex_apps", {"connectorId": "c1", "linkId": "synthetic_link::abc"}),
    ):
        with pytest.raises(JsonRpcError) as target_exc:
            await svc.handle_mcp_resource_read(
                {"server": server, "uri": "res://a", "target": target},
                session,  # type: ignore[arg-type]
            )
        assert target_exc.value.code == INVALID_REQUEST
        assert target_exc.value.message == "target requires codex_apps, a connectorId, and a real linkId or null"

    # Valid codex_apps target passes through (including explicit linkId=None).
    ok = await svc.handle_mcp_resource_read(
        {"server": "codex_apps", "uri": "res://app", "target": {"connectorId": "c1", "linkId": None}},
        session,  # type: ignore[arg-type]
    )
    assert ok == {"contents": [{"uri": "res://app", "text": "ok"}]}


# ---------------------------------------------------------------------------
# 3. mcpServer/tool/call threadId injection into _meta
#    (codex-rs mcp_processor.rs:831-852)
# ---------------------------------------------------------------------------

class _StubToolClient:
    def __init__(self) -> None:
        self.calls: list[tuple[str, dict[str, Any], Any]] = []

    async def call_tool(self, name: str, args: dict[str, Any], request_meta: dict[str, Any] | None = None) -> dict[str, Any]:
        self.calls.append((name, args, request_meta))
        return {"content": [{"type": "text", "text": "done"}], "isError": False}


@pytest.mark.asyncio
async def test_mcp_tool_call_injects_thread_id_meta_without_mutating_caller(tmp_path: Path) -> None:
    client = _StubToolClient()
    mgr = SimpleNamespace(get_client=lambda name: client if name == "demo" else None)
    svc = _make_service(tmp_path, mcp_manager=mgr)
    session = _DummySession()

    caller_meta = {"progressToken": "p-1"}
    await svc.handle_mcp_tool_call(
        {"server": "demo", "tool": "ping", "threadId": "tid-42", "_meta": caller_meta},
        session,  # type: ignore[arg-type]
    )
    assert caller_meta == {"progressToken": "p-1"}
    assert client.calls[-1] == ("ping", {}, {"progressToken": "p-1", "threadId": "tid-42"})

    await svc.handle_mcp_tool_call(
        {"server": "demo", "tool": "ping", "threadId": "tid-99"},
        session,  # type: ignore[arg-type]
    )
    assert client.calls[-1] == ("ping", {}, {"threadId": "tid-99"})

    await svc.handle_mcp_tool_call(
        {"server": "demo", "tool": "ping"},
        session,  # type: ignore[arg-type]
    )
    assert client.calls[-1] == ("ping", {}, None)

    with pytest.raises(JsonRpcError) as bad_tid:
        await svc.handle_mcp_tool_call(
            {"server": "demo", "tool": "ping", "threadId": 123},
            session,  # type: ignore[arg-type]
        )
    assert bad_tid.value.code == INVALID_PARAMS


# ---------------------------------------------------------------------------
# 4. mcpServer/oauth/login error codes & messages
#    (codex-rs mcp_processor.rs:145-168, 190-192)
# ---------------------------------------------------------------------------

@pytest.mark.asyncio
async def test_mcp_oauth_login_missing_disabled_and_thread_id_errors(tmp_path: Path) -> None:
    mgr = SimpleNamespace(
        get_all_status=lambda: [{"name": "off-srv", "enabled": False, "disabled_reason": "policy"}],
    )
    svc = _make_service(tmp_path, mcp_manager=mgr)
    session = _DummySession()

    with pytest.raises(JsonRpcError) as blank_tid:
        await svc.handle_mcp_oauth_login({"name": "off-srv", "threadId": "   "}, session)  # type: ignore[arg-type]
    assert blank_tid.value.code == INVALID_REQUEST
    assert blank_tid.value.message == "invalid thread id: threadId must not be empty"

    with pytest.raises(JsonRpcError) as non_str_tid:
        await svc.handle_mcp_oauth_login({"name": "off-srv", "threadId": 7}, session)  # type: ignore[arg-type]
    assert non_str_tid.value.code == INVALID_PARAMS

    with pytest.raises(JsonRpcError) as missing_exc:
        await svc.handle_mcp_oauth_login({"name": "ghost"}, session)  # type: ignore[arg-type]
    assert missing_exc.value.code == INVALID_REQUEST
    assert missing_exc.value.message == "No MCP server named 'ghost' found."

    with pytest.raises(JsonRpcError) as disabled_exc:
        await svc.handle_mcp_oauth_login({"name": "off-srv"}, session)  # type: ignore[arg-type]
    assert disabled_exc.value.code == INVALID_REQUEST
    assert disabled_exc.value.message == "MCP server 'off-srv' is disabled: policy"


# ---------------------------------------------------------------------------
# 5. feedback/save validation & reserved tag stripping
#    (codex-rs feedback_processor.rs:67-125, 412-415)
# ---------------------------------------------------------------------------

class _FeedbackHarness(eh.AppServerExtendedHandlersMixin):
    def __init__(self, tmp_path: Path) -> None:
        self.default_workspace = tmp_path
        self.repository = ConversationRepository(tmp_path / "repo")
        self._feedback_save_inflight = 0


@pytest.mark.asyncio
async def test_feedback_save_validation_and_reserved_tag_stripping(tmp_path: Path) -> None:
    harness = _FeedbackHarness(tmp_path)
    session = _DummySession()

    # Missing / non-string savePath -> INVALID_PARAMS
    for bad_path in (None, 123, ["a"]):
        with pytest.raises(JsonRpcError) as exc:
            await harness.handle_feedback_save({"savePath": bad_path}, session)  # type: ignore[arg-type]
        assert exc.value.code == INVALID_PARAMS

    # Blank / relative savePath -> INVALID_REQUEST
    for rel_path in ("", "   ", "relative/feedback.zip"):
        with pytest.raises(JsonRpcError) as exc:
            await harness.handle_feedback_save({"savePath": rel_path}, session)  # type: ignore[arg-type]
        assert exc.value.code == INVALID_REQUEST
        assert exc.value.message == "feedback savePath must be an absolute host path"

    out_zip = tmp_path / "feedback.zip"
    # Field schema checks -> INVALID_PARAMS / INVALID_REQUEST
    with pytest.raises(JsonRpcError) as tid_type:
        await harness.handle_feedback_save({"savePath": str(out_zip), "threadId": 42}, session)  # type: ignore[arg-type]
    assert tid_type.value.code == INVALID_PARAMS

    with pytest.raises(JsonRpcError) as tid_blank:
        await harness.handle_feedback_save({"savePath": str(out_zip), "threadId": "  "}, session)  # type: ignore[arg-type]
    assert tid_blank.value.code == INVALID_REQUEST
    assert tid_blank.value.message == "invalid thread id: threadId must not be empty"

    with pytest.raises(JsonRpcError) as inc_type:
        await harness.handle_feedback_save({"savePath": str(out_zip), "includeLogs": "yes"}, session)  # type: ignore[arg-type]
    assert inc_type.value.code == INVALID_PARAMS

    with pytest.raises(JsonRpcError) as tags_type:
        await harness.handle_feedback_save({"savePath": str(out_zip), "tags": ["a"]}, session)  # type: ignore[arg-type]
    assert tags_type.value.code == INVALID_PARAMS

    with pytest.raises(JsonRpcError) as extra_type:
        await harness.handle_feedback_save({"savePath": str(out_zip), "extraLogFiles": "log.txt"}, session)  # type: ignore[arg-type]
    assert extra_type.value.code == INVALID_PARAMS

    # Real archive creation strips client-supplied prompt_hash / prompt_version tags.
    res = await harness.handle_feedback_save(
        {
            "savePath": str(out_zip),
            "classification": "bug",
            "reason": "Testing reserved tag stripping",
            "includeLogs": False,
            "tags": {
                "custom": "kept",
                "prompt_hash": "spoofed-hash",
                "prompt_version": "spoofed-v1",
            },
        },
        session,  # type: ignore[arg-type]
    )
    assert res["savedPath"] == str(out_zip)
    assert out_zip.is_file()
    with zipfile.ZipFile(out_zip) as zf:
        report_name = next(name for name in zf.namelist() if name.endswith("report.json"))
        report = json.loads(zf.read(report_name).decode("utf-8"))
    assert report["tags"] == {"custom": "kept"}
    assert "prompt_hash" not in report["tags"]
    assert "prompt_version" not in report["tags"]
    assert res["promptHash"] == report["promptHash"]
