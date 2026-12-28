from __future__ import annotations

import asyncio
import json
import sys
from pathlib import Path

import httpx
import pytest
from fastapi import FastAPI

from backend.lsp.client import LSPClient
from backend.lsp.editor import EditorLanguageProcess, EditorLanguageServers, EditorLanguageStateError, editor_language_servers
from backend.workspace.api import create_workspace_router


class _LanguageClient:
    instances = []
    startup_gate = None
    request_gate = None
    request_entered = None

    def __init__(self, command, args, root, **kwargs):
        self.running = False
        self.root = root
        self.files = {}
        self.closed = []
        self.stop_count = 0
        self.capabilities = {}
        self._opened_files = {}
        self.instances.append(self)

    def is_running(self):
        return self.running

    async def start(self):
        if self.startup_gate is not None:
            await self.startup_gate.wait()
        self.running = True

    async def stop(self):
        self.stop_count += 1
        self.running = False
        self.files.clear()

    async def _send_notification(self, method, params):
        pass

    @staticmethod
    def _path_to_uri(path):
        return Path(path).as_uri()

    async def _sync_file(self, path, content, language):
        self.files[path] = content
        self._opened_files[path] = (1, content)

    async def close_file(self, path):
        self.closed.append(path)
        self.files.pop(path)
        self._opened_files.pop(path)

    async def _send_request(self, method, params):
        if self.request_gate is not None:
            self.request_entered.set()
            await self.request_gate.wait()
        return {"files": dict(self.files)}


@pytest.fixture
def language_servers(tmp_path, monkeypatch):
    bundle = tmp_path / "bundle"
    entry = bundle / "node_modules" / "pyright" / "langserver.index.js"
    entry.parent.mkdir(parents=True)
    entry.write_text("// not launched by routing tests", encoding="utf-8")
    monkeypatch.setenv("MINICODE_EDITOR_LANGUAGE_SERVICES_DIR", str(bundle))
    monkeypatch.setenv("MINICODE_EDITOR_NODE", sys.executable)
    _LanguageClient.instances = []
    _LanguageClient.startup_gate = None
    _LanguageClient.request_gate = None
    _LanguageClient.request_entered = None
    monkeypatch.setattr("backend.lsp.editor.LSPClient", _LanguageClient)
    return EditorLanguageServers()


def document(path, identifier, content="value = 1", version=1):
    return {"path": str(path), "document_id": identifier, "model_version": version, "content": content, "language": "python"}


async def query(servers, root, documents, revision, *, instance="window-one", client="renderer-one"):
    return await servers.request(root, "python", "hover", documents, {"textDocument": {"uri": Path(documents[0]["path"]).as_uri()}},
        window_instance_id=instance, client_id=client, snapshot_revision=revision)


@pytest.mark.asyncio
async def test_document_close_preserves_hidden_models_and_rejects_late_snapshots(tmp_path, language_servers):
    servers = language_servers
    a, b, hidden = document(tmp_path / "a.py", "a-old", 'value = "discard"'), document(tmp_path / "b.py", "b"), document(tmp_path / "hidden.py", "hidden", "kept = 2")
    await query(servers, tmp_path, [b, a, hidden], 1)
    native = _LanguageClient.instances[0]
    await query(servers, tmp_path, [b], 2)
    assert native.files[a["path"]] == a["content"] and native.files[hidden["path"]] == hidden["content"]
    await servers.close_documents(window_instance_id="window-one", client_id="renderer-one", document_ids=["a-old"])
    assert a["path"] in native.closed and a["path"] not in native.files
    assert hidden["path"] in native.files and native.running
    with pytest.raises(EditorLanguageStateError, match="closed"):
        await query(servers, tmp_path, [b, a], 3)
    reopened = document(tmp_path / "a.py", "a-new", "value = 3")
    await query(servers, tmp_path, [b, reopened], 4)
    await servers.close_documents(window_instance_id="window-one", client_id="renderer-one", document_ids=["a-old"])
    assert native.files[a["path"]] == reopened["content"]
    await servers.close_documents(window_instance_id="window-one", client_id="renderer-one", document_ids=["b", "hidden", "a-new"])
    assert native.stop_count == 1 and not servers.clients


@pytest.mark.asyncio
async def test_two_renderers_keep_separate_unsaved_text_and_window_instances(tmp_path, language_servers):
    servers = language_servers
    path = tmp_path / "shared.py"
    await query(servers, tmp_path, [document(path, "model-a", "first = 1")], 1, instance="old-secondary", client="renderer-a")
    await query(servers, tmp_path, [document(path, "model-b", "second = 2")], 1, instance="new-secondary", client="renderer-b")
    old, new = _LanguageClient.instances
    assert old.files[str(path)] == "first = 1" and new.files[str(path)] == "second = 2"
    await servers.release_window("old-secondary")
    assert not old.running and new.running and new.files[str(path)] == "second = 2"
    with pytest.raises(EditorLanguageStateError, match="window"):
        await query(servers, tmp_path, [document(path, "late", "late = 3")], 3, instance="old-secondary", client="never-registered")
    await servers.release_client(window_instance_id="new-secondary", client_id="renderer-b")
    assert not new.running
    with pytest.raises(EditorLanguageStateError, match="released"):
        await query(servers, tmp_path, [document(path, "model-b")], 2, instance="new-secondary", client="renderer-b")


@pytest.mark.asyncio
async def test_disposal_fence_during_startup_prevents_did_open(tmp_path, language_servers):
    servers = language_servers
    gate = _LanguageClient.startup_gate = asyncio.Event()
    task = asyncio.create_task(query(servers, tmp_path, [document(tmp_path / "a.py", "disposed")], 1))
    await asyncio.sleep(0)
    assert _LanguageClient.instances
    closed = asyncio.create_task(servers.close_documents(window_instance_id="window-one", client_id="renderer-one", document_ids=["disposed"]))
    await asyncio.sleep(0)
    gate.set()
    with pytest.raises(EditorLanguageStateError, match="closed"):
        await task
    await closed
    assert not _LanguageClient.instances[0].files
    assert _LanguageClient.instances[0].stop_count == 1 and not servers.clients


@pytest.mark.asyncio
async def test_superseded_snapshot_cannot_roll_back_the_open_document(tmp_path, language_servers):
    servers = language_servers
    path = tmp_path / "a.py"
    await query(servers, tmp_path, [document(path, "model", "new = 2", version=2)], 2)
    with pytest.raises(EditorLanguageStateError, match="superseded"):
        await query(servers, tmp_path, [document(path, "model", "old = 1")], 1)
    assert _LanguageClient.instances[0].files[str(path)] == "new = 2"
    await servers.shutdown()


