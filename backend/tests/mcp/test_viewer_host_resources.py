from __future__ import annotations

import asyncio
import base64
from dataclasses import dataclass, field
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from backend.api import _state
from backend.api.routes_mcp_apps import router as mcp_apps_router
from backend.mcp.app_runtime import MCPAppRuntime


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
    manager.workspace_root = tmp_path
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
    manager.workspace_root = tmp_path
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
    tmp_path: Path,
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
            "arguments": {"path": str(tmp_path / "raw.strictview")},
        },
    )
    assert res.status_code == 502
    assert "Expected file:{name,resourceUri}" in res.json()["detail"]["message"]
    assert runtime.invocations == {}
