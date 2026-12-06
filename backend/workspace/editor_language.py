from __future__ import annotations

import asyncio
import hmac
import json
import os
from typing import Annotated, Any, Callable, Literal

from fastapi import HTTPException
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field
import httpx

from .service import WorkspaceService


class EditorDocument(BaseModel):
    document_id: str = Field(min_length=1)
    model_version: int = Field(ge=1)
    path: str
    content: str
    language: str | None = None


class EditorLanguageRequest(BaseModel):
    window_owner_id: str = Field(min_length=1)
    window_instance_id: str = Field(min_length=1)
    client_id: str = Field(min_length=1)
    snapshot_revision: int = Field(ge=1)
    method: Literal[
        "completion",
        "hover",
        "definition",
        "typeDefinition",
        "implementation",
        "references",
        "documentHighlight",
        "rename",
        "signatureHelp",
        "documentSymbol",
        "workspaceSymbol",
        "formatting",
        "diagnostics",
        "codeAction",
        "codeActionResolve",
        "executeCommand",
        "inlayHint",
        "semanticTokens",
    ]
    documents: list[EditorDocument] = Field(min_length=1, max_length=1000)
    line: int = Field(default=0, ge=0)
    character: int = Field(default=0, ge=0)
    end_line: int | None = Field(default=None, ge=0)
    end_character: int | None = Field(default=None, ge=0)
    diagnostics: list[dict[str, Any]] = Field(default_factory=list)
    only: list[str] | None = None
    trigger_kind: int | None = None
    code_action: dict[str, Any] | None = None
    command: str = ""
    arguments: list[Any] = Field(default_factory=list)
    new_name: str = ""
    query: str = ""
    tab_size: int = Field(default=4, ge=1, le=8)
    insert_spaces: bool = True
    interactive_apply_edit: bool = False


class EditorLanguageApplyEditResultRequest(BaseModel):
    window_owner_id: str = Field(min_length=1)
    window_instance_id: str = Field(min_length=1)
    client_id: str = Field(min_length=1)
    apply_edit_id: str = Field(min_length=1)
    applied: bool
    failure_reason: str | None = None
    documents: list[EditorDocument] = Field(default_factory=list, max_length=1000)


class EditorLanguageLifecycleRequest(BaseModel):
    action: Literal["close", "release"]
    window_owner_id: str = Field(min_length=1)
    window_instance_id: str = Field(min_length=1)
    client_id: str = Field(min_length=1)
    document_ids: list[str] = Field(default_factory=list)


class EditorLanguageWindowReleaseRequest(BaseModel):
    action: Literal["release_window"]
    window_owner_id: str = Field(min_length=1)
    window_instance_id: str = Field(min_length=1)


EditorLanguageLifecycleOperation = Annotated[
    EditorLanguageLifecycleRequest | EditorLanguageWindowReleaseRequest, Field(discriminator="action"),
]


import weakref

_WINDOW_BINDING_CLIENTS: weakref.WeakKeyDictionary[asyncio.AbstractEventLoop, httpx.AsyncClient] = weakref.WeakKeyDictionary()


def _window_binding_http_client() -> httpx.AsyncClient:
    loop = asyncio.get_running_loop()
    client = _WINDOW_BINDING_CLIENTS.get(loop)
    if client is None or client.is_closed:
        client = httpx.AsyncClient(timeout=5, follow_redirects=False, trust_env=False)
        _WINDOW_BINDING_CLIENTS[loop] = client
    return client


async def authenticate_editor_window(
    request: EditorLanguageRequest | EditorLanguageLifecycleOperation | EditorLanguageApplyEditResultRequest,
    *,
    binding_token: str,
    desktop_lifecycle_token: str = "",
):
    from backend.lsp.editor import editor_language_servers

    if isinstance(request, EditorLanguageWindowReleaseRequest) and desktop_lifecycle_token:
        expected = os.environ.get("MINICODE_EMBEDDED_BROWSER_TOKEN", "")
        if expected and hmac.compare_digest(expected, desktop_lifecycle_token):
            return
        raise HTTPException(status_code=403, detail="Invalid native editor lifecycle owner")
    if not binding_token:
        raise HTTPException(status_code=403, detail="Editor window binding is required")
    endpoint = os.environ.get("MINICODE_EMBEDDED_BROWSER_ENDPOINT", "")
    if endpoint:
        client = _window_binding_http_client()
        try:
            response = await client.post(
                endpoint.rstrip("/") + "/v1/window-binding",
                headers={"Authorization": "Bearer " + os.environ.get("MINICODE_EMBEDDED_BROWSER_TOKEN", "")},
                json={"window_instance_id": request.window_instance_id, "window_owner_id": request.window_owner_id,
                      "window_binding_token": binding_token},
            )
        except httpx.RequestError as exc:
            raise HTTPException(status_code=503, detail=f"Native editor window verification failed: {exc}") from exc
        try:
            body = response.json()
        except ValueError:
            body = None
        if response.status_code != 200 or not isinstance(body, dict) or body.get("ok") is not True:
            raise HTTPException(status_code=403, detail="Invalid editor window binding")
    elif not editor_language_servers.bind_browser_window(request.window_instance_id, request.window_owner_id, binding_token):
        raise HTTPException(status_code=403, detail="Invalid editor window binding")