@pytest.mark.asyncio
async def test_disposal_cancels_ongoing_dependent_query_before_did_close(tmp_path, language_servers):
    servers = language_servers
    a, b = document(tmp_path / "a.py", "a"), document(tmp_path / "b.py", "b")
    await query(servers, tmp_path, [b, a], 1)
    _LanguageClient.request_gate = asyncio.Event()
    entered = _LanguageClient.request_entered = asyncio.Event()
    pending = asyncio.create_task(query(servers, tmp_path, [b, a], 2))
    await asyncio.wait_for(entered.wait(), timeout=1)
    await servers.close_documents(window_instance_id="window-one", client_id="renderer-one", document_ids=["a"])
    with pytest.raises(EditorLanguageStateError, match="closed"):
        await pending
    native = _LanguageClient.instances[0]
    assert a["path"] not in native.files and b["path"] in native.files and native.running
    _LanguageClient.request_gate = None
    await servers.shutdown()


@pytest.mark.asyncio
async def test_failed_process_release_retains_owned_process_and_reports_error(tmp_path, language_servers, monkeypatch):
    servers = language_servers
    await query(servers, tmp_path, [document(tmp_path / "a.py", "a")], 1)
    native = _LanguageClient.instances[0]
    actual_stop = native.stop

    async def unconfirmed():
        raise RuntimeError("termination unconfirmed")

    monkeypatch.setattr(native, "stop", unconfirmed)
    with pytest.raises(RuntimeError, match="unconfirmed"):
        await servers.release_client(window_instance_id="window-one", client_id="renderer-one")
    assert native in servers.clients.values() and servers.locks
    with pytest.raises(EditorLanguageStateError, match="released"):
        await query(servers, tmp_path, [document(tmp_path / "a.py", "a")], 2)
    monkeypatch.setattr(native, "stop", actual_stop)
    await servers.release_client(window_instance_id="window-one", client_id="renderer-one")
    assert not servers.clients and not servers.locks


@pytest.mark.asyncio
async def test_real_pyright_discard_restores_disk_semantics_via_rest_and_keeps_reader_open(tmp_path, monkeypatch):
    a = tmp_path / "a.py"
    b = tmp_path / "b.py"
    a.write_text("value = 1\n", encoding="utf-8")
    b.write_text("from a import value\nvalue\n", encoding="utf-8")
    trust_file = tmp_path / "trusted_workspaces.json"
    trust_file.write_text(json.dumps([str(tmp_path)]), encoding="utf-8")
    monkeypatch.setattr("backend.workspace.trust.TRUSTED_WORKSPACES_FILE", trust_file)
    app = FastAPI()
    app.include_router(create_workspace_router())
    bodies = {
        "window_owner_id": "primary", "window_instance_id": "real-pyright-window", "client_id": "real-pyright-renderer",
        "method": "hover", "line": 1, "character": 2,
    }
    doc_b = document(b, "b-model", b.read_text(encoding="utf-8"))
    doc_a = document(a, "a-model", 'value = "UNSAVED_AUDIT_TEXT"\n')
    url = "/api/workspace/language?workspace_root=" + str(tmp_path)
    headers = {"x-minicode-window-binding-token": "real-pyright-proof"}
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://editor.test") as client:
        try:
            opened = await client.post(url, json={**bodies, "snapshot_revision": 1, "documents": [doc_b, doc_a]}, headers=headers)
            assert opened.status_code == 200, opened.text
            assert "UNSAVED_AUDIT_TEXT" in opened.text
            hidden = await client.post(url, json={**bodies, "snapshot_revision": 2, "documents": [doc_b]}, headers=headers)
            assert hidden.status_code == 200 and "UNSAVED_AUDIT_TEXT" in hidden.text
            native = next(iter(editor_language_servers.clients.values()))
            process = native._process
            closed = await client.post("/api/workspace/language/lifecycle", json={**{key: bodies[key] for key in ("window_owner_id", "window_instance_id", "client_id")}, "action": "close", "document_ids": ["a-model"]}, headers=headers)
            assert closed.status_code == 200, closed.text
            after = await client.post(url, json={**bodies, "snapshot_revision": 3, "documents": [doc_b]}, headers=headers)
            assert after.status_code == 200, after.text
            assert "Literal[1]" in after.text and "UNSAVED_AUDIT_TEXT" not in after.text
            late = await client.post(url, json={**bodies, "snapshot_revision": 1, "documents": [doc_b, doc_a]}, headers=headers)
            assert late.status_code == 409 and late.json()["detail"]["code"] == "editor.document_stale"
            assert str(a) not in native._opened_files and process.returncode is None
            released = await client.post("/api/workspace/language/lifecycle", json={**{key: bodies[key] for key in ("window_owner_id", "window_instance_id", "client_id")}, "action": "release"}, headers=headers)
            assert released.status_code == 200, released.text
            assert process.returncode == 0
            assert not editor_language_servers.clients
            assert a.read_text(encoding="utf-8") == "value = 1\n" and b.read_text(encoding="utf-8") == doc_b["content"]
        finally:
            await editor_language_servers.shutdown()


@pytest.mark.asyncio
@pytest.mark.parametrize("ignores_exit", [False, True])
async def test_language_shutdown_waits_for_protocol_exit_and_reaps_an_unresponsive_peer(tmp_path, monkeypatch, ignores_exit):
    trace = tmp_path / "shutdown.jsonl"
    server = tmp_path / "language_server.py"
    server.write_text('''import json, sys, time
from pathlib import Path
trace = Path(sys.argv[1])
while True:
    headers = {}
    while True:
        line = sys.stdin.buffer.readline()
        if line in (b"\\r\\n", b"\\n", b""):
            break
        name, value = line.decode().split(":", 1)
        headers[name.lower()] = value.strip()
    if not line:
        break
    message = json.loads(sys.stdin.buffer.read(int(headers["content-length"])))
    method = message.get("method")
    if method in ("shutdown", "exit"):
        with trace.open("a", encoding="utf-8") as output:
            output.write(json.dumps({"method": method}) + "\\n")
    if "id" in message:
        result = {"capabilities": {"hoverProvider": True}} if method == "initialize" else None
        body = json.dumps({"jsonrpc": "2.0", "id": message["id"], "result": result}).encode()
        sys.stdout.buffer.write(f"Content-Length: {len(body)}\\r\\n\\r\\n".encode() + body)
        sys.stdout.buffer.flush()
    if method == "exit":
        time.sleep(30 if sys.argv[2] == "ignore" else 0.05)
        break
''', encoding="utf-8")
    monkeypatch.setattr("backend.lsp.client._SHUTDOWN_EXIT_TIMEOUT_SECONDS", 0.2)
    runner = EditorLanguageProcess()
    client = LSPClient(sys.executable, [str(server), str(trace), "ignore" if ignores_exit else "exit"],
        str(tmp_path), sandbox_runner=runner)
    try:
        await client.start()
        process = runner.process
        await asyncio.wait_for(client.stop(), 5)
        assert [json.loads(line)["method"] for line in trace.read_text(encoding="utf-8").splitlines()] == ["shutdown", "exit"]
        assert process.returncode is not None
        assert (process.returncode != 0) if ignores_exit else (process.returncode == 0)
        assert client._process is None and client._reader_task is None and client._stderr_task is None
        assert client._pending == {}
    finally:
        await client.stop()


