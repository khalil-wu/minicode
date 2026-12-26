"""End-to-end tests for real TS/JS semantic language navigation (AUDIT261205-FE-008)."""

from __future__ import annotations

import json
import shutil
from pathlib import Path

import httpx
import pytest
from fastapi import FastAPI

from backend.config import PROJECT_ROOT
from backend.lsp.editor import EditorLanguageServers, _set_reference_type_order, editor_language_servers
from backend.workspace.api import create_workspace_router


@pytest.mark.parametrize("server_id", [
    "jdtls", "kotlin-lsp", "ty", "rust-analyzer", "sourcekit-lsp", "typescript", "typescript-language-server",
])
def test_reference_type_order_respects_server_capabilities(server_id: str) -> None:
    caps = {"referencesProvider": {}}
    _set_reference_type_order(caps, server_id)
    assert caps["referenceTypeOrder"] == ["read", "write", "call", "declaration"]
    partial = {"referencesProvider": True, "referenceTypeOrder": ["custom"]}
    _set_reference_type_order(partial, server_id)
    assert partial["referenceTypeOrder"] == ["custom"]
    unsupported = {"referencesProvider": False}
    _set_reference_type_order(unsupported, server_id)
    assert "referenceTypeOrder" not in unsupported


@pytest.mark.parametrize("server_id", ["pyright", "gopls", "kotlin-language-server", "custom"])
def test_other_servers_keep_their_own_reference_types(server_id: str) -> None:
    caps = {"referencesProvider": True}
    _set_reference_type_order(caps, server_id)
    assert "referenceTypeOrder" not in caps


def _find_real_tsserver_for_test() -> Path | None:
    candidates = [
        PROJECT_ROOT / "frontend" / "node_modules" / "typescript" / "lib" / "tsserver.js",
        Path("/Volumes/D/MiniCode/frontend/node_modules/typescript/lib/tsserver.js"),
    ]
    for candidate in candidates:
        if candidate.is_file():
            return candidate
    return None


def _doc(path: Path, doc_id: str, content: str, *, language: str = "typescript", version: int = 1) -> dict:
    return {
        "path": str(path),
        "document_id": doc_id,
        "model_version": version,
        "content": content,
        "language": language,
    }