async def editor_language_lifecycle(request: EditorLanguageLifecycleOperation, *, binding_token: str = "", desktop_lifecycle_token: str = ""):
    from backend.lsp.editor import editor_language_servers

    await authenticate_editor_window(request, binding_token=binding_token, desktop_lifecycle_token=desktop_lifecycle_token)
    try:
        if request.action == "release_window":
            await editor_language_servers.release_window(request.window_instance_id)
        elif request.action == "close":
            await editor_language_servers.close_documents(
                window_instance_id=request.window_instance_id, client_id=request.client_id, document_ids=request.document_ids,
            )
        else:
            await editor_language_servers.release_client(window_instance_id=request.window_instance_id, client_id=request.client_id)
    except (RuntimeError, OSError) as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    return {"action": request.action, "window_instance_id": request.window_instance_id}


async def editor_language_apply_edit_result(
    request: EditorLanguageApplyEditResultRequest, *, binding_token: str = ""
) -> dict[str, Any]:
    from backend.lsp.editor import editor_language_servers

    await authenticate_editor_window(request, binding_token=binding_token)
    documents = [
        {
            "document_id": doc.document_id,
            "model_version": doc.model_version,
            "path": doc.path,
            "content": doc.content,
            "language": doc.language,
        }
        for doc in request.documents
    ]
    resolved = editor_language_servers.resolve_apply_edit(
        window_instance_id=request.window_instance_id,
        client_id=request.client_id,
        apply_edit_id=request.apply_edit_id,
        applied=request.applied,
        failure_reason=request.failure_reason,
        documents=documents,
    )
    if not resolved:
        raise HTTPException(
            status_code=404,
            detail="Pending workspace/applyEdit was not found or has already completed.",
        )
    return {"ok": True, "apply_edit_id": request.apply_edit_id}


def _empty_language_result(method: str):
    if method in {
        "diagnostics",
        "completion",
        "references",
        "documentHighlight",
        "typeDefinition",
        "implementation",
        "documentSymbol",
        "workspaceSymbol",
        "formatting",
        "codeAction",
        "inlayHint",
    }:
        return []
    if method == "rename":
        return {}
    return None


_BUILTIN_ALLOWED_LANGUAGES = frozenset(
    {
        "python",
        "yaml",
        "c",
        "cpp",
        "go",
        "rust",
        "typescript",
        "typescriptreact",
        "javascript",
        "javascriptreact",
        "java",
        "kotlin",
        "swift",
        "latex",
    }
)
_TS_JS_LANGUAGES = frozenset({"typescript", "typescriptreact", "javascript", "javascriptreact"})
_SUFFIX_LANGUAGES: dict[str, str] = {
    ".py": "python",
    ".pyi": "python",
    ".yaml": "yaml",
    ".yml": "yaml",
    ".c": "c",
    ".h": "c",
    ".cpp": "cpp",
    ".cc": "cpp",
    ".cxx": "cpp",
    ".hpp": "cpp",
    ".hh": "cpp",
    ".hxx": "cpp",
    ".go": "go",
    ".rs": "rust",
    ".ts": "typescript",
    ".tsx": "typescriptreact",
    ".mts": "typescript",
    ".cts": "typescript",
    ".js": "javascript",
    ".jsx": "javascriptreact",
    ".mjs": "javascript",
    ".cjs": "javascript",
    ".java": "java",
    ".kt": "kotlin",
    ".kts": "kotlin",
    ".swift": "swift",
    ".tex": "latex",
    ".latex": "latex",
}