@pytest.mark.asyncio
async def test_native_editor_binding_rejects_cross_window_query_and_release_and_accepts_closed_main_cleanup(tmp_path, monkeypatch, language_servers):
    servers = language_servers
    monkeypatch.setattr("backend.lsp.editor.editor_language_servers", servers)
    monkeypatch.setenv("MINICODE_EMBEDDED_BROWSER_ENDPOINT", "http://native-bridge.test")
    monkeypatch.setenv("MINICODE_EMBEDDED_BROWSER_TOKEN", "main-lifecycle-proof")
    trust_file = tmp_path / "trusted_workspaces.json"
    trust_file.write_text(json.dumps([str(tmp_path)]), encoding="utf-8")
    monkeypatch.setattr("backend.workspace.trust.TRUSTED_WORKSPACES_FILE", trust_file)
    app = FastAPI()
    app.include_router(create_workspace_router())
    live = {"native-a", "native-b"}
    from backend.workspace import editor_language as language_api
    authenticate = language_api.authenticate_editor_window

    async def observe_private_boundary(request, *, binding_token, desktop_lifecycle_token=""):
        assert "window_binding_token" not in request.model_dump()
        for credential in (binding_token, desktop_lifecycle_token):
            if credential:
                assert credential not in request.model_dump_json() and credential not in repr(request)
        await authenticate(request, binding_token=binding_token, desktop_lifecycle_token=desktop_lifecycle_token)

    monkeypatch.setattr(language_api, "authenticate_editor_window", observe_private_boundary)

    def bridge(request):
        assert request.url.path == "/v1/window-binding"
        assert request.headers["authorization"] == "Bearer main-lifecycle-proof"
        identity = json.loads(request.content)
        allowed = identity["window_instance_id"] in live and (
            identity["window_instance_id"], identity["window_owner_id"], identity["window_binding_token"]
        ) in {("native-a", "primary", "a-capability"), ("native-b", "secondary-1", "b-capability")}
        return httpx.Response(200 if allowed else 403, json={"ok": allowed})

    original_client = httpx.AsyncClient
    rest = original_client(transport=httpx.ASGITransport(app=app), base_url="http://editor.test")
    monkeypatch.setattr("backend.workspace.editor_language.httpx.AsyncClient",
        lambda **kwargs: original_client(transport=httpx.MockTransport(bridge), **kwargs))
    a = {"window_owner_id": "primary", "window_instance_id": "native-a", "window_binding_token": "a-capability", "client_id": "renderer-a"}
    b = {"window_owner_id": "secondary-1", "window_instance_id": "native-b", "window_binding_token": "b-capability", "client_id": "renderer-b"}
    def body(identity):
        return {key: value for key, value in identity.items() if key != "window_binding_token"}
    def headers(identity):
        return {"x-minicode-window-binding-token": identity["window_binding_token"]}
    path = tmp_path / "shared.py"
    url = "/api/workspace/language?workspace_root=" + str(tmp_path)
    async with rest:
        for identity, content in [(a, "primary unsaved"), (b, "secondary unsaved")]:
            response = await rest.post(url, json={**body(identity), "method": "hover", "snapshot_revision": 1,
                "documents": [document(path, "shared-model", content)]}, headers=headers(identity))
            assert response.status_code == 200, response.text
        first, second = _LanguageClient.instances
        spoofed = {**a, "window_binding_token": b["window_binding_token"]}
        rejected = await rest.post(url, json={**body(spoofed), "method": "hover", "snapshot_revision": 2,
            "documents": [document(path, "shared-model", "forged replacement")]}, headers=headers(spoofed))
        assert rejected.status_code == 403
        for action in ("close", "release", "release_window"):
            rejected = await rest.post("/api/workspace/language/lifecycle", json={**body(spoofed),
                "action": action, "document_ids": ["shared-model"]}, headers=headers(spoofed))
            assert rejected.status_code == 403
        assert first.files[str(path)] == "primary unsaved" and first.running
        assert second.files[str(path)] == "secondary unsaved" and second.running
        malformed = await rest.post("/api/workspace/language/lifecycle", json={**body(a), "action": "invalid-action"}, headers=headers(a))
        assert malformed.status_code == 422 and "a-capability" not in malformed.text
        live.remove("native-a")
        cleaned = await rest.post("/api/workspace/language/lifecycle", json={"action": "release_window",
            "window_owner_id": a["window_owner_id"], "window_instance_id": a["window_instance_id"]},
            headers={"x-minicode-desktop-lifecycle-token": "main-lifecycle-proof"})
        assert cleaned.status_code == 200, cleaned.text
        assert not first.running and second.running and "native-a" in servers.closed_windows
        late = await rest.post(url, json={**body(a), "method": "hover", "snapshot_revision": 3,
            "documents": [document(path, "shared-model", "late replacement")]}, headers=headers(a))
        assert late.status_code == 403 and not first.running
    await servers.shutdown()


@pytest.mark.asyncio
async def test_browser_editor_binding_proves_live_owner_and_closed_window_cannot_revive(tmp_path, monkeypatch, language_servers):
    servers = language_servers
    monkeypatch.setattr("backend.lsp.editor.editor_language_servers", servers)
    monkeypatch.delenv("MINICODE_EMBEDDED_BROWSER_ENDPOINT", raising=False)
    monkeypatch.setenv("MINICODE_EMBEDDED_BROWSER_TOKEN", "private-main-release")
    trust_file = tmp_path / "trusted_workspaces.json"
    trust_file.write_text(json.dumps([str(tmp_path)]), encoding="utf-8")
    monkeypatch.setattr("backend.workspace.trust.TRUSTED_WORKSPACES_FILE", trust_file)
    app = FastAPI()
    app.include_router(create_workspace_router())
    identity = {"window_owner_id": "browser-owner", "window_instance_id": "browser-instance", "client_id": "browser-client"}
    headers = {"x-minicode-window-binding-token": "browser-private-proof"}
    request = {**identity, "method": "hover", "snapshot_revision": 1, "documents": [document(tmp_path / "app.py", "app")]}
    url = "/api/workspace/language?workspace_root=" + str(tmp_path)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://editor.test") as client:
        assert (await client.post(url, json=request, headers=headers)).status_code == 200
        denied = await client.post("/api/workspace/language/lifecycle", json={**identity,
            "action": "release"}, headers={"x-minicode-window-binding-token": "another-browser-proof"})
        assert denied.status_code == 403 and _LanguageClient.instances[0].running
        denied = await client.post("/api/workspace/language/lifecycle", json={"action": "release_window",
            "window_owner_id": identity["window_owner_id"], "window_instance_id": identity["window_instance_id"]},
            headers={"x-minicode-desktop-lifecycle-token": "renderer-token"})
        assert denied.status_code == 403
        accepted = await client.post("/api/workspace/language/lifecycle", json={**identity, "action": "release_window"}, headers=headers)
        assert accepted.status_code == 200 and not _LanguageClient.instances[0].running
        late = await client.post(url, json={**request, "snapshot_revision": 2}, headers=headers)
        assert late.status_code == 409 and late.json()["detail"]["code"] == "editor.document_stale"
    await servers.shutdown()


