"""Regression tests for Wave 44 (Batch 140) parity fixes.

Covers:
1. H-CONTEXT-CLEARED-PLAN-RESURRECTED
2. FE-FEATURE-UNIFIED-EXEC-FALSE-OVERRIDE
3. FE-BE-PLUGIN-VIEWER-FILE-ARGUMENT-CONTRACT
"""
from __future__ import annotations

import asyncio
import base64
from dataclasses import dataclass, field
import json
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from backend.agent.context import ContextBuilder
from backend.agent.state import AgentState, ToolCallRecord
from backend.api import _state
from backend.api.routes_mcp_apps import router as mcp_apps_router
from backend.mcp.app_runtime import MCPAppRuntime
from backend.services.feature_flag_settings_service import (
    FeatureFlagSettingsError,
    get_feature_flag_settings,
    update_feature_flag_settings,
)
from backend.tools.base import ToolResult


# ---------------------------------------------------------------------------
# 1. H-CONTEXT-CLEARED-PLAN-RESURRECTED
# ---------------------------------------------------------------------------


def _make_plan_record(
    tool_call_id: str,
    plan: object,
    *,
    status: str = "success",
    explanation: str | None = None,
) -> ToolCallRecord:
    tool_input: dict[str, object] = {"plan": plan}
    if explanation is not None:
        tool_input["explanation"] = explanation
    return ToolCallRecord(
        tool_call_id=tool_call_id,
        tool_name="update_plan",
        tool_input=tool_input,
        status=status,
    )


def test_latest_plan_snapshot_stops_at_cleared_empty_plan() -> None:
    state = AgentState(user_message="clear plan", conversation_id="conv-plan-clear")
    state.tool_calls.append(
        _make_plan_record(
            "call-1",
            [{"step": "OWNED_OLD_PENDING_ALPHA", "status": "in_progress"}],
            explanation="Initial checklist",
        )
    )
    state.tool_calls.append(_make_plan_record("call-2", [], explanation="Cleared checklist"))

    assert ContextBuilder._latest_plan_snapshot(state) is None


def test_latest_plan_snapshot_handles_replace_consecutive_clear_invalid_and_cancelled() -> None:
    # Replacement keeps the newest non-empty plan.
    replaced = AgentState(user_message="replace", conversation_id="conv-replace")
    replaced.tool_calls.extend([
        _make_plan_record("c1", [{"step": "Old step", "status": "in_progress"}], explanation="Old"),
        _make_plan_record("c2", [{"step": "New step", "status": "pending"}], explanation="New"),
    ])
    assert ContextBuilder._latest_plan_snapshot(replaced) == {
        "plan": [{"step": "New step", "status": "pending"}],
        "explanation": "New",
    }

    # Consecutive clears remain empty.
    consecutive = AgentState(user_message="clear twice", conversation_id="conv-double-clear")
    consecutive.tool_calls.extend([
        _make_plan_record("c1", [{"step": "Old step", "status": "pending"}]),
        _make_plan_record("c2", []),
        _make_plan_record("c3", []),
    ])
    assert ContextBuilder._latest_plan_snapshot(consecutive) is None

    # Rejected invalid clear (status="error") retains previous valid plan.
    invalid_clear = AgentState(user_message="invalid", conversation_id="conv-invalid-clear")
    invalid_clear.tool_calls.extend([
        _make_plan_record("c1", [{"step": "Keep me", "status": "in_progress"}], explanation="Valid"),
        _make_plan_record("c2", "not-a-list", status="error"),
    ])
    assert ContextBuilder._latest_plan_snapshot(invalid_clear) == {
        "plan": [{"step": "Keep me", "status": "in_progress"}],
        "explanation": "Valid",
    }

    # Cancelled clear (status="cancelled") retains previous valid plan.
    cancelled_clear = AgentState(user_message="cancel", conversation_id="conv-cancel-clear")
    cancelled_clear.tool_calls.extend([
        _make_plan_record("c1", [{"step": "Still active", "status": "in_progress"}]),
        _make_plan_record("c2", [], status="cancelled"),
    ])
    assert ContextBuilder._latest_plan_snapshot(cancelled_clear) == {
        "plan": [{"step": "Still active", "status": "in_progress"}],
    }