async def editor_language_status(
    service: WorkspaceService,
    *,
    language: str,
) -> dict[str, Any]:
    from backend.lsp.editor import (
        CUSTOM_LSP_LANGUAGE_RE,
        editor_language_servers,
        load_custom_editor_lsp_servers,
        normalize_editor_server_language,
        resolve_editor_language_server_binary,
    )
    from backend.lsp.executor_editor import configured_executor_language_servers
    from backend.services.code_navigation_settings import check_code_navigation_enabled
    from backend.workspace.executor_editor import ExecutorEditorService

    executor = isinstance(service, ExecutorEditorService)
    root = service.cwd.uri if executor else service.workspace_root_path()
    host_id = (
        str(getattr(getattr(service, "scope", None), "environment_id", "") or "").strip() or "local"
        if executor
        else "local"
    )
    raw_lang = str(language or "").strip().lower()
    if executor:
        custom_servers = await configured_executor_language_servers(service)
    else:
        custom_servers = load_custom_editor_lsp_servers(root)
    allowed_languages = set(_BUILTIN_ALLOWED_LANGUAGES) | set(custom_servers.keys())
    if not raw_lang or not CUSTOM_LSP_LANGUAGE_RE.match(raw_lang) or raw_lang not in allowed_languages:
        return {
            "status": "unsupported",
            "language": raw_lang,
            "reason": "unsupported_language",
            "capabilities": {},
        }
    enabled, disabled_reason = check_code_navigation_enabled(root, raw_lang, host_id=host_id)
    if not enabled:
        return {
            "status": "paused",
            "language": raw_lang,
            "reason": disabled_reason or "global_disabled",
            "capabilities": {},
        }
    if executor:
        running_caps = editor_language_servers.running_capabilities_for(
            workspace_root=root,
            language=raw_lang,
            host_id=host_id,
        )
        return {
            "status": "ready",
            "language": raw_lang,
            "server_id": normalize_editor_server_language(raw_lang),
            "capabilities": running_caps,
        }
    resolved = resolve_editor_language_server_binary(raw_lang, workspace_root=root)
    if not resolved.get("installed"):
        return {
            "status": "unavailable",
            "language": raw_lang,
            "server_id": resolved.get("server_id"),
            "reason": "server_not_installed",
            "capabilities": {},
        }
    running_caps = editor_language_servers.running_capabilities_for(
        workspace_root=root,
        language=raw_lang,
        host_id=host_id,
    )
    return {
        "status": "ready",
        "language": raw_lang,
        "server_id": resolved.get("server_id"),
        "backend_kind": resolved.get("backend_kind", "lsp"),
        "capabilities": running_caps,
    }