@pytest.mark.asyncio
async def test_code_navigation_settings_persist_isolate_and_control_live_lsp(tmp_path, monkeypatch, language_servers):
    import backend.services.code_navigation_settings as code_nav
    from backend.api.routes_code_navigation import router as code_nav_router
    from backend.workspace.recent_projects import RecentProjectStore

    servers = language_servers
    monkeypatch.setattr("backend.lsp.editor.editor_language_servers", servers)
    monkeypatch.setattr(code_nav, "editor_language_servers", servers)
    prefs_file = tmp_path / "code-navigation-preferences.json"
    projects_file = tmp_path / "recent_projects.json"
    monkeypatch.setattr(code_nav, "CODE_NAVIGATION_PREFERENCES_FILE", prefs_file)
    monkeypatch.setattr(code_nav, "RECENT_PROJECTS_STORE_PATH", projects_file)

    proj_a = tmp_path / "proj"
    proj_b = tmp_path / "proj2"
    proj_a.mkdir()
    proj_b.mkdir()
    RecentProjectStore(projects_file).create("ProjA", [str(proj_a)])

    trust_file = tmp_path / "trusted_workspaces.json"
    trust_file.write_text(json.dumps([str(proj_a), str(proj_b)]), encoding="utf-8")
    monkeypatch.setattr("backend.workspace.trust.TRUSTED_WORKSPACES_FILE", trust_file)

    app = FastAPI()
    app.include_router(code_nav_router)
    app.include_router(create_workspace_router())

    identity = {"window_owner_id": "nav-owner", "window_instance_id": "nav-win", "client_id": "nav-client"}
    headers = {"x-minicode-window-binding-token": "nav-token"}
    doc_a_py = [document(proj_a / "a.py", "doc-a-py")]
    doc_b_py = [document(proj_b / "b.py", "doc-b-py")]
    doc_b_c = [{"path": str(proj_b / "main.c"), "document_id": "doc-b-c", "model_version": 1, "content": "int main() { return 0; }", "language": "c"}]
    doc_b_cpp = [{"path": str(proj_b / "main.cpp"), "document_id": "doc-b-cpp", "model_version": 1, "content": "int main() { return 0; }", "language": "cpp"}]

    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://code-nav.test") as client:
        snap = await client.get("/api/settings/code-navigation", params={"workspace_root": str(proj_a)})
        assert snap.status_code == 200
        data = snap.json()
        assert data["enabled"] is True
        assert any(p["label"] == "ProjA" and p["enabled"] is True for p in data["projects"])
        assert {"python", "typescript", "javascript", "rust", "go", "java", "kotlin", "swift", "latex", "yaml", "c", "cpp"}.issubset(
            {lang["id"] for lang in data["languages"]}
        )
        pyright_row = next(s for s in data["servers"] if s["id"] == "pyright")
        assert pyright_row["installed"] is True and pyright_row["status"] == "installed" and pyright_row["can_remove"] is False

        # Start Python server on proj_a and proj_b; C/C++ skip C compiler spawn by testing Python + YAML
        r1 = await client.post(
            "/api/workspace/language",
            params={"workspace_root": str(proj_a)},
            json={**identity, "method": "definition", "snapshot_revision": 1, "documents": doc_a_py},
            headers=headers,
        )
        assert r1.status_code == 200 and r1.json()["result"]
        r2 = await client.post(
            "/api/workspace/language",
            params={"workspace_root": str(proj_b)},
            json={**identity, "method": "definition", "snapshot_revision": 2, "documents": doc_b_py},
            headers=headers,
        )
        assert r2.status_code == 200 and r2.json()["result"]
        assert len(_LanguageClient.instances) == 2 and all(inst.running for inst in _LanguageClient.instances)

        # Disable proj_a only: stops proj_a server immediately without hurting proj_b prefix-similar path!
        put_proj = await client.put(
            "/api/settings/code-navigation",
            json={"host_id": "local", "workspace_root": str(proj_a), "project": {"key": str(proj_a), "enabled": False}},
        )
        assert put_proj.status_code == 200
        assert not _LanguageClient.instances[0].running
        assert _LanguageClient.instances[1].running

        # proj_a request returns disabled compatible empty result without starting a client; rename returns {}; diagnostics returns []
        r1_disabled = await client.post(
            "/api/workspace/language",
            params={"workspace_root": str(proj_a)},
            json={**identity, "method": "definition", "snapshot_revision": 3, "documents": doc_a_py},
            headers=headers,
        )
        assert r1_disabled.status_code == 200 and r1_disabled.json()["disabled"] is True and r1_disabled.json()["result"] is None
        r1_diag_disabled = await client.post(
            "/api/workspace/language",
            params={"workspace_root": str(proj_a)},
            json={**identity, "method": "diagnostics", "snapshot_revision": 4, "documents": doc_a_py},
            headers=headers,
        )
        assert r1_diag_disabled.status_code == 200 and r1_diag_disabled.json()["disabled"] is True and r1_diag_disabled.json()["result"] == []
        r1_rename_disabled = await client.post(
            "/api/workspace/language",
            params={"workspace_root": str(proj_a)},
            json={**identity, "method": "rename", "snapshot_revision": 5, "documents": doc_a_py, "new_name": "next"},
            headers=headers,
        )
        assert r1_rename_disabled.status_code == 200 and r1_rename_disabled.json()["result"] == {}
        assert len(_LanguageClient.instances) == 2

        # Non-local host_id is isolated from local settings
        remote_put = await client.put(
            "/api/settings/code-navigation",
            json={"host_id": "ssh-remote", "workspace_root": "/remote/repo", "enabled": False},
        )
        assert remote_put.status_code == 200 and remote_put.json()["enabled"] is False and remote_put.json()["servers"] == []
        assert (await client.get("/api/settings/code-navigation", params={"host_id": "local"})).json()["enabled"] is True

        # Language toggle isolates python vs yaml (and c vs cpp) and stops active pyright on proj_b
        put_lang = await client.put(
            "/api/settings/code-navigation",
            json={"host_id": "local", "workspace_root": str(proj_b), "language": {"id": "python", "enabled": False}},
        )
        assert put_lang.status_code == 200 and not _LanguageClient.instances[1].running
        doc_b_yaml = [{"path": str(proj_b / "config.yaml"), "document_id": "doc-b-yaml", "model_version": 1, "content": "a: 1\n", "language": "yaml"}]
        yaml_bundle = tmp_path / "bundle" / "node_modules" / "yaml-language-server" / "bin" / "yaml-language-server"
        yaml_bundle.parent.mkdir(parents=True, exist_ok=True)
        yaml_bundle.write_text("// yaml", encoding="utf-8")
        r_yaml = await client.post(
            "/api/workspace/language",
            params={"workspace_root": str(proj_b)},
            json={**identity, "method": "hover", "snapshot_revision": 6, "documents": doc_b_yaml},
            headers=headers,
        )
        assert r_yaml.status_code == 200 and "disabled" not in r_yaml.json() and len(_LanguageClient.instances) == 3

        # Stop running YAML server via installed servers endpoint
        stop_yaml = await client.post(
            "/api/settings/code-navigation/servers/stop",
            json={"server_id": "yaml-language-server", "workspace_root": str(proj_b), "host_id": "local"},
        )
        assert stop_yaml.status_code == 200 and not _LanguageClient.instances[2].running

        # Global disable stops all and persists across fresh store reload; write error returns 500 and keeps previous file
        assert (await client.put("/api/settings/code-navigation", json={"enabled": False})).json()["enabled"] is False
        assert json.loads(prefs_file.read_text(encoding="utf-8"))["hosts"]["local"]["enabled"] is False

        def fail_write(_store):
            raise OSError("disk read-only")

        with monkeypatch.context() as scoped:
            scoped.setattr(code_nav, "_write_store", fail_write)
            failed = await client.put("/api/settings/code-navigation", json={"enabled": True})
            assert failed.status_code == 500
            assert failed.json()["detail"] == "disk read-only"
        # Re-read still disabled; then re-enable everything and verify proj_a can revive language server!
        assert code_nav.get_code_navigation_snapshot(workspace_root=str(proj_a))["enabled"] is False
        assert (await client.put("/api/settings/code-navigation", json={"enabled": True})).status_code == 200
        assert (await client.put("/api/settings/code-navigation", json={"project": {"key": str(proj_a), "enabled": True}})).status_code == 200
        assert (await client.put("/api/settings/code-navigation", json={"language": {"id": "python", "enabled": True}})).status_code == 200
        revived = await client.post(
            "/api/workspace/language",
            params={"workspace_root": str(proj_a)},
            json={**identity, "method": "definition", "snapshot_revision": 7, "documents": doc_a_py},
            headers=headers,
        )
        assert revived.status_code == 200 and revived.json()["result"] and len(_LanguageClient.instances) == 4 and _LanguageClient.instances[3].running

        # Verify c disabled does not block cpp decision in check_code_navigation_enabled
        await client.put("/api/settings/code-navigation", json={"language": {"id": "c", "enabled": False}})
        assert code_nav.check_code_navigation_enabled(proj_b, "c") == (False, "language_disabled")
        assert code_nav.check_code_navigation_enabled(proj_b, "cpp") == (True, None)
        _ = (doc_b_c, doc_b_cpp)
    await servers.shutdown()