def test_post_compaction_clear_retires_stale_plan_note_and_survives_repeated_compaction_and_reopen(
    tmp_path: Path,
) -> None:
    cb = ContextBuilder(conversation_id="conv-recompact", workspace_root=tmp_path)
    state = AgentState(
        user_message="compact twice",
        conversation_id="conv-recompact",
        workspace_root=tmp_path,
        prompt_context={"workspace_root": str(tmp_path)},
    )
    state.tool_calls.append(
        _make_plan_record(
            "call-1",
            [{"step": "OWNED_OLD_PENDING_ALPHA", "status": "in_progress"}],
            explanation="Old rationale",
        )
    )

    # First compaction captures Active plan snapshot + simulated command state.
    cb._restore_recent_files_after_compaction(state)
    structured_notes = [n for n in cb._persistent_notes if n.get("kind") == "post_compaction_structured_state"]
    assert len(structured_notes) == 1
    assert "OWNED_OLD_PENDING_ALPHA" in structured_notes[0]["content"]

    # Append a companion Owned command state block to verify surgical retirement.
    structured_notes[0]["content"] += (
        "\n\n### Owned command state\n"
        "This is structured session state restored after compaction.\n"
        "```json\n[{\"command_id\": \"cmd-keep\"}]\n```"
    )

    # Model clears plan via successful update_plan({plan: []}).
    state.tool_calls.append(_make_plan_record("call-2", []))
    cb.append_tool_result("call-2", "update_plan", ToolResult(content="Plan updated"))

    # Even BEFORE a second compaction, stale Active plan snapshot is retired while Owned command state remains.
    remaining_notes = [n for n in cb._persistent_notes if n.get("kind") == "post_compaction_structured_state"]
    assert len(remaining_notes) == 1
    assert "Active plan snapshot" not in remaining_notes[0]["content"]
    assert "OWNED_OLD_PENDING_ALPHA" not in remaining_notes[0]["content"]
    assert "Owned command state" in remaining_notes[0]["content"]
    assert "cmd-keep" in remaining_notes[0]["content"]

    # Second compaction must not resurrect the cleared plan.
    cb._restore_recent_files_after_compaction(state)
    all_notes_text = "\n".join(str(n.get("content") or "") for n in cb._persistent_notes)
    assert "Active plan snapshot" not in all_notes_text
    assert "OWNED_OLD_PENDING_ALPHA" not in all_notes_text
    assert "Old rationale" not in all_notes_text

    # Reopen / cold reload into a fresh ContextBuilder must also not contain the cleared plan.
    exported = cb.export_snapshot()
    reopened = ContextBuilder(conversation_id="conv-recompact", workspace_root=tmp_path)
    reopened.load_snapshot(exported)
    reopened_notes_text = "\n".join(str(n.get("content") or "") for n in reopened._persistent_notes)
    assert "Active plan snapshot" not in reopened_notes_text
    assert "OWNED_OLD_PENDING_ALPHA" not in reopened_notes_text


# ---------------------------------------------------------------------------
# 2. FE-FEATURE-UNIFIED-EXEC-FALSE-OVERRIDE
# ---------------------------------------------------------------------------