async def editor_language_request(
    service: WorkspaceService,
    request: EditorLanguageRequest,
    *,
    binding_token: str,
    apply_edit_handler: Callable[[dict[str, Any]], Any] | None = None,
    _authenticated: bool = False,
):
    from backend.lsp.editor import (
        CUSTOM_LSP_LANGUAGE_RE,
        EditorLanguageStateError,
        EditorLanguageStoppedError,
        EditorLanguageUnavailableError,
        editor_language_servers,
        load_custom_editor_lsp_servers,
    )
    from backend.lsp.executor_editor import configured_executor_language_servers
    from backend.services.code_navigation_settings import check_code_navigation_enabled
    from backend.workspace.executor_editor import ExecutorEditorService

    if not _authenticated:
        await authenticate_editor_window(request, binding_token=binding_token)
    executor = isinstance(service, ExecutorEditorService)
    root = service.cwd.uri if executor else service.workspace_root_path()
    host_id = (
        str(getattr(getattr(service, "scope", None), "environment_id", "") or "").strip() or "local"
        if executor
        else "local"
    )
    if executor:
        custom_servers = await configured_executor_language_servers(service)
    else:
        custom_servers = load_custom_editor_lsp_servers(root)
    allowed_languages = set(_BUILTIN_ALLOWED_LANGUAGES) | set(custom_servers.keys())
    documents = []
    for document in request.documents:
        if executor:
            path = await service.allowed(document.path)
        else:
            path = service.resolve_workspace_path(document.path)
            service.ensure_editor_file_allowed(
                root / service.normalize_workspace_relative(document.path),
                operation="read",
                resolved_path=path,
            )
        explicit_language = str(document.language or "").strip().lower() or None
        suffix_language = _SUFFIX_LANGUAGES.get(path.suffix.lower())
        if explicit_language == "typescript" and suffix_language == "typescriptreact":
            language = "typescriptreact"
        elif explicit_language == "javascript" and suffix_language == "javascriptreact":
            language = "javascriptreact"
        else:
            language = explicit_language or suffix_language
        if language is None or not CUSTOM_LSP_LANGUAGE_RE.match(language) or language not in allowed_languages:
            raise HTTPException(
                status_code=422,
                detail="语言服务只接受受支持的内置语言（TypeScript/JavaScript/Python/YAML/C/C++/Go/Rust/Java/Kotlin/Swift/LaTeX）或已配置 lsp.servers 的文档。",
            )
        documents.append({"path": path.uri if executor else str(path), "content": document.content, "language": language,
                          "document_id": document.document_id, "model_version": document.model_version})
    path = service.resolve_workspace_path(request.documents[0].path)
    language = documents[0]["language"]
    enabled, disabled_reason = check_code_navigation_enabled(root, language, host_id=host_id)
    if not enabled:
        payload = {
            "result": _empty_language_result(request.method),
            "capabilities": {},
            "snapshot_revision": request.snapshot_revision,
            "disabled": True,
            "disabled_reason": disabled_reason,
            "status": "paused",
        }
        return {**payload, **service.identity(path)} if executor else payload
    documents = [
        doc
        for doc in documents
        if doc["language"] == language
        or (language in {"c", "cpp"} and doc["language"] in {"c", "cpp"})
        or (language in _TS_JS_LANGUAGES and doc["language"] in _TS_JS_LANGUAGES)
    ]
    if request.method == "codeAction":
        end_line = request.line if request.end_line is None else request.end_line
        end_character = request.character if request.end_character is None else request.end_character
        context_payload: dict[str, Any] = {"diagnostics": request.diagnostics}
        if request.only:
            context_payload["only"] = request.only
        if request.trigger_kind is not None:
            context_payload["triggerKind"] = request.trigger_kind
        params = {
            "textDocument": {"uri": path.uri if executor else path.as_uri()},
            "range": {
                "start": {"line": request.line, "character": request.character},
                "end": {"line": end_line, "character": end_character},
            },
            "context": context_payload,
        }
    elif request.method == "codeActionResolve":
        if not isinstance(request.code_action, dict):
            raise HTTPException(status_code=422, detail="codeActionResolve 需要提供有效的 code_action 对象。")
        params = dict(request.code_action)
    elif request.method == "executeCommand":
        if not request.command.strip():
            raise HTTPException(status_code=422, detail="executeCommand 需要提供非空的 command 名称。")
        params = {"command": request.command, "arguments": list(request.arguments)}
    elif request.method == "semanticTokens":
        params = {"textDocument": {"uri": path.uri if executor else path.as_uri()}}
    elif request.method == "workspaceSymbol":
        params = {"query": request.query}
    elif request.method == "inlayHint":
        end_line = request.line if request.end_line is None else request.end_line
        end_character = request.character if request.end_character is None else request.end_character
        params = {
            "textDocument": {"uri": path.uri if executor else path.as_uri()},
            "range": {
                "start": {"line": request.line, "character": request.character},
                "end": {"line": end_line, "character": end_character},
            },
        }
    else:
        params = {
            "textDocument": {"uri": path.uri if executor else path.as_uri()},
            "position": {"line": request.line, "character": request.character},
        }
        if request.method == "references":
            params["context"] = {"includeDeclaration": True}
        elif request.method == "rename":
            params["newName"] = request.new_name
        elif request.method == "formatting":
            params["options"] = {
                "tabSize": request.tab_size,
                "insertSpaces": request.insert_spaces,
            }
    try:
        options = {}
        if executor:
            from backend.lsp.executor_editor import target_language_server
            options = {"executor": service, "server_spec": await target_language_server(service, language)}
        result = await editor_language_servers.request(
            root, language, request.method, documents, params,
            window_instance_id=request.window_instance_id, client_id=request.client_id, snapshot_revision=request.snapshot_revision,
            check_enabled=lambda: check_code_navigation_enabled(root, language, host_id=host_id),
            apply_edit_handler=apply_edit_handler,
            **options,
        )
        return {**result, **service.identity(path)} if executor else result
    except EditorLanguageStateError as exc:
        raise HTTPException(status_code=409, detail={"code": "editor.document_stale", "message": str(exc)}) from exc
    except EditorLanguageStoppedError as exc:
        if exc.reason in {"global_disabled", "project_disabled", "language_disabled"}:
            payload = {
                "result": _empty_language_result(request.method),
                "capabilities": {},
                "snapshot_revision": request.snapshot_revision,
                "disabled": True,
                "disabled_reason": exc.reason,
                "cancelled": True,
                "status": "paused",
            }
        else:
            payload = {
                "result": _empty_language_result(request.method),
                "capabilities": {},
                "snapshot_revision": request.snapshot_revision,
                "cancelled": True,
                "cancelled_reason": exc.reason,
                "status": "cancelled",
            }
        return {**payload, **service.identity(path)} if executor else payload
    except TimeoutError as exc:
        raise HTTPException(
            status_code=504,
            detail={
                "code": "editor.language_timeout",
                "status": "timeout",
                "message": str(exc) or "语言服务响应超时，请重试。",
            },
        ) from exc
    except EditorLanguageUnavailableError as exc:
        raise HTTPException(
            status_code=503,
            detail={
                "code": "editor.language_unavailable",
                "status": "unavailable",
                "message": str(exc) or "语言服务不可用。",
            },
        ) from exc
    except RuntimeError as exc:
        raise HTTPException(
            status_code=503, detail=str(exc) or "语言服务未及时返回诊断，请重试。"
        ) from exc