@pytest.mark.asyncio
async def test_nested_workspace_reflects_inherited_parent_disable_and_allows_explicit_child_recovery(
    tmp_path, monkeypatch, language_servers,
):
    import backend.services.code_navigation_settings as code_nav
    from backend.api.routes_code_navigation import router as code_nav_router
    from backend.workspace.recent_projects import RecentProjectStore

    servers = language_servers
    monkeypatch.setattr("backend.lsp.editor.editor_language_servers", servers)
    monkeypatch.setattr(code_nav, "editor_language_servers", servers)
    prefs_file = tmp_path / "code-navigation-preferences.json"
    projects_file = tmp_path / "recent_projects.json"
    monkeypatch.setattr(code_nav, "CODE_NAVIGATION_PREFERENCES_FILE", prefs_file)
    monkeypatch.setattr(code_nav, "RECENT_PROJECTS_STORE_PATH", projects_file)

    parent = tmp_path / "workspace"
    child = parent / "nested"
    other_child = parent / "other"
    sibling = tmp_path / "workspace2"
    for folder in (parent, child, other_child, sibling):
        folder.mkdir(parents=True, exist_ok=True)
    store = RecentProjectStore(projects_file)
    store.create("WorkspaceParent", [str(parent)])
    store.create("WorkspaceNested", [str(child)])
    store.create("WorkspaceOther", [str(other_child)])
    store.create("WorkspaceSibling", [str(sibling)])

    trust_file = tmp_path / "trusted_workspaces.json"
    trust_file.write_text(
        json.dumps([str(parent), str(child), str(other_child), str(sibling)]),
        encoding="utf-8",
    )
    monkeypatch.setattr("backend.workspace.trust.TRUSTED_WORKSPACES_FILE", trust_file)

    app = FastAPI()
    app.include_router(code_nav_router)
    app.include_router(create_workspace_router())

    identity = {"window_owner_id": "nav-owner", "window_instance_id": "nav-win", "client_id": "nav-client"}
    headers = {"x-minicode-window-binding-token": "nav-token"}

    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://nested.test") as client:
        for idx, ws_path in enumerate((parent, child, sibling), start=1):
            res = await client.post(
                "/api/workspace/language",
                params={"workspace_root": str(ws_path)},
                json={**identity, "method": "definition", "snapshot_revision": idx, "documents": [document(ws_path / "a.py", f"doc-{idx}")]},
                headers=headers,
            )
            assert res.status_code == 200 and res.json()["result"]
        assert len(_LanguageClient.instances) == 3 and all(inst.running for inst in _LanguageClient.instances)

        # Disable parent project -> stops parent and child, leaves workspace2 running, marks child inherited-disabled.
        disabled_snap = (
            await client.put(
                "/api/settings/code-navigation",
                json={"host_id": "local", "workspace_root": str(child), "project": {"key": str(parent), "enabled": False}},
            )
        ).json()
        assert not _LanguageClient.instances[0].running
        assert not _LanguageClient.instances[1].running
        assert _LanguageClient.instances[2].running

        rows = {row["path"]: row for row in disabled_snap["projects"]}
        assert rows[str(parent.resolve())]["enabled"] is False
        assert rows[str(parent.resolve())]["disabled_by"] is None
        assert rows[str(child.resolve())]["enabled"] is False
        assert rows[str(child.resolve())]["disabled_by"] == str(parent.resolve())
        assert rows[str(child.resolve())]["disabled_by_label"] == "WorkspaceParent"
        assert rows[str(sibling.resolve())]["enabled"] is True
        assert rows[str(sibling.resolve())]["disabled_by"] is None

        blocked_child = await client.post(
            "/api/workspace/language",
            params={"workspace_root": str(child)},
            json={**identity, "method": "definition", "snapshot_revision": 4, "documents": [document(child / "a.py", "doc-2")]},
            headers=headers,
        )
        assert blocked_child.status_code == 200 and blocked_child.json()["disabled_reason"] == "project_disabled"

        # Explicitly enable child exception -> child becomes enabled & recovers symbols while parent and other_child remain disabled.
        recovered_snap = (
            await client.put(
                "/api/settings/code-navigation",
                json={"host_id": "local", "workspace_root": str(child), "project": {"key": str(child), "enabled": True}},
            )
        ).json()
        rows_after_child = {row["path"]: row for row in recovered_snap["projects"]}
        assert rows_after_child[str(child.resolve())]["enabled"] is True
        assert rows_after_child[str(child.resolve())]["disabled_by"] is None
        assert rows_after_child[str(parent.resolve())]["enabled"] is False
        assert rows_after_child[str(other_child.resolve())]["enabled"] is False
        assert rows_after_child[str(other_child.resolve())]["disabled_by"] == str(parent.resolve())

        recovered_res = await client.post(
            "/api/workspace/language",
            params={"workspace_root": str(child)},
            json={**identity, "method": "definition", "snapshot_revision": 5, "documents": [document(child / "a.py", "doc-2")]},
            headers=headers,
        )
        assert recovered_res.status_code == 200 and "disabled" not in recovered_res.json() and recovered_res.json()["result"]

        still_blocked_other = await client.post(
            "/api/workspace/language",
            params={"workspace_root": str(other_child)},
            json={**identity, "method": "definition", "snapshot_revision": 6, "documents": [document(other_child / "a.py", "doc-other")]},
            headers=headers,
        )
        assert still_blocked_other.status_code == 200 and still_blocked_other.json()["disabled_reason"] == "project_disabled"

        # Cold re-read of store keeps exception state accurately.
        cold_snap = code_nav.get_code_navigation_snapshot(workspace_root=str(child))
        assert next(r for r in cold_snap["projects"] if r["path"] == str(child.resolve()))["enabled"] is True
        assert next(r for r in cold_snap["projects"] if r["path"] == str(other_child.resolve()))["disabled_by"] == str(parent.resolve())

        # Re-disabling parent overrides the child exception and stops child's running LSP.
        re_disabled = await client.put(
            "/api/settings/code-navigation",
            json={"host_id": "local", "workspace_root": str(child), "project": {"key": str(parent), "enabled": False}},
        )
        assert re_disabled.status_code == 200
        assert not _LanguageClient.instances[3].running
        assert next(r for r in re_disabled.json()["projects"] if r["path"] == str(child.resolve()))["enabled"] is False

        # Enabling parent clears residual enabled_projects entries and restores all nested workspaces.
        restored_parent = await client.put(
            "/api/settings/code-navigation",
            json={"host_id": "local", "workspace_root": str(child), "project": {"key": str(parent), "enabled": True}},
        )
        assert restored_parent.status_code == 200
        persisted = json.loads(prefs_file.read_text(encoding="utf-8"))["hosts"]["local"]
        assert persisted["disabled_projects"] == []
        assert persisted["enabled_projects"] == []
    await servers.shutdown()