@pytest.mark.asyncio
async def test_real_tsserver_semantic_definition_type_impl_references_and_exclusions(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    tsserver_js = _find_real_tsserver_for_test()
    if tsserver_js is None or not shutil.which("node"):
        pytest.skip("node or typescript tsserver.js is not available in test environment")

    proj = (tmp_path / "ts-proj").resolve()
    proj.mkdir()
    (proj / "tsconfig.json").write_text(
        json.dumps(
            {
                "compilerOptions": {
                    "target": "ES2022",
                    "module": "ESNext",
                    "moduleResolution": "bundler",
                    "strict": True,
                }
            }
        ),
        encoding="utf-8",
    )
    lib_text = (
        "export interface User { id: string; }\n"
        "export interface Greeter { greet(u: User): string; }\n"
        "export class ConsoleGreeter implements Greeter { greet(u: User) { return u.id; } }\n"
        "export function formatName(x: string): string { return x; }\n"
        "export let counter = 0;\n"
    )
    app_text = (
        'import { User, Greeter, formatName as fmt, counter } from "./lib";\n'
        'const user: User = { id: "1" };\n'
        '// fmt comment and "fmt" string should never match\n'
        "function shadow() { const fmt = 123; return fmt; }\n"
        "const out = fmt(user.id) + fmt(user.id);\n"
        "let g: Greeter;\n"
        "const aliasRef = fmt;\n"
        'const emoji = "🐈"; fmt(user.id);\n'
        "let typed = <T>(x: T) => x;\n"
        "typed = value => value;\n"
        "typed<string>(user.id);\n"
    )
    lib_file = proj / "lib.ts"
    app_file = proj / "app.ts"
    lib_file.write_text(lib_text, encoding="utf-8")
    app_file.write_text(app_text, encoding="utf-8")

    trust_file = tmp_path / "trusted_workspaces.json"
    trust_file.write_text(json.dumps([str(proj)]), encoding="utf-8")
    monkeypatch.setattr("backend.workspace.trust.TRUSTED_WORKSPACES_FILE", trust_file)
    monkeypatch.setenv("MINICODE_TSSERVER_PATH", str(tsserver_js))
    monkeypatch.setattr(
        "backend.services.code_navigation_settings.CODE_NAVIGATION_PREFERENCES_FILE",
        tmp_path / "code-nav-prefs.json",
    )

    servers = EditorLanguageServers()
    monkeypatch.setattr("backend.lsp.editor.editor_language_servers", servers)

    app = FastAPI()
    app.include_router(create_workspace_router())
    headers = {"x-minicode-window-binding-token": "ts-semantic-token"}
    base = {
        "window_owner_id": "primary",
        "window_instance_id": "ts-semantic-win",
        "client_id": "ts-semantic-client",
    }
    url = f"/api/workspace/language?workspace_root={proj}"
    status_url = f"/api/workspace/language/status?workspace_root={proj}&language=typescript"
    app_doc = _doc(app_file, "app-ts", app_text)
    lib_doc = _doc(lib_file, "lib-ts", lib_text)

    rev = 0

    async def post_lsp(client: httpx.AsyncClient, method: str, docs: list[dict], line: int, character: int):
        nonlocal rev
        rev += 1
        resp = await client.post(
            url,
            headers=headers,
            json={
                **base,
                "snapshot_revision": rev,
                "method": method,
                "documents": docs,
                "line": line,
                "character": character,
            },
        )
        assert resp.status_code == 200, resp.text
        return resp.json()

    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://ts.test") as client:
        try:
            st = await client.get(status_url)
            assert st.status_code == 200
            assert st.json()["status"] == "ready"
            assert st.json()["backend_kind"] in {"tsserver", "lsp"}

            # 1. Definition on import alias `fmt` in `const out = fmt(user.id) + fmt(user.id);` -> lib.ts formatName
            def_resp = await post_lsp(client, "definition", [app_doc], line=4, character=12)
            assert def_resp["status"] == "success"
            assert any(
                loc["uri"].endswith("/lib.ts") and loc["range"]["start"]["line"] == 3
                for loc in def_resp["result"]
            ), def_resp

            # 2. Type definition on `user` in `const user: User = ...` -> lib.ts interface User
            typedef_resp = await post_lsp(client, "typeDefinition", [app_doc], line=1, character=6)
            assert typedef_resp["status"] == "success"
            assert any(
                loc["uri"].endswith("/lib.ts") and loc["range"]["start"]["line"] == 0
                for loc in typedef_resp["result"]
            ), typedef_resp

            # 3. Implementation on `Greeter` in `let g: Greeter;` -> lib.ts class ConsoleGreeter
            impl_resp = await post_lsp(client, "implementation", [app_doc], line=5, character=7)
            assert impl_resp["status"] == "success"
            assert any(
                loc["uri"].endswith("/lib.ts") and loc["range"]["start"]["line"] == 2
                for loc in impl_resp["result"]
            ), impl_resp

            # 4. References on outer `fmt` -> both occurrences on line 4 + aliasRef + import, NO comment/string/shadow
            refs_outer = await post_lsp(client, "references", [app_doc], line=4, character=12)
            assert refs_outer["status"] == "success"
            assert refs_outer["capabilities"]["referenceTypeOrder"] == ["read", "write", "call", "declaration"]
            running = (await client.get(status_url)).json()
            assert running["capabilities"]["referenceTypeOrder"] == refs_outer["capabilities"]["referenceTypeOrder"]
            outer_locs = refs_outer["result"]
            outer_lines = [loc["range"]["start"]["line"] for loc in outer_locs]
            assert 2 not in outer_lines, f"Comment/string line leaked into references: {outer_locs}"
            assert 3 not in outer_lines, f"Inner shadowed scope leaked into outer references: {outer_locs}"
            line4_hits = [loc for loc in outer_locs if loc["range"]["start"]["line"] == 4]
            assert len(line4_hits) == 2, f"Expected two distinct hits on line 4: {outer_locs}"
            assert [loc["range"]["start"]["character"] for loc in line4_hits] == [12, 27]
            # The TypeScript provider reports calls as reads. A parenthesis in
            # the preview must not create a new category or depend on UTF-16 offsets.
            assert all(loc["referenceType"] == "read" for loc in line4_hits)
            assert all(loc["lineText"] == "const out = fmt(user.id) + fmt(user.id);" for loc in line4_hits)
            emoji_hits = [loc for loc in outer_locs if loc["range"]["start"]["line"] == 7]
            assert len(emoji_hits) == 1 and emoji_hits[0]["referenceType"] == "read"
            assert emoji_hits[0]["range"]["start"]["character"] == 20
            line6_hits = [loc for loc in outer_locs if loc["range"]["start"]["line"] == 6]
            assert len(line6_hits) == 1 and line6_hits[0]["referenceType"] == "read"

            typed_refs = await post_lsp(client, "references", [app_doc], line=8, character=4)
            assert [(loc["range"]["start"]["line"], loc["referenceType"]) for loc in typed_refs["result"]] == [
                (8, "declaration"), (9, "write"), (10, "read"),
            ]

            # 5. References on inner shadowed `fmt` -> isolated strictly to line 3 (declaration + read)
            refs_inner = await post_lsp(client, "references", [app_doc], line=3, character=26)
            inner_locs = refs_inner["result"]
            assert len(inner_locs) == 2, inner_locs
            assert all(loc["range"]["start"]["line"] == 3 for loc in inner_locs)
            assert {loc["referenceType"] for loc in inner_locs} == {"declaration", "read"}

            # 6. Comment / string position yields zero semantic locations
            comment_refs = await post_lsp(client, "references", [app_doc], line=2, character=3)
            assert comment_refs["result"] == []

            # 7. Cross-file references on `formatName` from lib.ts include lib.ts declaration and app.ts import
            cross_refs = await post_lsp(client, "references", [lib_doc, app_doc], line=3, character=16)
            assert any(
                loc["uri"].endswith("/lib.ts") and loc["referenceType"] == "declaration"
                for loc in cross_refs["result"]
            ), cross_refs
            assert any(loc["uri"].endswith("/app.ts") for loc in cross_refs["result"]), cross_refs
        finally:
            await servers.shutdown()


@pytest.mark.asyncio
async def test_tsserver_reports_unconfigured_status_when_tsconfig_is_absent(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    tsserver_js = _find_real_tsserver_for_test()
    if tsserver_js is None or not shutil.which("node"):
        pytest.skip("node or typescript tsserver.js is not available in test environment")

    proj = (tmp_path / "unconfigured-ts").resolve()
    proj.mkdir()
    loose = proj / "loose.ts"
    loose_text = "function ping() { return 1; }\nconst result = ping();\n"
    loose.write_text(loose_text, encoding="utf-8")

    trust_file = tmp_path / "trusted_workspaces.json"
    trust_file.write_text(json.dumps([str(proj)]), encoding="utf-8")
    monkeypatch.setattr("backend.workspace.trust.TRUSTED_WORKSPACES_FILE", trust_file)
    monkeypatch.setenv("MINICODE_TSSERVER_PATH", str(tsserver_js))
    monkeypatch.setattr(
        "backend.services.code_navigation_settings.CODE_NAVIGATION_PREFERENCES_FILE",
        tmp_path / "code-nav-prefs.json",
    )

    servers = EditorLanguageServers()
    monkeypatch.setattr("backend.lsp.editor.editor_language_servers", servers)
    app = FastAPI()
    app.include_router(create_workspace_router())

    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://ts.test") as client:
        try:
            resp = await client.post(
                f"/api/workspace/language?workspace_root={proj}",
                headers={"x-minicode-window-binding-token": "unconf-token"},
                json={
                    "window_owner_id": "primary",
                    "window_instance_id": "unconf-win",
                    "client_id": "unconf-client",
                    "snapshot_revision": 1,
                    "method": "references",
                    "documents": [_doc(loose, "loose-ts", loose_text)],
                    "line": 1,
                    "character": 15,
                },
            )
            assert resp.status_code == 200, resp.text
            payload = resp.json()
            assert payload["status"] == "unconfigured"
            assert len(payload["result"]) == 2
        finally:
            await servers.shutdown()


@pytest.mark.asyncio
async def test_language_status_and_error_states_unavailable_paused_timeout_unsupported(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import backend.services.code_navigation_settings as code_nav
    from backend.api.routes_code_navigation import router as code_nav_router

    proj = (tmp_path / "states-ts").resolve()
    proj.mkdir()
    sample = proj / "sample.ts"
    sample_text = "const value = () => 1;\nvalue();\nvalue();\n"
    sample.write_text(sample_text, encoding="utf-8")

    trust_file = tmp_path / "trusted_workspaces.json"
    trust_file.write_text(json.dumps([str(proj)]), encoding="utf-8")
    monkeypatch.setattr("backend.workspace.trust.TRUSTED_WORKSPACES_FILE", trust_file)
    monkeypatch.setattr(code_nav, "CODE_NAVIGATION_PREFERENCES_FILE", tmp_path / "prefs.json")
    monkeypatch.setattr(code_nav, "RECENT_PROJECTS_STORE_PATH", tmp_path / "recent.json")

    servers = EditorLanguageServers()
    monkeypatch.setattr("backend.lsp.editor.editor_language_servers", servers)
    monkeypatch.setattr(code_nav, "editor_language_servers", servers)

    # Simulate neither typescript-language-server nor tsserver installed
    monkeypatch.delenv("MINICODE_TSSERVER_PATH", raising=False)
    monkeypatch.setenv("MINICODE_EDITOR_LANGUAGE_SERVICES_DIR", str(tmp_path / "empty-bundle"))
    monkeypatch.setattr("backend.lsp.editor.shutil.which", lambda _cmd: None)

    app = FastAPI()
    app.include_router(code_nav_router)
    app.include_router(create_workspace_router())
    headers = {"x-minicode-window-binding-token": "state-token"}
    base = {
        "window_owner_id": "primary",
        "window_instance_id": "state-win",
        "client_id": "state-client",
    }

    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://state.test") as client:
        try:
            # 1. Unavailable server -> status=unavailable, POST returns 503 structured unavailable
            st_unavail = await client.get(
                f"/api/workspace/language/status?workspace_root={proj}&language=typescript"
            )
            assert st_unavail.status_code == 200
            assert st_unavail.json()["status"] == "unavailable"

            req_unavail = await client.post(
                f"/api/workspace/language?workspace_root={proj}",
                headers=headers,
                json={
                    **base,
                    "snapshot_revision": 1,
                    "method": "definition",
                    "documents": [_doc(sample, "sample-1", sample_text)],
                    "line": 0,
                    "character": 6,
                },
            )
            assert req_unavail.status_code == 503
            assert req_unavail.json()["detail"]["status"] == "unavailable"

            # 2. Unsupported language -> status=unsupported, POST returns 422
            st_unsup = await client.get(
                f"/api/workspace/language/status?workspace_root={proj}&language=plaintext"
            )
            assert st_unsup.status_code == 200
            assert st_unsup.json()["status"] == "unsupported"

            # 3. Paused language -> status=paused, POST returns disabled=True + status=paused
            await client.put(
                "/api/settings/code-navigation",
                json={"host_id": "local", "workspace_root": str(proj), "language": {"id": "typescript", "enabled": False}},
            )
            st_paused = await client.get(
                f"/api/workspace/language/status?workspace_root={proj}&language=typescript"
            )
            assert st_paused.status_code == 200
            assert st_paused.json()["status"] == "paused"

            req_paused = await client.post(
                f"/api/workspace/language?workspace_root={proj}",
                headers=headers,
                json={
                    **base,
                    "snapshot_revision": 2,
                    "method": "definition",
                    "documents": [_doc(sample, "sample-1", sample_text)],
                    "line": 0,
                    "character": 6,
                },
            )
            assert req_paused.status_code == 200
            assert req_paused.json()["disabled"] is True
            assert req_paused.json()["status"] == "paused"

            # Re-enable and test typescript.tsserverRequest + unsupported capability + timeout via fake LSPClient
            await client.put(
                "/api/settings/code-navigation",
                json={"host_id": "local", "workspace_root": str(proj), "language": {"id": "typescript", "enabled": True}},
            )

            class _FakeTsLsClient:
                def __init__(self, command, args, root, **kwargs):
                    self.running = False
                    self.capabilities = {
                        "definitionProvider": True,
                        "referencesProvider": True,
                        "typeDefinitionProvider": False,
                        "executeCommandProvider": {"commands": ["typescript.tsserverRequest"]},
                    }
                    self._opened_files = {}
                    self.raise_timeout = False

                def is_running(self):
                    return self.running

                async def start(self):
                    self.running = True

                async def stop(self):
                    self.running = False

                async def _send_notification(self, _method, _params):
                    pass

                @staticmethod
                def _path_to_uri(path: str) -> str:
                    return Path(path).as_uri()

                async def _sync_file(self, path: str, content: str, _language: str | None = None):
                    self._opened_files[path] = (1, content)
                    return True

                async def close_file(self, path: str):
                    self._opened_files.pop(path, None)

                async def _send_request(self, method: str, params: dict):
                    if self.raise_timeout:
                        raise TimeoutError("LSP request timed out")
                    if method == "workspace/executeCommand" and params.get("command") == "typescript.tsserverRequest":
                        ts_cmd = params["arguments"][0]
                        if ts_cmd == "references":
                            return {
                                "body": {
                                    "refs": [
                                        {
                                            "file": str(sample),
                                            "start": {"line": 1, "offset": 7},
                                            "end": {"line": 1, "offset": 12},
                                            "lineText": "const value = () => 1;",
                                            "isDefinition": True,
                                            "isWriteAccess": True,
                                        },
                                        {
                                            "file": str(sample),
                                            "start": {"line": 2, "offset": 1},
                                            "end": {"line": 2, "offset": 6},
                                            "lineText": "value();",
                                            "isWriteAccess": False,
                                        },
                                        {
                                            "file": str(sample),
                                            "start": {"line": 3, "offset": 1},
                                            "end": {"line": 3, "offset": 6},
                                            "isWriteAccess": False,
                                            "referenceType": "call",
                                        },
                                    ]
                                }
                            }
                        if ts_cmd == "projectInfo":
                            return {"body": {"configFileName": "/dev/null/inferredProject1*"}}
                    return []

            monkeypatch.setattr(
                "backend.lsp.editor.resolve_editor_language_server_binary",
                lambda lang, **_kw: {
                    "server_id": "typescript-language-server",
                    "installed": True,
                    "command": "/usr/bin/typescript-language-server",
                    "entry_path": "/usr/bin/typescript-language-server",
                    "args": ["--stdio"],
                    "initialization_options": None,
                    "settings": {},
                    "version": "4.0.0",
                    "managed": False,
                    "can_remove": False,
                    "custom": False,
                    "backend_kind": "lsp",
                },
            )
            monkeypatch.setattr("backend.lsp.editor.LSPClient", _FakeTsLsClient)

            # 4. Keep explicit call types and use TypeScript flags for all other hits.
            req_refs = await client.post(
                f"/api/workspace/language?workspace_root={proj}",
                headers=headers,
                json={
                    **base,
                    "snapshot_revision": 3,
                    "method": "references",
                    "documents": [_doc(sample, "sample-1", sample_text)],
                    "line": 0,
                    "character": 6,
                },
            )
            assert req_refs.status_code == 200, req_refs.text
            assert req_refs.json()["status"] == "unconfigured"
            assert req_refs.json()["capabilities"]["referenceTypeOrder"] == ["read", "write", "call", "declaration"]
            assert [loc["referenceType"] for loc in req_refs.json()["result"]] == [
                "declaration", "read", "call",
            ]

            # 5. Unsupported capability (typeDefinitionProvider=False) -> status=unsupported
            req_unsup_cap = await client.post(
                f"/api/workspace/language?workspace_root={proj}",
                headers=headers,
                json={
                    **base,
                    "snapshot_revision": 4,
                    "method": "typeDefinition",
                    "documents": [_doc(sample, "sample-1", sample_text)],
                    "line": 0,
                    "character": 6,
                },
            )
            assert req_unsup_cap.status_code == 200
            assert req_unsup_cap.json()["status"] == "unsupported"
            assert req_unsup_cap.json()["result"] == []

            # 6. Timeout -> HTTP 504 with detail.status=timeout
            next(iter(servers.clients.values())).raise_timeout = True
            req_timeout = await client.post(
                f"/api/workspace/language?workspace_root={proj}",
                headers=headers,
                json={
                    **base,
                    "snapshot_revision": 5,
                    "method": "definition",
                    "documents": [_doc(sample, "sample-1", sample_text)],
                    "line": 0,
                    "character": 6,
                },
            )
            assert req_timeout.status_code == 504
            assert req_timeout.json()["detail"]["status"] == "timeout"
        finally:
            await servers.shutdown()
            await editor_language_servers.shutdown()