async def editor_language_http_request(http_request, service, request, *, binding_token):
    """Renderer cancellation reaches the original LSP request, including startup."""
    accept_header = str(http_request.headers.get("accept", "")).lower() if hasattr(http_request, "headers") else ""
    wants_stream = request.method == "executeCommand" and (
        request.interactive_apply_edit or "application/x-ndjson" in accept_header
    )
    if wants_stream:
        from backend.lsp.editor import editor_language_servers

        await authenticate_editor_window(request, binding_token=binding_token)
        if not request.command.strip():
            raise HTTPException(status_code=422, detail="executeCommand 需要提供非空的 command 名称。")

        async def stream():
            events: asyncio.Queue[dict[str, Any] | None] = asyncio.Queue()
            active_edit_ids: set[str] = set()

            async def _interactive_apply_edit(payload: dict[str, Any]) -> dict[str, Any]:
                apply_edit_id, future = editor_language_servers.register_apply_edit(
                    window_instance_id=request.window_instance_id,
                    client_id=request.client_id,
                )
                active_edit_ids.add(apply_edit_id)
                await events.put(
                    {
                        "type": "apply_edit",
                        "apply_edit_id": apply_edit_id,
                        **payload,
                    }
                )
                try:
                    return await future
                finally:
                    active_edit_ids.discard(apply_edit_id)
                    editor_language_servers._pending_apply_edits.pop(apply_edit_id, None)

            async def _run_operation() -> None:
                try:
                    payload = await editor_language_request(
                        service,
                        request,
                        binding_token=binding_token,
                        apply_edit_handler=_interactive_apply_edit,
                        _authenticated=True,
                    )
                    await events.put({"type": "result", "payload": payload})
                except HTTPException as exc:
                    await events.put({"type": "error", "status_code": exc.status_code, "detail": exc.detail})
                except asyncio.CancelledError:
                    raise
                except Exception as exc:
                    await events.put(
                        {
                            "type": "error",
                            "status_code": 503,
                            "detail": str(exc) or "语言服务未及时返回结果，请重试。",
                        }
                    )
                finally:
                    await events.put(None)

            operation = asyncio.create_task(_run_operation())
            try:
                while True:
                    event = await events.get()
                    if event is None:
                        break
                    yield json.dumps(event, ensure_ascii=False) + "\n"
            finally:
                for edit_id in list(active_edit_ids):
                    editor_language_servers.cancel_apply_edit(
                        edit_id, "Client cancelled workspace edit"
                    )
                active_edit_ids.clear()
                if not operation.done():
                    operation.cancel()
                    try:
                        await operation
                    except asyncio.CancelledError:
                        pass

        return StreamingResponse(
            stream(),
            media_type="application/x-ndjson",
            headers={"Cache-Control": "no-cache"},
        )

    async def disconnected():
        while True:
            if (await http_request.receive())["type"] == "http.disconnect":
                return

    operation = asyncio.create_task(editor_language_request(service, request, binding_token=binding_token))
    disconnect = asyncio.create_task(disconnected())
    try:
        done, _ = await asyncio.wait({operation, disconnect}, return_when=asyncio.FIRST_COMPLETED)
        if operation in done:
            return await operation
        operation.cancel()
        try:
            await operation
        except asyncio.CancelledError:
            pass
        raise HTTPException(499, "Editor language request cancelled because the client disconnected.")
    finally:
        disconnect.cancel()
        await asyncio.gather(disconnect, return_exceptions=True)
        if not operation.done():
            operation.cancel()
            try:
                await operation
            except asyncio.CancelledError:
                pass