@pytest.mark.asyncio
async def test_settings_disable_and_explicit_stop_return_controlled_response_for_pending_requests(
    tmp_path, monkeypatch, language_servers,
):
    import backend.services.code_navigation_settings as code_nav
    from backend.api.routes_code_navigation import router as code_nav_router

    servers = language_servers
    monkeypatch.setattr("backend.lsp.editor.editor_language_servers", servers)
    monkeypatch.setattr(code_nav, "editor_language_servers", servers)
    monkeypatch.setattr(code_nav, "CODE_NAVIGATION_PREFERENCES_FILE", tmp_path / "code-navigation-preferences.json")
    monkeypatch.setattr(code_nav, "RECENT_PROJECTS_STORE_PATH", tmp_path / "recent_projects.json")

    proj = tmp_path / "proj-pending"
    proj.mkdir()
    trust_file = tmp_path / "trusted_workspaces.json"
    trust_file.write_text(json.dumps([str(proj)]), encoding="utf-8")
    monkeypatch.setattr("backend.workspace.trust.TRUSTED_WORKSPACES_FILE", trust_file)

    app = FastAPI()
    app.include_router(code_nav_router)
    app.include_router(create_workspace_router())

    identity = {"window_owner_id": "pend-owner", "window_instance_id": "pend-win", "client_id": "pend-client"}
    headers = {"x-minicode-window-binding-token": "pend-token"}
    doc = document(proj / "mod.py", "doc-pend")

    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://pending.test") as client:
        # 1. Pending request during initialize interrupted by global disable returns 200 controlled payload, never 500.
        startup_entered = asyncio.Event()
        startup_gate = asyncio.Event()

        class _GateStartClient(_LanguageClient):
            async def start(self):
                startup_entered.set()
                await startup_gate.wait()
                self.running = True

        monkeypatch.setattr("backend.lsp.editor.LSPClient", _GateStartClient)
        pending_init = asyncio.create_task(
            client.post(
                "/api/workspace/language",
                params={"workspace_root": str(proj)},
                json={**identity, "method": "documentSymbol", "snapshot_revision": 1, "documents": [doc]},
                headers=headers,
            )
        )
        await asyncio.wait_for(startup_entered.wait(), timeout=5)
        disable_resp = await client.put("/api/settings/code-navigation", json={"enabled": False, "workspace_root": str(proj)})
        assert disable_resp.status_code == 200
        init_res = await pending_init
        assert init_res.status_code == 200
        assert init_res.json()["disabled"] is True
        assert init_res.json()["disabled_reason"] == "global_disabled"
        assert init_res.json()["cancelled"] is True
        assert init_res.json()["result"] == []

        # Re-enable restores normal execution without retiring doc-pend.
        monkeypatch.setattr("backend.lsp.editor.LSPClient", _LanguageClient)
        assert (await client.put("/api/settings/code-navigation", json={"enabled": True, "workspace_root": str(proj)})).status_code == 200
        ok_res = await client.post(
            "/api/workspace/language",
            params={"workspace_root": str(proj)},
            json={**identity, "method": "documentSymbol", "snapshot_revision": 2, "documents": [doc]},
            headers=headers,
        )
        assert ok_res.status_code == 200 and ok_res.json()["result"]

        # 2. In-flight documentSymbol query interrupted by explicit stop / language disable / project disable.
        for revision, trigger_fn, expect_payload in (
            (
                3,
                lambda: client.post(
                    "/api/settings/code-navigation/servers/stop",
                    json={"server_id": "pyright", "workspace_root": str(proj), "host_id": "local"},
                ),
                {"cancelled": True, "cancelled_reason": "server_stopped", "result": []},
            ),
            (
                5,
                lambda: client.put(
                    "/api/settings/code-navigation",
                    json={"language": {"id": "python", "enabled": False}, "workspace_root": str(proj)},
                ),
                {"disabled": True, "disabled_reason": "language_disabled", "cancelled": True, "result": []},
            ),
            (
                7,
                lambda: client.put(
                    "/api/settings/code-navigation",
                    json={"project": {"key": str(proj), "enabled": False}, "workspace_root": str(proj)},
                ),
                {"disabled": True, "disabled_reason": "project_disabled", "cancelled": True, "result": []},
            ),
        ):
            _LanguageClient.request_entered = asyncio.Event()
            _LanguageClient.request_gate = asyncio.Event()
            pending_query = asyncio.create_task(
                client.post(
                    "/api/workspace/language",
                    params={"workspace_root": str(proj)},
                    json={**identity, "method": "documentSymbol", "snapshot_revision": revision, "documents": [doc]},
                    headers=headers,
                )
            )
            await asyncio.wait_for(_LanguageClient.request_entered.wait(), timeout=5)
            ctrl_res = await trigger_fn()
            assert ctrl_res.status_code == 200
            query_res = await pending_query
            assert query_res.status_code == 200
            for k, v in expect_payload.items():
                assert query_res.json()[k] == v

            # Restore for next scenario and verify document remains open/usable.
            _LanguageClient.request_entered = None
            _LanguageClient.request_gate = None
            await client.put(
                "/api/settings/code-navigation",
                json={"language": {"id": "python", "enabled": True}, "project": {"key": str(proj), "enabled": True}},
            )
            recovered = await client.post(
                "/api/workspace/language",
                params={"workspace_root": str(proj)},
                json={**identity, "method": "documentSymbol", "snapshot_revision": revision + 1, "documents": [doc]},
                headers=headers,
            )
            assert recovered.status_code == 200 and recovered.json()["result"]

        # 3. Document close still produces 409 semantics for pending query.
        _LanguageClient.request_entered = asyncio.Event()
        _LanguageClient.request_gate = asyncio.Event()
        pending_close_query = asyncio.create_task(
            client.post(
                "/api/workspace/language",
                params={"workspace_root": str(proj)},
                json={**identity, "method": "documentSymbol", "snapshot_revision": 9, "documents": [doc]},
                headers=headers,
            )
        )
        await asyncio.wait_for(_LanguageClient.request_entered.wait(), timeout=5)
        close_resp = await client.post(
            "/api/workspace/language/lifecycle",
            json={**identity, "action": "close", "document_ids": ["doc-pend"]},
            headers=headers,
        )
        assert close_resp.status_code == 200
        assert (await pending_close_query).status_code == 409
    await servers.shutdown()


