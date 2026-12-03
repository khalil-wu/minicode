from __future__ import annotations

import json
import sys
from pathlib import Path
from textwrap import dedent

import httpx
import pytest
from fastapi import FastAPI

from backend.lsp.client import LSPClient
from backend.lsp.editor import EditorLanguageServers
from backend.workspace.api import create_workspace_router


_FAKE_LSP_SCRIPT = dedent(
    """
    import json
    import sys

    req_seq = 100
    init_capabilities = {}

    def send(payload):
        body = json.dumps(payload).encode("utf-8")
        sys.stdout.buffer.write(f"Content-Length: {len(body)}\\r\\n\\r\\n".encode("ascii") + body)
        sys.stdout.buffer.flush()

    def read_msg():
        headers = {}
        while True:
            line = sys.stdin.buffer.readline()
            if not line:
                return None
            if line in (b"\\r\\n", b"\\n"):
                break
            k, _, v = line.decode("ascii").partition(":")
            headers[k.strip().lower()] = v.strip()
        length = int(headers.get("content-length", "0"))
        if length <= 0:
            return None
        return json.loads(sys.stdin.buffer.read(length).decode("utf-8"))

    while True:
        msg = read_msg()
        if msg is None:
            break
        method = msg.get("method")
        msg_id = msg.get("id")
        if method == "initialize":
            init_capabilities = (msg.get("params") or {}).get("capabilities") or {}
            send({
                "jsonrpc": "2.0",
                "id": msg_id,
                "result": {
                    "capabilities": {
                        "codeActionProvider": {"resolveProvider": True},
                        "executeCommandProvider": {
                            "commands": [
                                "server.applyMixed",
                                "server.applyOutOfWorkspace",
                                "server.applyStaleVersion",
                            ]
                        },
                    }
                },
            })
        elif method == "codeAction/resolve":
            action = dict(msg.get("params") or {})
            target_uri = (action.get("data") or {}).get("uri")
            created_uri = (action.get("data") or {}).get("createdUri")
            action["edit"] = {
                "documentChanges": [
                    {"kind": "create", "uri": created_uri},
                    {
                        "textDocument": {"uri": target_uri, "version": 1},
                        "edits": [{
                            "range": {"start": {"line": 0, "character": 0}, "end": {"line": 0, "character": 5}},
                            "newText": "fixed",
                        }],
                    },
                ]
            }
            send({"jsonrpc": "2.0", "id": msg_id, "result": action})
        elif method == "workspace/executeCommand":
            params = msg.get("params") or {}
            cmd = params.get("command")
            args = params.get("arguments") or []
            if cmd == "server.applyMixed":
                req_seq += 1
                apply_id = req_seq
                send({
                    "jsonrpc": "2.0",
                    "id": apply_id,
                    "method": "workspace/applyEdit",
                    "params": {
                        "label": "Server refactor",
                        "edit": {
                            "documentChanges": [
                                {"kind": "rename", "oldUri": args[0], "newUri": args[1]},
                                {
                                    "textDocument": {"uri": args[2], "version": 1},
                                    "edits": [{
                                        "range": {"start": {"line": 0, "character": 0}, "end": {"line": 0, "character": 5}},
                                        "newText": "after",
                                    }],
                                },
                            ]
                        },
                    },
                })
                reply = read_msg()
                send({
                    "jsonrpc": "2.0",
                    "id": msg_id,
                    "result": {"applyResponse": reply.get("result"), "clientCaps": init_capabilities},
                })
            elif cmd == "server.applyOutOfWorkspace":
                req_seq += 1
                send({
                    "jsonrpc": "2.0",
                    "id": req_seq,
                    "method": "workspace/applyEdit",
                    "params": {
                        "label": "Escape attempt",
                        "edit": {
                            "documentChanges": [
                                {"kind": "delete", "uri": args[0]},
                            ]
                        },
                    },
                })
                reply = read_msg()
                send({"jsonrpc": "2.0", "id": msg_id, "result": {"applyResponse": reply.get("result")}})
            elif cmd == "server.applyStaleVersion":
                req_seq += 1
                send({
                    "jsonrpc": "2.0",
                    "id": req_seq,
                    "method": "workspace/applyEdit",
                    "params": {
                        "label": "Stale edit",
                        "edit": {
                            "documentChanges": [
                                {
                                    "textDocument": {"uri": args[0], "version": 999},
                                    "edits": [{
                                        "range": {"start": {"line": 0, "character": 0}, "end": {"line": 0, "character": 5}},
                                        "newText": "stale",
                                    }],
                                }
                            ]
                        },
                    },
                })
                reply = read_msg()
                send({"jsonrpc": "2.0", "id": msg_id, "result": {"applyResponse": reply.get("result")}})
        elif method == "shutdown":
            send({"jsonrpc": "2.0", "id": msg_id, "result": None})
        elif method == "exit":
            break
    """
).strip()