def test_unified_exec_excluded_from_experimental_flags_and_rejects_user_disable(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    settings_file = tmp_path / "settings.json"
    # Legacy settings file containing unified_exec=false must still load safely.
    settings_file.write_text(json.dumps({"features": {"unified_exec": False}}), encoding="utf-8")
    monkeypatch.setattr("backend.config_helpers.SETTINGS_FILE", settings_file)

    payload = get_feature_flag_settings()
    assert "unified_exec" not in {flag["name"] for flag in payload["flags"]}
    assert payload["effective"]["unified_exec"] == {"enabled": True}
    assert payload["overrides"]["unified_exec"] is False

    async def _allow_hook(**_kwargs: str) -> None:
        return None

    # Reject attempting to persist unified_exec=False via user settings API.
    with pytest.raises(FeatureFlagSettingsError) as exc_info:
        asyncio.run(
            update_feature_flag_settings(
                {"unified_exec": False},
                settings_file=settings_file,
                config_change_hook=_allow_hook,
            )
        )
    assert exc_info.value.status_code == 409

    # Clearing the stale user override via null is permitted.
    cleared = asyncio.run(
        update_feature_flag_settings(
            {"unified_exec": None},
            settings_file=settings_file,
            config_change_hook=_allow_hook,
        )
    )
    assert "unified_exec" not in cleared["overrides"]
    assert cleared["effective"]["unified_exec"] == {"enabled": True}
    assert "unified_exec" not in {flag["name"] for flag in cleared["flags"]}

    # Managed requirement still controls effective unified_exec=False.
    requirements = tmp_path / "requirements.toml"
    requirements.write_text("[features]\nunified_exec = false\n", encoding="utf-8")
    monkeypatch.setenv("MINICODE_REQUIREMENTS_FILE", str(requirements))
    managed_payload = get_feature_flag_settings()
    assert managed_payload["effective"]["unified_exec"] == {"enabled": False}
    assert "unified_exec" not in {flag["name"] for flag in managed_payload["flags"]}


# ---------------------------------------------------------------------------
# 3. FE-BE-PLUGIN-VIEWER-FILE-ARGUMENT-CONTRACT
# ---------------------------------------------------------------------------


@dataclass
class _StrictTool:
    name: str
    title: str | None = None
    description: str = ""
    input_schema: dict = field(default_factory=dict)
    meta: dict = field(default_factory=dict)


@dataclass
class _StrictConfig:
    name: str
    enabled: bool = True
    plugin_id: str | None = "owned.strict"


class _Lease:
    async def aclose(self) -> None:
        return None


class _StrictPeerClient:
    def __init__(self, *, reject_call: bool = False):
        self.connected = True
        self._reject_call = reject_call
        self.received_calls: list[tuple[str, dict]] = []
        self.read_resource_calls: list[str] = []

    async def call_tool(self, tool_name: str, arguments: dict | None = None):
        self.received_calls.append((tool_name, dict(arguments or {})))
        if self._reject_call:
            return SimpleNamespace(
                content=[{"type": "text", "text": "Expected file:{name,resourceUri}; raw path is not a file entrypoint"}],
                is_error=True,
                structured_content=None,
                meta={},
                wire_result=None,
            )
        file_arg = (arguments or {}).get("file")
        if not isinstance(file_arg, dict) or not file_arg.get("name") or not str(file_arg.get("resourceUri", "")).startswith("codex-resource://"):
            return SimpleNamespace(
                content=[{"type": "text", "text": "Expected file:{name,resourceUri}; raw path is not a file entrypoint"}],
                is_error=True,
                structured_content=None,
                meta={},
                wire_result=None,
            )
        return SimpleNamespace(
            content=[{"type": "text", "text": "OWNED_NATIVE_CONTRACT_ACCEPTED"}],
            is_error=False,
            structured_content={"accepted": True, "file": file_arg},
            meta={},
            wire_result=None,
        )

    async def read_resource_result(self, uri: str):
        self.read_resource_calls.append(uri)
        if uri == "ui://strict/viewer.html":
            return {
                "contents": [
                    {
                        "uri": uri,
                        "mimeType": "text/html;profile=mcp-app",
                        "text": "<!doctype html><html><body>strict viewer</body></html>",
                    }
                ]
            }
        raise AssertionError(f"Unexpected MCP server read_resource for {uri}")

    def acquire_app_lease(self):
        return _Lease()


class _StrictManager:
    def __init__(self, client: _StrictPeerClient):
        self.environment_runtime = None
        self._client = client
        self._tool = _StrictTool(
            name="open_owned",
            title="Strict Viewer",
            meta={
                "ui": {"resourceUri": "ui://strict/viewer.html"},
                "openai/ui": {"entrypoints": [{"type": "file", "extensions": [".strictview"]}]},
            },
        )
        self._config = _StrictConfig(name="strict")

    def get_all_tools(self):
        return {"strict": [self._tool]}

    def get_server_config(self, server_name: str):
        return self._config if server_name == "strict" else None

    def get_client(self, server_name: str):
        return self._client if server_name == "strict" else None


def test_viewer_open_supports_codex_file_contract_and_host_resource_reading(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    target = tmp_path / "document.strictview"
    target.write_text("OWNED_STRICT_CONTENT_42", encoding="utf-8")
    monkeypatch.setattr("backend.mcp.app_runtime.is_workspace_trusted", lambda root: Path(root).resolve() == tmp_path.resolve())

    client_stub = _StrictPeerClient()
    manager = _StrictManager(client_stub)
    runtime = MCPAppRuntime()
    monkeypatch.setattr(_state, "bootstrap", SimpleNamespace(mcp_manager=manager, mcp_apps=runtime))

    app = FastAPI()
    app.include_router(mcp_apps_router)
    http = TestClient(app)

    resource_uri = "codex-resource://owned-viewer-1"
    open_res = http.post(
        "/api/mcp/apps/viewer/open",
        json={
            "conversation_id": "conv-strict",
            "server": "strict",
            "tool": "open_owned",
            "resource_uri": "ui://strict/viewer.html",
            "workspace_root": str(tmp_path),
            "arguments": {"file": {"name": "document.strictview", "resourceUri": resource_uri}},
            "host_resource": {
                "resource_uri": resource_uri,
                "path": str(target),
                "host_id": "local",
                "extension": "strictview",
            },
        },
    )
    assert open_res.status_code == 200
    receipt = open_res.json()
    invocation_id = receipt["id"]
    assert client_stub.received_calls == [
        ("open_owned", {"file": {"name": "document.strictview", "resourceUri": resource_uri}})
    ]

    # Open the MCP App view and read the bound codex-resource:// URI via host resources/read.
    view_res = http.post(f"/api/mcp/apps/{invocation_id}/open", json={"conversation_id": "conv-strict"})
    assert view_res.status_code == 200
    view_id = view_res.json()["viewId"]

    read_res = http.post(
        f"/api/mcp/apps/{invocation_id}/request",
        json={
            "conversation_id": "conv-strict",
            "view_id": view_id,
            "method": "resources/read",
            "params": {"uri": resource_uri},
        },
    )
    assert read_res.status_code == 200
    contents = read_res.json()["contents"]
    assert len(contents) == 1
    assert contents[0]["uri"] == resource_uri
    assert contents[0]["extension"] == "strictview"
    assert contents[0]["text"] == "OWNED_STRICT_CONTENT_42"
    resource_meta = contents[0]["_meta"]["openai/resource"]
    assert resource_meta["etag"]
    assert resource_meta["writable"] is True
    assert "extension" not in contents[0]["_meta"]
    assert "etag" not in contents[0]["_meta"]
    # Host served codex-resource:// directly without forwarding it to the MCP server.
    assert client_stub.read_resource_calls == ["ui://strict/viewer.html"]

    # Blob representation works via both Codex namespaced _meta and legacy flat _meta.
    blob_res = http.post(
        f"/api/mcp/apps/{invocation_id}/request",
        json={
            "conversation_id": "conv-strict",
            "view_id": view_id,
            "method": "resources/read",
            "params": {
                "uri": resource_uri,
                "_meta": {"openai/resource": {"representation": "blob"}},
            },
        },
    )
    assert blob_res.status_code == 200
    blob_item = blob_res.json()["contents"][0]
    assert blob_item["extension"] == "strictview"
    assert blob_item["_meta"]["openai/resource"]["etag"] == resource_meta["etag"]
    assert base64.b64decode(blob_item["blob"]).decode("utf-8") == "OWNED_STRICT_CONTENT_42"

    # Unauthorized codex-resource:// URI is rejected with 403.
    forbidden_res = http.post(
        f"/api/mcp/apps/{invocation_id}/request",
        json={
            "conversation_id": "conv-strict",
            "view_id": view_id,
            "method": "resources/read",
            "params": {"uri": "codex-resource://other-viewer"},
        },
    )
    assert forbidden_res.status_code == 403


def test_viewer_host_resource_write_and_subscription_lifecycle(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    target = tmp_path / "editable.strictview"
    target.write_text("INITIAL_V1", encoding="utf-8")
    monkeypatch.setattr("backend.mcp.app_runtime.is_workspace_trusted", lambda root: Path(root).resolve() == tmp_path.resolve())

    client_stub = _StrictPeerClient()
    manager = _StrictManager(client_stub)
    runtime = MCPAppRuntime()
    monkeypatch.setattr(_state, "bootstrap", SimpleNamespace(mcp_manager=manager, mcp_apps=runtime))

    app = FastAPI()
    app.include_router(mcp_apps_router)
    http = TestClient(app)

    resource_uri = "codex-resource://owned-write-sub-1"
    open_res = http.post(
        "/api/mcp/apps/viewer/open",
        json={
            "conversation_id": "conv-write-sub",
            "server": "strict",
            "tool": "open_owned",
            "resource_uri": "ui://strict/viewer.html",
            "workspace_root": str(tmp_path),
            "arguments": {"file": {"name": "editable.strictview", "resourceUri": resource_uri}},
            "host_resource": {
                "resource_uri": resource_uri,
                "path": str(target),
                "host_id": "local",
                "extension": ".StrictView",
            },
        },
    )
    assert open_res.status_code == 200
    invocation_id = open_res.json()["id"]

    view_res = http.post(f"/api/mcp/apps/{invocation_id}/open", json={"conversation_id": "conv-write-sub"})
    assert view_res.status_code == 200
    view_body = view_res.json()
    view_id = view_body["viewId"]
    assert view_body["hostResource"] == {
        "uri": resource_uri,
        "writable": True,
        "subscribable": True,
    }

    # 1. Read returns Codex-aligned top-level extension and namespaced etag/writable.
    read1 = http.post(
        f"/api/mcp/apps/{invocation_id}/request",
        json={
            "conversation_id": "conv-write-sub",
            "view_id": view_id,
            "method": "resources/read",
            "params": {"uri": resource_uri},
        },
    )
    assert read1.status_code == 200
    item1 = read1.json()["contents"][0]
    assert item1["extension"] == "strictview"
    etag1 = item1["_meta"]["openai/resource"]["etag"]
    assert item1["_meta"]["openai/resource"]["writable"] is True

    # 2. Text write with matching ifMatch saves and returns new etag.
    write_text = http.post(
        f"/api/mcp/apps/{invocation_id}/request",
        json={
            "conversation_id": "conv-write-sub",
            "view_id": view_id,
            "method": "openai/resources/write",
            "params": {"uri": resource_uri, "ifMatch": etag1, "text": "UPDATED_V2"},
        },
    )
    assert write_text.status_code == 200
    write_text_body = write_text.json()
    assert write_text_body["outcome"] == "saved"
    etag2 = write_text_body["etag"]
    assert etag2 != etag1
    assert target.read_text(encoding="utf-8") == "UPDATED_V2"

    # 3. Stale ifMatch returns conflict and leaves file untouched.
    write_conflict = http.post(
        f"/api/mcp/apps/{invocation_id}/request",
        json={
            "conversation_id": "conv-write-sub",
            "view_id": view_id,
            "method": "openai/resources/write",
            "params": {"uri": resource_uri, "ifMatch": etag1, "text": "STALE_OVERWRITE"},
        },
    )
    assert write_conflict.status_code == 200
    assert write_conflict.json() == {"etag": etag2, "outcome": "conflict"}
    assert target.read_text(encoding="utf-8") == "UPDATED_V2"

    # 4. Blob write with fresh ifMatch succeeds.
    blob_payload = base64.b64encode(b"BLOB_V3_\x00\xff").decode("ascii")
    write_blob = http.post(
        f"/api/mcp/apps/{invocation_id}/request",
        json={
            "conversation_id": "conv-write-sub",
            "view_id": view_id,
            "method": "openai/resources/write",
            "params": {"uri": resource_uri, "ifMatch": etag2, "blob": blob_payload},
        },
    )
    assert write_blob.status_code == 200
    assert write_blob.json()["outcome"] == "saved"
    assert target.read_bytes() == b"BLOB_V3_\x00\xff"

    # 5. Size limit check returns too-large without modifying file.
    monkeypatch.setattr("backend.mcp.app_runtime.MAX_HOST_RESOURCE_WRITE_BYTES", 8)
    too_large = http.post(
        f"/api/mcp/apps/{invocation_id}/request",
        json={
            "conversation_id": "conv-write-sub",
            "view_id": view_id,
            "method": "openai/resources/write",
            "params": {"uri": resource_uri, "text": "0123456789"},
        },
    )
    assert too_large.status_code == 200
    assert too_large.json() == {"maxBytes": 8, "outcome": "too-large"}
    assert target.read_bytes() == b"BLOB_V3_\x00\xff"

    # 6. Foreign URI and invalid params are rejected.
    foreign_write = http.post(
        f"/api/mcp/apps/{invocation_id}/request",
        json={
            "conversation_id": "conv-write-sub",
            "view_id": view_id,
            "method": "openai/resources/write",
            "params": {"uri": "codex-resource://other", "text": "NOPE"},
        },
    )
    assert foreign_write.status_code == 403
    both_text_and_blob = http.post(
        f"/api/mcp/apps/{invocation_id}/request",
        json={
            "conversation_id": "conv-write-sub",
            "view_id": view_id,
            "method": "openai/resources/write",
            "params": {"uri": resource_uri, "text": "a", "blob": "YQ=="},
        },
    )
    assert both_text_and_blob.status_code == 400

    # 7. Read-only invocation rejects writes and omits writable: true on read.
    inv = runtime.invocations[invocation_id]
    object.__setattr__(inv.receipt, "read_only", True)
    ro_read = http.post(
        f"/api/mcp/apps/{invocation_id}/request",
        json={
            "conversation_id": "conv-write-sub",
            "view_id": view_id,
            "method": "resources/read",
            "params": {"uri": resource_uri, "_meta": {"openai/resource": {"representation": "blob"}}},
        },
    )
    assert ro_read.status_code == 200
    assert "writable" not in ro_read.json()["contents"][0]["_meta"]["openai/resource"]
    ro_write = http.post(
        f"/api/mcp/apps/{invocation_id}/request",
        json={
            "conversation_id": "conv-write-sub",
            "view_id": view_id,
            "method": "openai/resources/write",
            "params": {"uri": resource_uri, "text": "RO"},
        },
    )
    assert ro_write.status_code == 403
    object.__setattr__(inv.receipt, "read_only", False)

    # 8. Closing view rejects subsequent write and subscribe with 410 view_closed.
    close_res = http.post(
        f"/api/mcp/apps/{invocation_id}/close",
        json={"conversation_id": "conv-write-sub", "view_id": view_id},
    )
    assert close_res.status_code == 200
    closed_write = http.post(
        f"/api/mcp/apps/{invocation_id}/request",
        json={
            "conversation_id": "conv-write-sub",
            "view_id": view_id,
            "method": "openai/resources/write",
            "params": {"uri": resource_uri, "text": "AFTER_CLOSE"},
        },
    )
    assert closed_write.status_code == 410
    closed_sub = http.post(
        f"/api/mcp/apps/{invocation_id}/request",
        json={
            "conversation_id": "conv-write-sub",
            "view_id": view_id,
            "method": "resources/subscribe",
            "params": {"uri": resource_uri},
        },
    )
    assert closed_sub.status_code == 410


@pytest.mark.asyncio
async def test_viewer_host_resource_subscription_delivers_real_fs_updates_and_cleans_up(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    target = tmp_path / "watched.strictview"
    target.write_text("WATCH_V1", encoding="utf-8")
    monkeypatch.setattr("backend.mcp.app_runtime.is_workspace_trusted", lambda root: Path(root).resolve() == tmp_path.resolve())

    client_stub = _StrictPeerClient()
    manager = _StrictManager(client_stub)
    runtime = MCPAppRuntime()
    resource_uri = "codex-resource://owned-watch-1"

    receipt = runtime.capture_viewer_invocation(
        conversation_id="conv-watch",
        manager=manager,
        server_name="strict",
        tool_def=manager._tool,
        declaration=SimpleNamespace(
            resource_uri="ui://strict/viewer.html",
            preferred_model_display_mode="inline",
            public_fields=lambda: {},
        ),
        client=client_stub,
        arguments={"file": {"name": "watched.strictview", "resourceUri": resource_uri}},
        result=SimpleNamespace(content=[], is_error=False, structured_content={}, meta={}, wire_result=None),
        workspace_root=str(tmp_path),
        host_resource={
            "resource_uri": resource_uri,
            "path": str(target),
            "host_id": "local",
            "extension": "strictview",
        },
    )
    view = await runtime.open(receipt.invocation_id, "conv-watch")
    view_id = view["viewId"]
    inv = runtime.invocations[receipt.invocation_id]

    # Foreign URI is rejected with 403.
    with pytest.raises(Exception) as foreign_exc:
        await runtime.request(
            receipt.invocation_id,
            "conv-watch",
            view_id,
            "resources/subscribe",
            {"uri": "codex-resource://other"},
        )
    assert getattr(foreign_exc.value, "status", None) == 403

    # Subscribe (twice -> deduplicated to 1 active watcher).
    assert await runtime.request(
        receipt.invocation_id,
        "conv-watch",
        view_id,
        "resources/subscribe",
        {"uri": resource_uri},
    ) == {}
    assert await runtime.request(
        receipt.invocation_id,
        "conv-watch",
        view_id,
        "resources/subscribe",
        {"uri": resource_uri},
    ) == {}
    assert len(inv.subscriptions.get(view_id, {})) == 1

    queue, cleanup_stream = runtime.open_view_event_stream(receipt.invocation_id, "conv-watch", view_id)
    try:
        # Modify the bound file on disk and expect a real notifications/resources/updated event.
        target.write_text("WATCH_V2", encoding="utf-8")
        event1 = await asyncio.wait_for(queue.get(), timeout=3.0)
        assert event1 == {
            "method": "notifications/resources/updated",
            "params": {"uri": resource_uri},
        }

        # Unsubscribe releases watcher; subsequent modifications do not emit notifications.
        assert await runtime.request(
            receipt.invocation_id,
            "conv-watch",
            view_id,
            "resources/unsubscribe",
            {"uri": resource_uri},
        ) == {}
        assert inv.subscriptions.get(view_id) is None
        target.write_text("WATCH_V3_UNSUBBED", encoding="utf-8")
        with pytest.raises(asyncio.TimeoutError):
            await asyncio.wait_for(queue.get(), timeout=0.25)

        # Re-subscribe works and receives next change.
        assert await runtime.request(
            receipt.invocation_id,
            "conv-watch",
            view_id,
            "resources/subscribe",
            {"uri": resource_uri},
        ) == {}
        assert len(inv.subscriptions.get(view_id, {})) == 1
        target.write_text("WATCH_V4_RESUBBED", encoding="utf-8")
        event2 = await asyncio.wait_for(queue.get(), timeout=3.0)
        assert event2 == {
            "method": "notifications/resources/updated",
            "params": {"uri": resource_uri},
        }

        # Closing the view stops the watcher and sends EOF (None) to the stream.
        await runtime.close_view(receipt.invocation_id, "conv-watch", view_id)
        assert inv.subscriptions == {}
        eof = await asyncio.wait_for(queue.get(), timeout=1.0)
        assert eof is None
    finally:
        cleanup_stream()
        await runtime.aclose()


def test_viewer_open_surfaces_tool_is_error_as_http_502_without_registering_invocation(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    client_stub = _StrictPeerClient(reject_call=True)
    manager = _StrictManager(client_stub)
    runtime = MCPAppRuntime()
    monkeypatch.setattr(_state, "bootstrap", SimpleNamespace(mcp_manager=manager, mcp_apps=runtime))

    app = FastAPI()
    app.include_router(mcp_apps_router)
    http = TestClient(app)

    res = http.post(
        "/api/mcp/apps/viewer/open",
        json={
            "conversation_id": "conv-fail",
            "server": "strict",
            "tool": "open_owned",
            "resource_uri": "ui://strict/viewer.html",
            "arguments": {"path": "/tmp/raw.strictview"},
        },
    )
    assert res.status_code == 502
    assert "Expected file:{name,resourceUri}" in res.json()["detail"]["message"]
    assert runtime.invocations == {}