@pytest.mark.asyncio
async def test_real_pyright_dependency_external_change_and_reopen_refreshes_hover_and_diagnostics(
    tmp_path, monkeypatch
):
    proj_a = (tmp_path / "proj_a").resolve()
    proj_b = (tmp_path / "proj_b").resolve()
    proj_a.mkdir()
    proj_b.mkdir()

    dep_a = proj_a / "dep.py"
    main_a = proj_a / "main.py"
    dep_a.write_text("exported: int = 1\n", encoding="utf-8")
    main_text = "from dep import exported\nval: int = exported\n"
    main_a.write_text(main_text, encoding="utf-8")

    dep_b = proj_b / "dep.py"
    main_b = proj_b / "main.py"
    dep_b.write_text("exported: float = 1.5\n", encoding="utf-8")
    main_b.write_text("from dep import exported\nval = exported\n", encoding="utf-8")

    trust_file = tmp_path / "trusted_workspaces.json"
    trust_file.write_text(json.dumps([str(proj_a), str(proj_b)]), encoding="utf-8")
    monkeypatch.setattr("backend.workspace.trust.TRUSTED_WORKSPACES_FILE", trust_file)

    app = FastAPI()
    app.include_router(create_workspace_router())
    headers = {"x-minicode-window-binding-token": "pyright-dep-reopen-token"}
    base_a = {
        "window_owner_id": "primary",
        "window_instance_id": "pyright-dep-window",
        "client_id": "pyright-dep-renderer",
    }
    base_b = {
        "window_owner_id": "primary",
        "window_instance_id": "pyright-dep-window",
        "client_id": "pyright-dep-renderer-b",
    }
    url_a = f"/api/workspace/language?workspace_root={proj_a}"
    url_b = f"/api/workspace/language?workspace_root={proj_b}"

    doc_main_a = document(main_a, "main-a-model", main_text, version=1)
    doc_main_b = document(main_b, "main-b-model", main_b.read_text(encoding="utf-8"), version=1)

    async def post_query(client, url, base, method, docs, rev, **extra):
        payload = {
            **base,
            "snapshot_revision": rev,
            "method": method,
            "documents": docs,
            **extra,
        }
        return await client.post(url, json=payload, headers=headers)

    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app),
        base_url="http://editor.test",
    ) as client:
        try:
            # 1. Dirty dependency v1 (str) -> v2 (bytes).
            dep_a_v1 = document(dep_a, "dep-a-1", "exported: str = 'one'\n", version=1)
            r1 = await post_query(client, url_a, base_a, "hover", [doc_main_a, dep_a_v1], 1, line=1, character=14)
            assert r1.status_code == 200 and "str" in json.dumps(r1.json()["result"]), r1.text

            dep_a_v2 = document(dep_a, "dep-a-1", "exported: bytes = b'two'\n", version=2)
            r2 = await post_query(client, url_a, base_a, "hover", [doc_main_a, dep_a_v2], 2, line=1, character=14)
            assert r2.status_code == 200 and "bytes" in json.dumps(r2.json()["result"]), r2.text

            # 2. Close dep-a-1 -> hover returns disk int, diagnostics clean.
            closed = await client.post(
                "/api/workspace/language/lifecycle",
                json={**base_a, "action": "close", "document_ids": ["dep-a-1"]},
                headers=headers,
            )
            assert closed.status_code == 200, closed.text

            r3_hover = await post_query(client, url_a, base_a, "hover", [doc_main_a], 3, line=1, character=14)
            assert r3_hover.status_code == 200 and "int" in json.dumps(r3_hover.json()["result"]), r3_hover.text
            r3_diag = await post_query(client, url_a, base_a, "diagnostics", [doc_main_a], 4)
            assert r3_diag.status_code == 200 and r3_diag.json()["result"] == [], r3_diag.text

            # 3. External disk change (bool) + workspace notification without editing main.
            dep_a.write_text("exported: bool = True\n", encoding="utf-8")
            await editor_language_servers.notify_file_changes(proj_a, dep_a, "modified")
            r4_hover = await post_query(client, url_a, base_a, "hover", [doc_main_a], 5, line=1, character=14)
            assert r4_hover.status_code == 200 and "bool" in json.dumps(r4_hover.json()["result"]), r4_hover.text

            # 4. Close -> reopen with new document_id + model_version=1 + list[int] on line 3 while main stays unchanged.
            dep_a_reopen = document(dep_a, "dep-a-2", "\n\n\nexported: list[int] = [1]\n", version=1)
            r5_hover1 = await post_query(client, url_a, base_a, "hover", [doc_main_a, dep_a_reopen], 6, line=1, character=14)
            assert r5_hover1.status_code == 200 and "list[int]" in json.dumps(r5_hover1.json()["result"]), r5_hover1.text

            r5_def = await post_query(client, url_a, base_a, "definition", [doc_main_a, dep_a_reopen], 7, line=1, character=14)
            assert r5_def.status_code == 200, r5_def.text
            def_locs = r5_def.json()["result"]
            assert any(loc["uri"].endswith("/proj_a/dep.py") and loc["range"]["start"]["line"] == 3 for loc in def_locs), def_locs

            r5_hover2 = await post_query(client, url_a, base_a, "hover", [doc_main_a, dep_a_reopen], 8, line=1, character=14)
            assert r5_hover2.status_code == 200 and "list[int]" in json.dumps(r5_hover2.json()["result"]), r5_hover2.text

            r5_diag = await post_query(client, url_a, base_a, "diagnostics", [doc_main_a, dep_a_reopen], 9)
            assert r5_diag.status_code == 200 and any(
                item.get("code") == "reportAssignmentType" and "list[int]" in item.get("message", "")
                for item in r5_diag.json()["result"]
            ), r5_diag.text

            r5_hover3 = await post_query(client, url_a, base_a, "hover", [doc_main_a, dep_a_reopen], 10, line=1, character=14)
            assert r5_hover3.status_code == 200 and "list[int]" in json.dumps(r5_hover3.json()["result"]), r5_hover3.text

            # 5. Stale revision, closed dep-a-1, and stale model_version continue returning 409.
            stale_rev = await post_query(client, url_a, base_a, "hover", [doc_main_a, dep_a_reopen], 5, line=1, character=14)
            assert stale_rev.status_code == 409
            closed_dep = await post_query(client, url_a, base_a, "hover", [doc_main_a, dep_a_v1], 11, line=1, character=14)
            assert closed_dep.status_code == 409
            dep_a_reopen_v2 = document(dep_a, "dep-a-2", "\n\n\nexported: list[int] = [2]\n", version=2)
            r6 = await post_query(client, url_a, base_a, "hover", [doc_main_a, dep_a_reopen_v2], 12, line=1, character=14)
            assert r6.status_code == 200
            stale_ver = await post_query(client, url_a, base_a, "hover", [doc_main_a, dep_a_reopen], 13, line=1, character=14)
            assert stale_ver.status_code == 409

            # 6. Project B with identically named module stays isolated on float; A's disk stays bool.
            r_b = await post_query(client, url_b, base_b, "hover", [doc_main_b], 1, line=1, character=8)
            assert r_b.status_code == 200 and "float" in json.dumps(r_b.json()["result"]), r_b.text
            assert dep_a.read_text(encoding="utf-8") == "exported: bool = True\n"

            native_processes = [c._process for c in editor_language_servers.clients.values()]
            rel_a = await client.post("/api/workspace/language/lifecycle", json={**base_a, "action": "release"}, headers=headers)
            rel_b = await client.post("/api/workspace/language/lifecycle", json={**base_b, "action": "release"}, headers=headers)
            assert rel_a.status_code == 200 and rel_b.status_code == 200
            assert all(proc.returncode == 0 for proc in native_processes)
            assert not editor_language_servers.clients
        finally:
            await editor_language_servers.shutdown()