def _make_fake_server(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> tuple[Path, EditorLanguageServers]:
    workspace = tmp_path / "ws"
    workspace.mkdir()
    bundle = tmp_path / "bundle"
    entry = bundle / "node_modules" / "pyright" / "langserver.index.js"
    entry.parent.mkdir(parents=True)
    entry.write_text(_FAKE_LSP_SCRIPT, encoding="utf-8")
    monkeypatch.setenv("MINICODE_EDITOR_LANGUAGE_SERVICES_DIR", str(bundle))
    monkeypatch.setenv("MINICODE_EDITOR_NODE", sys.executable)
    return workspace, EditorLanguageServers()


@pytest.mark.asyncio
async def test_code_action_resolve_and_execute_command_apply_edit_lifecycle(tmp_path, monkeypatch):
    workspace, servers = _make_fake_server(tmp_path, monkeypatch)
    primary = workspace / "action.py"
    other = workspace / "other.py"
    primary.write_text("value = 1\n", encoding="utf-8")
    other.write_text("value = 2\n", encoding="utf-8")
    created = workspace / "generated.py"
    renamed = workspace / "renamed.py"
    outside = tmp_path / "outside.py"
    outside.write_text("secret = 1\n", encoding="utf-8")

    docs = [
        {
            "path": str(primary),
            "document_id": "doc-primary",
            "model_version": 3,
            "content": "value = 1\n",
            "language": "python",
        },
        {
            "path": str(other),
            "document_id": "doc-other",
            "model_version": 4,
            "content": "value = 2\n",
            "language": "python",
        },
    ]

    try:
        # 1. codeActionResolve returns resolved mixed WorkspaceEdit + document_versions.
        resolved = await servers.request(
            workspace,
            "python",
            "codeActionResolve",
            docs,
            {
                "title": "Lazy mixed fix",
                "kind": "quickfix",
                "data": {"uri": primary.as_uri(), "createdUri": created.as_uri()},
            },
            window_instance_id="win-1",
            client_id="client-1",
            snapshot_revision=1,
        )
        assert resolved["result"]["edit"]["documentChanges"][0] == {"kind": "create", "uri": created.as_uri()}
        assert any(v["uri"] == primary.as_uri() and v["model_version"] == 3 for v in resolved["document_versions"])

        # 2. executeCommand receives server-initiated workspace/applyEdit, validates it,
        # replies {applied: True} to the server, and returns applied_edits without mutating disk prematurely.
        executed = await servers.request(
            workspace,
            "python",
            "executeCommand",
            docs,
            {
                "command": "server.applyMixed",
                "arguments": [other.as_uri(), renamed.as_uri(), primary.as_uri()],
            },
            window_instance_id="win-1",
            client_id="client-1",
            snapshot_revision=2,
        )
        assert executed["result"]["applyResponse"] == {"applied": True}
        caps = executed["result"]["clientCaps"]
        assert caps["workspace"]["applyEdit"] is True
        assert caps["workspace"]["workspaceEdit"]["resourceOperations"] == ["create", "rename", "delete"]
        assert caps["workspace"]["workspaceEdit"]["failureHandling"] == "undo"
        assert caps["textDocument"]["codeAction"]["resolveSupport"]["properties"] == ["edit", "command"]
        assert len(executed["applied_edits"]) == 1
        assert executed["applied_edits"][0]["label"] == "Server refactor"
        # Disk was NOT prematurely mutated by backend — renderer owns transactional execution & undo.
        assert other.exists() and not renamed.exists()

        # 3. Server-initiated workspace/applyEdit targeting outside workspace is rejected cleanly.
        escaped = await servers.request(
            workspace,
            "python",
            "executeCommand",
            docs,
            {"command": "server.applyOutOfWorkspace", "arguments": [outside.as_uri()]},
            window_instance_id="win-1",
            client_id="client-1",
            snapshot_revision=3,
        )
        assert escaped["result"]["applyResponse"]["applied"] is False
        assert "outside the workspace" in escaped["result"]["applyResponse"]["failureReason"]
        assert escaped["applied_edits"] == []
        assert outside.exists()

        # 4. Server-initiated workspace/applyEdit with stale document version is rejected cleanly.
        stale = await servers.request(
            workspace,
            "python",
            "executeCommand",
            docs,
            {"command": "server.applyStaleVersion", "arguments": [primary.as_uri()]},
            window_instance_id="win-1",
            client_id="client-1",
            snapshot_revision=4,
        )
        assert stale["result"]["applyResponse"]["applied"] is False
        assert "Stale textDocument version" in stale["result"]["applyResponse"]["failureReason"]
        assert stale["applied_edits"] == []

        # 5. Unadvertised command is rejected before reaching LSP server.
        with pytest.raises(RuntimeError, match="does not advertise command"):
            await servers.request(
                workspace,
                "python",
                "executeCommand",
                docs,
                {"command": "server.unlistedCommand", "arguments": []},
                window_instance_id="win-1",
                client_id="client-1",
                snapshot_revision=5,
            )
    finally:
        await servers.release_window("win-1")


@pytest.mark.asyncio
async def test_workspace_language_http_validates_code_action_resolve_and_execute_command(tmp_path, monkeypatch):
    (tmp_path / "a.py").write_text("x = 1\n", encoding="utf-8")
    trust_file = tmp_path / "trusted_workspaces.json"
    trust_file.write_text(json.dumps([str(tmp_path)]), encoding="utf-8")
    monkeypatch.setattr("backend.workspace.trust.TRUSTED_WORKSPACES_FILE", trust_file)
    app = FastAPI()
    app.include_router(create_workspace_router())
    headers = {"x-minicode-window-binding-token": "proof-token"}
    base_payload = {
        "window_owner_id": "owner-1",
        "window_instance_id": "win-http-1",
        "client_id": "client-http-1",
        "snapshot_revision": 1,
        "documents": [
            {
                "document_id": "doc-1",
                "model_version": 1,
                "path": "a.py",
                "content": "x = 1\n",
                "language": "python",
            }
        ],
    }
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        r1 = await client.post(
            "/api/workspace/language",
            params={"workspace_root": str(tmp_path)},
            headers=headers,
            json={**base_payload, "method": "codeActionResolve"},
        )
        assert r1.status_code == 422

        r2 = await client.post(
            "/api/workspace/language",
            params={"workspace_root": str(tmp_path)},
            headers=headers,
            json={**base_payload, "method": "executeCommand", "command": "   "},
        )
        assert r2.status_code == 422