@pytest.mark.asyncio
@pytest.mark.parametrize("method", ["codeAction", "rename"])
async def test_workspace_edit_response_maps_server_versions_to_the_captured_model_snapshot(tmp_path, language_servers, monkeypatch, method):
    servers = language_servers
    documents = [document(tmp_path / "a.py", "model-a", version=7), document(tmp_path / "b.py", "model-b", version=13)]
    await query(servers, tmp_path, documents, 1)
    native = _LanguageClient.instances[0]
    native.capabilities["codeActionProvider"] = True
    native.capabilities["renameProvider"] = True
    native._opened_files[documents[0]["path"]] = (42, documents[0]["content"])
    native._opened_files[documents[1]["path"]] = (91, documents[1]["content"])

    async def already_synced(path, content, language):
        return False

    edit = {"documentChanges": [
        {"textDocument": {"uri": Path(documents[0]["path"]).as_uri(), "version": 42}, "edits": []},
        {"textDocument": {"uri": Path(documents[1]["path"]).as_uri(), "version": 91}, "edits": []},
    ]}
    expected = edit if method == "rename" else [{"title": "Fix both", "edit": edit}]

    async def action(request_method, params):
        assert request_method == f"textDocument/{method}"
        return expected

    monkeypatch.setattr(native, "_sync_file", already_synced)
    monkeypatch.setattr(native, "_send_request", action)
    result = await servers.request(tmp_path, "python", method, documents,
        {"textDocument": {"uri": Path(documents[0]["path"]).as_uri()}, "range": {}, "context": {}},
        window_instance_id="window-one", client_id="renderer-one", snapshot_revision=2)
    assert result["result"] is expected
    assert result["document_versions"] == [
        {"uri": Path(documents[0]["path"]).as_uri(), "document_id": "model-a", "lsp_version": 42, "model_version": 7},
        {"uri": Path(documents[1]["path"]).as_uri(), "document_id": "model-b", "lsp_version": 91, "model_version": 13},
    ]
    await servers.shutdown()


def test_installed_servers_inventory_excludes_absent_servers_and_reflects_removal(tmp_path, monkeypatch):
    import backend.lsp.editor as editor_lsp
    import backend.services.code_navigation_settings as code_nav

    manager = editor_lsp.EditorLanguageServers()
    monkeypatch.setattr(code_nav, "editor_language_servers", manager)
    monkeypatch.setattr(code_nav, "CODE_NAVIGATION_PREFERENCES_FILE", tmp_path / "code-navigation-preferences.json")
    monkeypatch.setattr(code_nav, "RECENT_PROJECTS_STORE_PATH", tmp_path / "recent_projects.json")

    installed_langs: set[str] = set()

    def fake_resolve(lang: str) -> dict[str, object]:
        if lang in installed_langs:
            return {"installed": True, "version": "1.2.3", "entry_path": f"/opt/{lang}"}
        return {"installed": False, "version": "", "entry_path": None}

    monkeypatch.setattr(editor_lsp, "resolve_editor_language_server_binary", fake_resolve)

    # 1. Zero installed servers -> empty inventory.
    empty_snap = code_nav.get_code_navigation_snapshot(workspace_root=str(tmp_path))
    assert empty_snap["servers"] == []

    # 2. One installed server -> only that single server is returned.
    installed_langs.add("python")
    single_snap = code_nav.get_code_navigation_snapshot(workspace_root=str(tmp_path))
    assert [row["id"] for row in single_snap["servers"]] == ["pyright"]
    assert single_snap["servers"][0]["installed"] is True
    assert single_snap["servers"][0]["status"] == "installed"

    # 3. After removal -> cold-read returns empty inventory again.
    installed_langs.clear()
    removed_snap = code_nav.get_code_navigation_snapshot(workspace_root=str(tmp_path))
    assert removed_snap["servers"] == []

