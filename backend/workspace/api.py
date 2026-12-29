from __future__ import annotations

from backend.async_cleanup import to_thread_cancel_safe

import asyncio
import base64
from contextlib import aclosing, asynccontextmanager, suppress
import json
from pathlib import Path
from typing import Any, Literal

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Request
from fastapi.responses import FileResponse, Response, StreamingResponse
from pydantic import BaseModel, Field
from starlette.concurrency import run_in_threadpool

from .models import (
    WorkspaceDeleteResponse,
    WorkspaceDirectoryCreateRequest,
    WorkspaceFileResponse,
    WorkspaceFileCompareWriteRequest,
    WorkspaceSearchResponse,
    WorkspaceGitWorktreeRemoveResponse,
    WorkspaceGitWorktreeResponse,
    WorkspaceGitWorktreeSwitchRequest,
    WorkspaceGitWorktreeSnapshotsResponse,
    WorkspaceGitWorktreeRestoreRequest,
    WorkspaceGitWorktreeRestoreResponse,
    WorkspaceFileUpdateRequest,
    WorkspacePathCopyRequest,
    WorkspacePathRenameRequest,
    WorkspacePathResponse,
    WorkspaceProjectIndexResponse,
    WorkspaceTreeResponse,
    ProjectImportRequest,
    ProjectImportResponse,
)
from backend.services.workspace_api_service import (
    import_project_payload,
    is_path_within,
    list_recent_projects_payload,
    remove_recent_project_payload,
    remove_workspace_git_worktree_payload,
    resolve_workspace_git_root,
    restore_workspace_git_worktree_snapshot_payload,
    switch_workspace_git_worktree_payload,
    validate_project_path_payload,
    workspace_git_diff_payload,
    workspace_search_payload,
    workspace_git_status_payload,
    workspace_git_worktree_payload,
    workspace_git_worktree_snapshots_payload,
)
from .service import WorkspaceService
from .executor_editor import ExecutorEditorService
from .text_search import WorkspaceTextSearchRequest, search_workspace_text
from .file_content_search import WorkspaceFileContentSearchRequest, file_search_directory, resolve_file_search_roots, stream_file_content_search
from .file_search_ripgrep import RemoteRipgrep
from .editor_language import (
    EditorLanguageApplyEditResultRequest,
    EditorLanguageLifecycleOperation,
    EditorLanguageRequest,
    editor_language_apply_edit_result,
    editor_language_lifecycle,
    editor_language_request,
    editor_language_status,
)
from .editor_ai import (
    EditorCompletionRequest,
    EditorNextEditRequest,
    editor_completion_response,
    editor_next_edit_response,
)
from .delivery import GitDeliveryRequest, git_delivery_action, git_delivery_status
from .git_message_generation import GitMessageRequest, generate_git_message
from .environment_setup import EnvironmentSetupRequest, environment_setup_response, environment_setup_status


class WorkspaceTestRunRequest(BaseModel):
    workspace_root: str = Field(..., min_length=1)
    framework: Literal["pytest", "vitest"]
    path: str = Field(..., min_length=1)
    case_name: str | None = None
    timeout_seconds: float = Field(default=60.0, ge=1.0, le=180.0)


class WorkspaceDebugLaunchRequest(BaseModel):
    workspace_root: str = Field(..., min_length=1)
    program: str = Field(..., min_length=1)
    args: list[str] = Field(default_factory=list)
    breakpoints: dict[str, list[int]] = Field(default_factory=dict)
    conditions: dict[str, dict[int, str]] = Field(default_factory=dict)
    stop_on_entry: bool = False


class WorkspaceDebugBreakpointsRequest(BaseModel):
    path: str = Field(..., min_length=1)
    lines: list[int] = Field(default_factory=list)
    conditions: dict[int, str] = Field(default_factory=dict)


class WorkspaceDebugActionRequest(BaseModel):
    action: Literal["continue", "next", "stepIn", "stepOut", "terminate"]


class WorkspaceDebugEvaluateRequest(BaseModel):
    expression: str = Field(..., min_length=1, max_length=1000)
    frame_id: int | None = None


class WorkspaceLatexCompileRequest(BaseModel):
    path: str = Field(..., min_length=1)


class WorkspacePullRequestCreateRequest(BaseModel):
    title: str = Field(..., min_length=1)
    body: str = ""
    base: str | None = None
    head: str | None = None
    draft: bool = False
    reviewers: list[str] = Field(default_factory=list)
    labels: list[str] = Field(default_factory=list)


class WorkspacePullRequestMergeRequest(BaseModel):
    method: Literal["merge", "squash", "rebase"] = "merge"
    head_sha: str | None = None
    commit_title: str | None = None


class WorkspacePullRequestAutoMergeRequest(BaseModel):
    enabled: bool
    method: Literal["merge", "squash", "rebase"] = "merge"


class WorkspacePullRequestReviewRequest(BaseModel):
    event: Literal["APPROVE", "REQUEST_CHANGES", "COMMENT"]
    body: str = ""
    head_sha: str | None = None
    comments: list[dict[str, Any]] = Field(default_factory=list)


class WorkspacePullRequestStateRequest(BaseModel):
    action: Literal["ready", "draft", "close", "reopen"]


class WorkspacePullRequestDescriptionRequest(BaseModel):
    body: str
    title: str | None = None


class WorkspacePullRequestLabelsRequest(BaseModel):
    add: list[str] = Field(default_factory=list)
    remove: list[str] = Field(default_factory=list)


class WorkspacePullRequestReviewersRequest(BaseModel):
    add: list[str] = Field(default_factory=list)
    remove: list[str] = Field(default_factory=list)


class WorkspacePullRequestCommentRequest(BaseModel):
    body: str = Field(..., min_length=1)
    path: str | None = None
    line: int | None = None
    inReplyTo: str | None = None
    in_reply_to: str | None = None


class WorkspacePullRequestResolveThreadRequest(BaseModel):
    resolved: bool = True


class WorkspaceGitLabMergeRequest(BaseModel):
    method: Literal["merge", "squash", "rebase"] = "merge"
    auto_merge: bool = False
    commit_title: str | None = None


def _local_compare_write_receipt(file: WorkspaceFileResponse, workspace_root: str, path: str) -> WorkspaceFileResponse:
    """Keep a local alias only when it still names the admitted root and saved file."""
    root = Path(workspace_root)
    relative = Path(WorkspaceService.normalize_workspace_relative(path))
    if not root.is_absolute() or relative.is_absolute() or ".." in relative.parts or path.startswith("file:"):
        return file
    try:
        if root.resolve(strict=True) != Path(file.workspace_root):
            return file
        # The executor already reports its admitted lexical name. WorkspaceService
        # writes to the resolved target and reports its canonical relative path.
        if relative.as_posix() != file.path and (root / relative).resolve(strict=True) != Path(file.workspace_root) / file.path:
            return file
    except (OSError, RuntimeError):
        return file
    return file.model_copy(update={"workspace_root": workspace_root, "path": relative.as_posix(), "name": relative.name})


def create_workspace_router() -> APIRouter:
    remote_ripgrep = RemoteRipgrep()
    @asynccontextmanager
    async def lifespan(_app):
        try:
            yield
        finally:
            await remote_ripgrep.aclose()
            from .dap_debugger import get_dap_session_manager

            await get_dap_session_manager().aclose_all()
    router = APIRouter(prefix="/api/workspace", tags=["workspace"], lifespan=lifespan)

    def _service(workspace_root: str) -> WorkspaceService:
        from backend.workspace.trust import is_workspace_trusted

        value = str(workspace_root or "").strip()
        if not value:
            raise HTTPException(status_code=422, detail="workspace_root is required")
        root = Path(value).expanduser().resolve()
        if not root.is_dir():
            raise HTTPException(status_code=409, detail="Workspace folder does not exist.")
        if not is_workspace_trusted(root):
            raise HTTPException(status_code=403, detail="Workspace folder is not trusted.")
        return WorkspaceService(get_workspace_root=lambda: root)

    def _resolve_git_root(path: str, workspace_root: str) -> tuple[Path, Path]:
        """git 端点优先使用调用方显式传入的目录，避免全局工作区切换的竞态。"""
        service = _service(workspace_root)
        owner_root = service.workspace_root_path()
        root = resolve_workspace_git_root(path, owner_root)
        if root != owner_root:
            _service(str(root))
        return root, owner_root

    def _editor_file_api(request: Request) -> bool:
        return (request.method == "GET" and request.url.path.endswith("/file")
            or request.method == "PUT" and request.url.path.endswith("/file/compare-write"))

    async def _editor_file_service(request: Request, service, value: str):
        from backend.api import _state
        from .executor_paths import ExecutorPath
        session_id = request.query_params.get("session_id")
        if not session_id or isinstance(service, ExecutorEditorService) and service.context.turn_environment.is_remote:
            return service
        root = request.query_params["workspace_root"]
        if root.startswith("file:"):
            return service
        session = _state.ws_manager.get_session(session_id)
        workspace = Path(root).expanduser().resolve()
        if isinstance(service, ExecutorEditorService) and Path(service.workspace_root_value).resolve() != workspace:
            return service
        platform_os = service.scope.platform_os if isinstance(service, ExecutorEditorService) else None
        target = ExecutorPath.resolve(value, cwd_uri=workspace.as_uri(), platform_os=platform_os).to_local_path().resolve()
        registered = session.editor_config_files.get((str(workspace), str(target)))
        if registered is not None:
            service.register_editor_file(Path(registered))
        elif not request.query_params.get("conversation_id"):
            raise HTTPException(403, "This file is not registered in this editor workspace.")
        elif not isinstance(service, ExecutorEditorService):
            _service(str(workspace))
        return service

    async def _request_service(request: Request):
        from backend.api import _state
        from backend.environments.errors import ExecutorError, ExecutorRpcError
        from backend.sandbox.runner import SandboxUnavailableError
        from backend.services.workspace_api_service import capture_workspace_execution, workspace_owner_key
        from backend.workspace.executor_editor import ExecutorEditorService
        from backend.workspace.executor_paths import ExecutorPath
        from backend.workspace.trust import is_workspace_trusted

        params = request.query_params
        session_id, conversation_id = params.get("session_id", ""), params.get("conversation_id", "")
        root = params.get("workspace_root") or params.get("execution_cwd", "")
        method = request.url.path.rsplit("/", 1)[-1]
        browser = method.startswith("browser-")
        browser_root = params.get("browser_root") if request.method == "GET" and method in {
            "browser-tree", "browser-file", "browser-search", "browser-preview", "browser-raw"} else None
        if not session_id and not conversation_id:
            configured = _state.bootstrap.environment_manager if _state.bootstrap is not None else None
            if root.startswith("file:") or params.get("environment_id") or configured is not None and configured.default_environment_id != "local":
                raise HTTPException(409, "A connected session and conversation owner are required for executor workspace access.")
            yield _service(root)
            return
        if not session_id:
            raise HTTPException(422, "session_id and conversation_id are required together.")
        session = _state.ws_manager.get_session(session_id)
        if session is None:
            raise HTTPException(404, "Session is not connected.")
        if not conversation_id:
            if not _editor_file_api(request):
                raise HTTPException(422, "session_id and conversation_id are required together.")
            if root.startswith("file:") or params.get("environment_id"):
                raise HTTPException(409, "A conversation owner is required for executor workspace access.")
            yield WorkspaceService(get_workspace_root=lambda: Path(root).expanduser().resolve())
            return
        if conversation_id != session.active_conversation_id:
            raise HTTPException(409, "Workspace conversation owner is stale.")
        conversation = await asyncio.to_thread(session.conversation_repo.get_conversation_summary, conversation_id)
        if conversation is None or conversation.archived:
            raise HTTPException(404, "The target conversation is not available.")
        bound = conversation.execution_cwd or conversation.worktree_path or conversation.workspace_root

        async def recheck_owner():
            # Trust, environment selection and configuration are asynchronous.
            # A thread can be archived, rebound or restricted without changing
            # its ID. Re-read just its summary at the point of admission.
            current = await asyncio.to_thread(session.conversation_repo.get_conversation_summary, conversation_id)
            if _state.ws_manager.get_session(session_id) is not session or session.active_conversation_id != conversation_id:
                raise HTTPException(409, "Workspace conversation owner is stale.")
            if current is None or current.archived:
                raise HTTPException(404, "The target conversation is not available.")
            if workspace_owner_key(current) != workspace_owner_key(conversation):
                raise HTTPException(409, "Workspace conversation owner is stale.")

        try:
            async with capture_workspace_execution(
                session, conversation_id, environment_id=params.get("environment_id"), conversation_summary=conversation,
            ) as context:
                if context is None:
                    if root.startswith("file:"):
                        raise HTTPException(409, "No usable execution environment is attached to this workspace URI.")
                    if browser:
                        service = _browser_service(session_id, conversation_id, root, browser_root)
                    else:
                        local_root = Path(root).expanduser().resolve()
                        if not bound or bound.startswith("file:") or Path(bound).expanduser().resolve() != local_root:
                            raise HTTPException(409, "Workspace execution owner is stale.")
                        service = (WorkspaceService(get_workspace_root=lambda: local_root) if _editor_file_api(request)
                                   else await to_thread_cancel_safe(_service, str(local_root)))
                    await recheck_owner()
                    yield service
                    return
                scope = context.permission.environment_scope
                bound_matches = (ExecutorPath.parse(root) == ExecutorPath.parse(scope.cwd_uri) if root.startswith("file:")
                    else bool(bound) and not bound.startswith("file:") and Path(root).expanduser().resolve() == Path(bound).expanduser().resolve())
                if not bound_matches:
                    raise HTTPException(409, "Workspace execution owner is stale.")
                editor_root = None
                if browser_root is not None:
                    editor_root = ExecutorPath.resolve(browser_root, cwd_uri=scope.cwd_uri,
                        platform_os=scope.platform_os, user_home_uri=scope.user_home_uri)
                if context.turn_environment.is_remote:
                    # A local conversation can attach an independent executor.
                    # Recheck its native owner even for requests using the peer's
                    # URI. Never resolve the peer's own URI on this machine.
                    local_root = Path(bound) if bound and not bound.startswith("file:") else None
                else:
                    local_root = ExecutorPath.parse(scope.cwd_uri).to_local_path()
                    # A local alias of the captured cwd must use that same cwd for
                    # canonical containment checks. Keep independent browser roots.
                    if (editor_root is not None and browser_root == root and editor_root.to_local_path() != local_root
                            and await to_thread_cancel_safe(editor_root.to_local_path().resolve) == local_root):
                        editor_root = ExecutorPath.parse(scope.cwd_uri)
                if local_root is not None and not await to_thread_cancel_safe(is_workspace_trusted, local_root):
                    raise HTTPException(403, "Workspace folder is not trusted.")
                if (not context.turn_environment.is_remote and editor_root is None and browser
                        and not conversation.workspace_root and not conversation.worktree_path and conversation.projectless_browser_root):
                    editor_root = ExecutorPath.parse(_browser_service(session_id, conversation_id, root).workspace_root_path().as_uri())
                application_config = session.config
                if request.url.path in {"/api/workspace/inline-completion", "/api/workspace/next-edit"}:
                    from backend.config import load_config
                    workspace_root = session.session_lifecycle.workspace_root_for_conversation(conversation)
                    application_config = await to_thread_cancel_safe(load_config, cwd=workspace_root)
                await recheck_owner()
                service = ExecutorEditorService(context, application_config=application_config, editor_root=editor_root)
                try:
                    yield service
                except SandboxUnavailableError as error:
                    raise HTTPException(503, {"code": "sandbox_unavailable", "message": str(error),
                        "environment_id": context.environment_id}) from error
                finally:
                    await service.aclose()
        except ExecutorRpcError as error:
            raise HTTPException(404 if error.code == -32004 else 502, {"message": str(error), "executor_code": error.code}) from error
        except ExecutorError as error:
            raise HTTPException(503, str(error)) from error
        except PermissionError as error:
            raise HTTPException(403, str(error)) from error
        except (FileNotFoundError, IsADirectoryError) as error:
            raise HTTPException(404, str(error)) from error
        except ValueError as error:
            raise HTTPException(409, str(error)) from error

    async def _call(service, method, *args, **kwargs):
        from backend.workspace.executor_editor import ExecutorEditorService
        if isinstance(service, ExecutorEditorService):
            return await getattr(service, method)(*args, **kwargs)
        return await to_thread_cancel_safe(getattr(service, method), *args, **kwargs)

    def _local_service(service):
        from backend.workspace.executor_editor import ExecutorEditorService
        if isinstance(service, ExecutorEditorService):
            if service.context.turn_environment.is_remote:
                raise HTTPException(503, "This operation requires a service configured on the selected executor.")
            return WorkspaceService(get_workspace_root=lambda: service.cwd.to_local_path())
        return service

    @router.get("/tree", response_model=WorkspaceTreeResponse)
    async def workspace_tree_api(
        path: str = Query(".", min_length=1),
        workspace_root: str = Query(..., min_length=1),
        service=Depends(_request_service),
    ) -> WorkspaceTreeResponse:
        # Directory walks stay off the event loop (cc refreshes file
        # suggestions in the background; to_thread is the minimal equivalent).
        return await _call(service, "list_tree", path.strip() or ".")

    def _browser_service(session_id: str, conversation_id: str, execution_cwd: str, selected_root: str | None = None) -> WorkspaceService:
        from backend.api import _state

        session = _state.ws_manager.get_session(session_id)
        if session is None:
            raise HTTPException(status_code=404, detail="Session is not connected.")
        if conversation_id != session.active_conversation_id:
            raise HTTPException(status_code=409, detail="File browser conversation owner is stale.")
        conversation = session.conversation_repo.get_conversation_summary(conversation_id)
        if conversation is None or conversation.archived:
            raise HTTPException(status_code=404, detail="The target conversation is not available.")
        if not conversation.execution_cwd:
            raise HTTPException(status_code=409, detail="The conversation has no fixed execution owner.")
        actual_directory = Path(conversation.execution_cwd).expanduser().resolve()
        if actual_directory != Path(execution_cwd).expanduser().resolve():
            raise HTTPException(status_code=409, detail="File browser execution owner is stale.")
        execution_service = _service(str(actual_directory))
        if selected_root is not None:
            from .executor_paths import ExecutorPath
            selected = ExecutorPath.resolve(selected_root, cwd_uri=actual_directory.as_uri(), platform_os=None).to_local_path()
            declared = conversation.projectless_browser_root if not conversation.workspace_root and not conversation.worktree_path else None
            if declared and selected.resolve() == Path(declared).expanduser().resolve():
                return WorkspaceService(get_workspace_root=lambda: selected)
            return _service(str(selected))
        if conversation.workspace_root or conversation.worktree_path or not conversation.projectless_browser_root:
            return execution_service
        browser_root = Path(conversation.projectless_browser_root).expanduser().resolve()
        return WorkspaceService(get_workspace_root=lambda: browser_root)

    @router.get("/browser-tree", response_model=WorkspaceTreeResponse)
    async def projectless_browser_tree_api(
        session_id: str = Query(..., min_length=1),
        conversation_id: str = Query(..., min_length=1),
        execution_cwd: str = Query(..., min_length=1),
        path: str = Query(".", min_length=1),
        service=Depends(_request_service),
    ) -> WorkspaceTreeResponse:
        return await _call(service, "list_tree", path.strip() or ".")

    @router.get("/browser-file", response_model=WorkspaceFileResponse)
    async def projectless_browser_file_api(
        session_id: str = Query(..., min_length=1),
        conversation_id: str = Query(..., min_length=1),
        execution_cwd: str = Query(..., min_length=1),
        path: str = Query(..., min_length=1),
        encoding: str | None = Query(None),
        service=Depends(_request_service),
    ) -> WorkspaceFileResponse:
        return await _call(service, "read_file", path, **({"encoding": encoding} if encoding is not None else {}))

    @router.get("/browser-search", response_model=WorkspaceSearchResponse)
    async def browser_search_api(
        session_id: str = Query(..., min_length=1),
        conversation_id: str = Query(..., min_length=1),
        execution_cwd: str = Query(..., min_length=1),
        query: str = Query(..., min_length=1),
        limit: int = Query(100, ge=1, le=100),
        service=Depends(_request_service),
    ) -> WorkspaceSearchResponse:
        if isinstance(service, ExecutorEditorService):
            return WorkspaceSearchResponse(**(await service.search(query, limit=limit, kind="file")))
        payload = await asyncio.to_thread(workspace_search_payload, root=service.workspace_root_path(),
            query=query, limit=limit, include_tests=True, kind="file")
        return WorkspaceSearchResponse(**payload)

    @router.get("/browser-preview")
    async def projectless_browser_preview_api(
        session_id: str = Query(..., min_length=1),
        conversation_id: str = Query(..., min_length=1),
        execution_cwd: str = Query(..., min_length=1),
        path: str = Query(..., min_length=1),
        service=Depends(_request_service),
    ) -> dict[str, object]:
        return await _call(service, "preview_file", path)

    @router.get("/browser-raw")
    async def projectless_browser_raw_api(
        session_id: str = Query(..., min_length=1),
        conversation_id: str = Query(..., min_length=1),
        execution_cwd: str = Query(..., min_length=1),
        path: str = Query(..., min_length=1),
        raw_token: str | None = Query(None),
        service=Depends(_request_service),
    ) -> FileResponse:
        _ = raw_token
        return await _call(service, "raw_file_response", path)

    @router.get("/search", response_model=WorkspaceSearchResponse)
    async def workspace_search_api(
        http_request: Request,
        query: str = Query(..., min_length=1),
        limit: int = Query(20, ge=1, le=100),
        include_tests: bool = Query(True),
        kind: str = Query("file", pattern="^(file|folder|all)$"),
        workspace_root: str = Query(..., min_length=1),
        service=Depends(_request_service),
    ) -> WorkspaceSearchResponse:
        if isinstance(service, ExecutorEditorService):
            operation = service.search(query, limit=limit, include_tests=include_tests, kind=kind)
            if service.context.turn_environment.is_remote:
                payload = await operation
            else:
                from .executor_commands import workbench_http_request
                payload = await workbench_http_request(http_request, operation)
            return WorkspaceSearchResponse(**payload)
        try:
            payload = await asyncio.to_thread(
                workspace_search_payload,
                root=service.workspace_root_path(),
                query=query,
                limit=limit,
                include_tests=include_tests,
                kind=kind,
            )
        except OSError as exc:
            raise HTTPException(status_code=500, detail=f"Workspace search failed: {exc}") from exc
        return WorkspaceSearchResponse(**payload)

    @router.post("/search-content")
    @router.post("/browser-search-content")
    async def workspace_text_search_api(
        request: WorkspaceTextSearchRequest,
        http_request: Request,
        workspace_root: str = Query(..., min_length=1),
        path: str = Query(""),
        service=Depends(_request_service),
    ) -> dict:
        if isinstance(service, ExecutorEditorService):
            from .executor_commands import workbench_http_request
            if path:
                service.cwd = await service.allowed(path)
            return await workbench_http_request(http_request, service.search_content(request))
        if path:
            service = _service(str(service.resolve_workspace_path(path)))
        return await asyncio.to_thread(search_workspace_text, service, request)

    @router.post("/file-content-search")
    @router.post("/browser-file-content-search")
    async def workspace_file_content_search_api(
        request: WorkspaceFileContentSearchRequest,
        workspace_root: str = Query(..., min_length=1),
        service=Depends(_request_service),
    ) -> StreamingResponse:
        roots = await resolve_file_search_roots(service, request.roots)
        async def events():
            async with aclosing(stream_file_content_search(service, request, roots, remote_ripgrep)) as search:
                async for event in search:
                    yield json.dumps(event, ensure_ascii=False, separators=(",", ":")) + "\n"
        return StreamingResponse(events(), media_type="application/x-ndjson", headers={"Cache-Control": "no-cache"})

    @router.get("/file-search-directory")
    @router.get("/browser-file-search-directory")
    async def workspace_file_search_directory_api(
        workspace_root: str = Query(..., min_length=1),
        path: str = Query(..., min_length=1),
        service=Depends(_request_service),
    ) -> dict:
        return await file_search_directory(service, path)

    @router.post("/language", response_model=None)
    async def workspace_language_api(
        request: EditorLanguageRequest,
        http_request: Request,
        workspace_root: str = Query(..., min_length=1),
        window_binding_token: str = Header(default="", alias="x-minicode-window-binding-token"),
        service=Depends(_request_service),
    ) -> Any:
        from .editor_language import editor_language_http_request
        target = service if isinstance(service, ExecutorEditorService) and service.context.turn_environment.is_remote else _local_service(service)
        return await editor_language_http_request(http_request, target, request, binding_token=window_binding_token)

    @router.get("/tests")
    async def workspace_tests_api(
        workspace_root: str = Query(..., min_length=1),
        service=Depends(_request_service),
    ) -> dict[str, Any]:
        if isinstance(service, ExecutorEditorService) and service.context.turn_environment.is_remote:
            raise HTTPException(status_code=501, detail="Remote workspace test discovery is unavailable.")
        from .test_discovery import discover_workspace_tests

        return await asyncio.to_thread(discover_workspace_tests, _local_service(service).workspace_root_path())

    @router.post("/tests/run")
    async def workspace_tests_run_api(
        request: WorkspaceTestRunRequest,
        workspace_root: str = Query(..., min_length=1),
        service=Depends(_request_service),
    ) -> dict[str, Any]:
        del workspace_root
        if isinstance(service, ExecutorEditorService) and service.context.turn_environment.is_remote:
            raise HTTPException(status_code=501, detail="Remote workspace test execution is unavailable.")
        from .test_discovery import run_workspace_test

        try:
            return await asyncio.to_thread(
                run_workspace_test,
                _local_service(service).workspace_root_path(),
                framework=request.framework,
                relative_path=request.path,
                case_name=request.case_name,
                timeout_seconds=request.timeout_seconds,
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @router.get("/semantic-search")
    async def workspace_semantic_search_api(
        workspace_root: str = Query(..., min_length=1),
        query: str = Query(default=""),
        limit: int = Query(default=8, ge=1, le=20),
        service=Depends(_request_service),
    ) -> dict[str, Any]:
        if isinstance(service, ExecutorEditorService) and service.context.turn_environment.is_remote:
            raise HTTPException(status_code=501, detail="Remote workspace semantic search is unavailable.")
        from .semantic_index import search_workspace_semantic

        return await asyncio.to_thread(
            search_workspace_semantic,
            _local_service(service).workspace_root_path(),
            query,
            limit=limit,
        )

    @router.post("/debug/launch")
    async def workspace_debug_launch_api(
        request: WorkspaceDebugLaunchRequest,
        workspace_root: str = Query(..., min_length=1),
        service=Depends(_request_service),
    ) -> dict[str, Any]:
        del workspace_root
        if isinstance(service, ExecutorEditorService) and service.context.turn_environment.is_remote:
            raise HTTPException(status_code=501, detail="Remote workspace DAP debugging is unavailable.")
        from .dap_debugger import get_dap_session_manager

        try:
            return await get_dap_session_manager().launch_session(
                _local_service(service).workspace_root_path(),
                program=request.program,
                args=request.args,
                breakpoints=request.breakpoints,
                conditions=request.conditions,
                stop_on_entry=request.stop_on_entry,
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except RuntimeError as exc:
            raise HTTPException(status_code=500, detail=str(exc)) from exc

    def _owned_dap_session(session_id: str, service: Any):
        local_root = _local_service(service).workspace_root_path()
        from .dap_debugger import get_dap_session_manager

        try:
            return get_dap_session_manager().get_for_workspace(session_id, local_root)
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except PermissionError as exc:
            raise HTTPException(status_code=403, detail=str(exc)) from exc

    @router.get("/debug/sessions/{session_id}")
    async def workspace_debug_session_api(
        session_id: str,
        workspace_root: str = Query(..., min_length=1),
        service=Depends(_request_service),
    ) -> dict[str, Any]:
        del workspace_root
        if isinstance(service, ExecutorEditorService) and service.context.turn_environment.is_remote:
            raise HTTPException(status_code=501, detail="Remote workspace DAP debugging is unavailable.")
        return _owned_dap_session(session_id, service).snapshot()

    @router.post("/debug/sessions/{session_id}/breakpoints")
    async def workspace_debug_breakpoints_api(
        session_id: str,
        request: WorkspaceDebugBreakpointsRequest,
        workspace_root: str = Query(..., min_length=1),
        service=Depends(_request_service),
    ) -> dict[str, Any]:
        del workspace_root
        if isinstance(service, ExecutorEditorService) and service.context.turn_environment.is_remote:
            raise HTTPException(status_code=501, detail="Remote workspace DAP debugging is unavailable.")
        session = _owned_dap_session(session_id, service)
        try:
            bps = await session.set_breakpoints(
                request.path,
                request.lines,
                conditions=request.conditions,
            )
            return {"breakpoints": bps, "session": session.snapshot()}
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @router.post("/debug/sessions/{session_id}/action")
    async def workspace_debug_action_api(
        session_id: str,
        request: WorkspaceDebugActionRequest,
        workspace_root: str = Query(..., min_length=1),
        service=Depends(_request_service),
    ) -> dict[str, Any]:
        del workspace_root
        if isinstance(service, ExecutorEditorService) and service.context.turn_environment.is_remote:
            raise HTTPException(status_code=501, detail="Remote workspace DAP debugging is unavailable.")
        session = _owned_dap_session(session_id, service)
        try:
            return await session.control(request.action)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @router.post("/debug/sessions/{session_id}/evaluate")
    async def workspace_debug_evaluate_api(
        session_id: str,
        request: WorkspaceDebugEvaluateRequest,
        workspace_root: str = Query(..., min_length=1),
        service=Depends(_request_service),
    ) -> dict[str, Any]:
        del workspace_root
        if isinstance(service, ExecutorEditorService) and service.context.turn_environment.is_remote:
            raise HTTPException(status_code=501, detail="Remote workspace DAP debugging is unavailable.")
        session = _owned_dap_session(session_id, service)
        try:
            return await session.evaluate(request.expression, frame_id=request.frame_id)
        except (ValueError, RuntimeError) as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @router.get("/debug/sessions/{session_id}/frames/{frame_id}/variables")
    async def workspace_debug_frame_variables_api(
        session_id: str,
        frame_id: int,
        workspace_root: str = Query(..., min_length=1),
        service=Depends(_request_service),
    ) -> dict[str, Any]:
        del workspace_root
        if isinstance(service, ExecutorEditorService) and service.context.turn_environment.is_remote:
            raise HTTPException(status_code=501, detail="Remote workspace DAP debugging is unavailable.")
        session = _owned_dap_session(session_id, service)
        try:
            return {"variables": await session.get_frame_variables(frame_id)}
        except (ValueError, RuntimeError) as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @router.get("/debug/sessions/{session_id}/variables/{variables_reference}")
    async def workspace_debug_child_variables_api(
        session_id: str,
        variables_reference: int,
        workspace_root: str = Query(..., min_length=1),
        service=Depends(_request_service),
    ) -> dict[str, Any]:
        del workspace_root
        if isinstance(service, ExecutorEditorService) and service.context.turn_environment.is_remote:
            raise HTTPException(status_code=501, detail="Remote workspace DAP debugging is unavailable.")
        session = _owned_dap_session(session_id, service)
        try:
            return {"variables": await session.get_variables(variables_reference)}
        except (ValueError, RuntimeError) as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @router.get("/language/status")
    async def workspace_language_status_api(
        workspace_root: str = Query(..., min_length=1),
        language: str = Query(..., min_length=1),
        service=Depends(_request_service),
    ) -> dict[str, Any]:
        target = service if isinstance(service, ExecutorEditorService) and service.context.turn_environment.is_remote else _local_service(service)
        return await editor_language_status(target, language=language)

    @router.get("/language/servers")
    async def workspace_language_servers_api(
        workspace_root: str = Query(..., min_length=1),
        service=Depends(_request_service),
    ) -> dict[str, Any]:
        from backend.lsp.editor import load_custom_editor_lsp_servers

        resolved_root = (
            service.workspace_root_path()
            if hasattr(service, "workspace_root_path")
            else workspace_root
        )
        custom = await asyncio.to_thread(load_custom_editor_lsp_servers, resolved_root)
        return {
            "builtin": ["python", "yaml", "c", "cpp", "go", "rust"],
            "custom": [
                {
                    "language": lang,
                    "server_id": spec["server_id"],
                    "display_name": spec["server_id"],
                }
                for lang, spec in sorted(custom.items())
            ],
        }

    @router.post("/language/lifecycle")
    async def workspace_language_lifecycle_api(
        request: EditorLanguageLifecycleOperation,
        window_binding_token: str = Header(default="", alias="x-minicode-window-binding-token"),
        desktop_lifecycle_token: str = Header(default="", alias="x-minicode-desktop-lifecycle-token"),
    ) -> dict:
        return await editor_language_lifecycle(request, binding_token=window_binding_token, desktop_lifecycle_token=desktop_lifecycle_token)

    @router.post("/language/apply-edit-result")
    async def workspace_language_apply_edit_result_api(
        request: EditorLanguageApplyEditResultRequest,
        window_binding_token: str = Header(default="", alias="x-minicode-window-binding-token"),
    ) -> dict:
        return await editor_language_apply_edit_result(request, binding_token=window_binding_token)

    @router.post("/inline-completion")
    async def workspace_inline_completion_api(
        request: EditorCompletionRequest,
        workspace_root: str = Query(..., min_length=1),
        service=Depends(_request_service),
    ):
        if isinstance(service, ExecutorEditorService):
            from .editor_ai import executor_editor_completion_response
            return await executor_editor_completion_response(service, request)
        return editor_completion_response(service, request)

    @router.post("/next-edit")
    async def workspace_next_edit_api(
        request: EditorNextEditRequest,
        workspace_root: str = Query(..., min_length=1),
        service=Depends(_request_service),
    ):
        if isinstance(service, ExecutorEditorService):
            from .editor_ai import executor_editor_next_edit_response
            return await executor_editor_next_edit_response(service, request)
        return await editor_next_edit_response(service, request)

    @router.get("/git/delivery")
    async def workspace_git_delivery_status(workspace_root: str = Query(..., min_length=1), service=Depends(_request_service)):
        if isinstance(service, ExecutorEditorService):
            from .executor_delivery import executor_delivery_status
            return await executor_delivery_status(service)
        return await git_delivery_status(_local_service(service).workspace_root_path())

    @router.get("/local-environment")
    async def workspace_local_environment(workspace_root: str = Query(..., min_length=1), service=Depends(_request_service)):
        from backend.services.local_environment_settings import workspace_environment
        if isinstance(service, ExecutorEditorService) and service.context.turn_environment.is_remote:
            return {"config_path": "", "environment": None, "actions": []}
        return await asyncio.to_thread(workspace_environment, _local_service(service).workspace_root_path())

    @router.get("/environment")
    async def workspace_environment_status(workspace_root: str = Query(..., min_length=1), service=Depends(_request_service)):
        if isinstance(service, ExecutorEditorService) and service.context.turn_environment.is_remote:
            from .executor_environment import executor_environment_status
            result = await executor_environment_status(service)
            return {key: value for key, value in result.items() if key != "programs"}
        return environment_setup_status(_local_service(service).workspace_root_path())

    @router.post("/environment/setup")
    async def workspace_environment_setup(request: EnvironmentSetupRequest, workspace_root: str = Query(..., min_length=1), service=Depends(_request_service)):
        if isinstance(service, ExecutorEditorService) and service.context.turn_environment.is_remote:
            from .executor_environment import executor_environment_setup
            return await executor_environment_setup(service, request)
        return environment_setup_response(_local_service(service).workspace_root_path(), request, service=service)

    @router.post("/git/delivery")
    async def workspace_git_delivery_action(request: GitDeliveryRequest, http_request: Request, workspace_root: str = Query(..., min_length=1), service=Depends(_request_service)):
        from backend.api import _state
        session_id = http_request.query_params.get("session_id")
        conversation_id = http_request.query_params.get("conversation_id")
        repository = _state.ws_manager.get_session(session_id).conversation_repo if session_id else None

        async def deliver():
            if isinstance(service, ExecutorEditorService):
                from .executor_delivery import executor_delivery_action
                result = await executor_delivery_action(service, request)
            else:
                result = await git_delivery_action(_local_service(service).workspace_root_path(), request)
            if repository is not None and request.action in {"draft_pr", "create_pr"}:
                from backend.conversations.thread_resources import pull_request_resource
                from backend.services.thread_metadata_service import publish_thread_metadata
                identity, payload = pull_request_resource(result["url"], root=workspace_root, head_branch=request.expected_branch)
                await to_thread_cancel_safe(repository.thread_resources.add, conversation_id, "pull_request",
                    identity, payload)
                await publish_thread_metadata(repository)
            return result

        if isinstance(service, ExecutorEditorService):
            from .executor_commands import workbench_http_request
            return await workbench_http_request(http_request, deliver())
        return await deliver()

    @router.post("/git/generate-message")
    async def workspace_git_generate_message(request: GitMessageRequest, http_request: Request, workspace_root: str = Query(..., min_length=1), service=Depends(_request_service)):
        from .executor_commands import workbench_http_request
        return await workbench_http_request(http_request, generate_git_message(service, request))

    @router.get("/github/prs")
    async def workspace_github_prs_api(
        workspace_root: str = Query(..., min_length=1),
        state: str = Query(default="open"),
        limit: int = Query(default=30, ge=1, le=100),
        provider: Literal["github", "gitlab", "auto"] = Query(default="github"),
        service=Depends(_request_service),
    ) -> dict[str, Any]:
        if isinstance(service, ExecutorEditorService) and service.context.turn_environment.is_remote:
            raise HTTPException(status_code=501, detail="Remote Pull Requests lookup is unavailable.")
        from backend.services.github_service import (
            GitHubCommandError,
            github_repository_context,
            gitlab_repository_context,
            list_gitlab_merge_requests,
            list_pull_requests,
        )

        root_path = _local_service(service).workspace_root_path()
        try:
            if provider == "gitlab":
                return await list_gitlab_merge_requests(root_path, state=state, limit=limit)
            if provider == "auto":
                gh_ctx = await github_repository_context(root_path)
                if not gh_ctx.get("eligible"):
                    gl_ctx = await gitlab_repository_context(root_path)
                    if gl_ctx.get("eligible"):
                        return await list_gitlab_merge_requests(root_path, state=state, limit=limit)
            return await list_pull_requests(root_path, state=state, limit=limit)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except GitHubCommandError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc

    @router.post("/github/prs")
    async def workspace_github_pr_create_api(
        request: WorkspacePullRequestCreateRequest,
        workspace_root: str = Query(..., min_length=1),
        service=Depends(_request_service),
    ) -> dict[str, Any]:
        if isinstance(service, ExecutorEditorService) and service.context.turn_environment.is_remote:
            raise HTTPException(status_code=501, detail="Remote Pull Request creation is unavailable.")
        from backend.services.github_service import GitHubCommandError, create_pull_request

        try:
            return await create_pull_request(
                _local_service(service).workspace_root_path(),
                title=request.title,
                body=request.body,
                base=request.base,
                head=request.head,
                draft=request.draft,
                reviewers=request.reviewers,
                labels=request.labels,
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except GitHubCommandError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc

    @router.get("/github/prs/{number}")
    async def workspace_github_pr_detail_api(
        number: int,
        workspace_root: str = Query(..., min_length=1),
        provider: Literal["github", "gitlab", "auto"] = Query(default="github"),
        service=Depends(_request_service),
    ) -> dict[str, Any]:
        if isinstance(service, ExecutorEditorService) and service.context.turn_environment.is_remote:
            raise HTTPException(status_code=501, detail="Remote Pull Requests lookup is unavailable.")
        from backend.services.github_service import (
            GitHubCommandError,
            get_gitlab_merge_request_detail,
            get_pull_request_detail,
            github_repository_context,
            gitlab_repository_context,
        )

        root_path = _local_service(service).workspace_root_path()
        try:
            if provider == "gitlab":
                return await get_gitlab_merge_request_detail(root_path, number)
            if provider == "auto":
                gh_ctx = await github_repository_context(root_path)
                if not gh_ctx.get("eligible"):
                    gl_ctx = await gitlab_repository_context(root_path)
                    if gl_ctx.get("eligible"):
                        return await get_gitlab_merge_request_detail(root_path, number)
            return await get_pull_request_detail(root_path, number)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except GitHubCommandError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc

    @router.post("/github/prs/{number}/checkout")
    async def workspace_github_pr_checkout_api(
        number: int,
        workspace_root: str = Query(..., min_length=1),
        service=Depends(_request_service),
    ) -> dict[str, Any]:
        if isinstance(service, ExecutorEditorService) and service.context.turn_environment.is_remote:
            raise HTTPException(status_code=501, detail="Remote Pull Requests checkout is unavailable.")
        from backend.services.github_service import GitHubCommandError, checkout_pull_request

        try:
            return await checkout_pull_request(_local_service(service).workspace_root_path(), number)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except GitHubCommandError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc

    @router.post("/github/prs/{number}/merge")
    async def workspace_github_pr_merge_api(
        number: int,
        request: WorkspacePullRequestMergeRequest,
        workspace_root: str = Query(..., min_length=1),
        service=Depends(_request_service),
    ) -> dict[str, Any]:
        if isinstance(service, ExecutorEditorService) and service.context.turn_environment.is_remote:
            raise HTTPException(status_code=501, detail="Remote Pull Request merge is unavailable.")
        from backend.services.github_service import GitHubCommandError, merge_pull_request

        try:
            return await merge_pull_request(
                _local_service(service).workspace_root_path(),
                number,
                method=request.method,
                head_sha=request.head_sha,
                commit_title=request.commit_title,
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except GitHubCommandError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc

    @router.post("/github/prs/{number}/auto-merge")
    async def workspace_github_pr_auto_merge_api(
        number: int,
        request: WorkspacePullRequestAutoMergeRequest,
        workspace_root: str = Query(..., min_length=1),
        service=Depends(_request_service),
    ) -> dict[str, Any]:
        if isinstance(service, ExecutorEditorService) and service.context.turn_environment.is_remote:
            raise HTTPException(status_code=501, detail="Remote Pull Request auto-merge is unavailable.")
        from backend.services.github_service import GitHubCommandError, set_pull_request_auto_merge

        try:
            return await set_pull_request_auto_merge(
                _local_service(service).workspace_root_path(),
                number,
                enabled=request.enabled,
                method=request.method,
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except GitHubCommandError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc

    @router.post("/github/prs/{number}/review")
    async def workspace_github_pr_review_api(
        number: int,
        request: WorkspacePullRequestReviewRequest,
        workspace_root: str = Query(..., min_length=1),
        service=Depends(_request_service),
    ) -> dict[str, Any]:
        if isinstance(service, ExecutorEditorService) and service.context.turn_environment.is_remote:
            raise HTTPException(status_code=501, detail="Remote Pull Request review submission is unavailable.")
        from backend.services.github_service import GitHubCommandError, submit_pull_request_review

        try:
            return await submit_pull_request_review(
                _local_service(service).workspace_root_path(),
                number,
                event=request.event,
                body=request.body,
                head_sha=request.head_sha,
                comments=request.comments,
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except GitHubCommandError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc

    @router.post("/github/prs/{number}/state")
    async def workspace_github_pr_state_api(
        number: int,
        request: WorkspacePullRequestStateRequest,
        workspace_root: str = Query(..., min_length=1),
        service=Depends(_request_service),
    ) -> dict[str, Any]:
        if isinstance(service, ExecutorEditorService) and service.context.turn_environment.is_remote:
            raise HTTPException(status_code=501, detail="Remote Pull Request state update is unavailable.")
        from backend.services.github_service import GitHubCommandError, update_pull_request_state

        try:
            return await update_pull_request_state(
                _local_service(service).workspace_root_path(),
                number,
                action=request.action,
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except GitHubCommandError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc

    @router.patch("/github/prs/{number}/description")
    async def workspace_github_pr_description_api(
        number: int,
        request: WorkspacePullRequestDescriptionRequest,
        workspace_root: str = Query(..., min_length=1),
        service=Depends(_request_service),
    ) -> dict[str, Any]:
        if isinstance(service, ExecutorEditorService) and service.context.turn_environment.is_remote:
            raise HTTPException(status_code=501, detail="Remote Pull Request description update is unavailable.")
        from backend.services.github_service import GitHubCommandError, update_pull_request_description

        try:
            return await update_pull_request_description(
                _local_service(service).workspace_root_path(),
                number,
                body=request.body,
                title=request.title,
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except GitHubCommandError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc

    @router.post("/github/prs/{number}/labels")
    async def workspace_github_pr_labels_api(
        number: int,
        request: WorkspacePullRequestLabelsRequest,
        workspace_root: str = Query(..., min_length=1),
        service=Depends(_request_service),
    ) -> dict[str, Any]:
        if isinstance(service, ExecutorEditorService) and service.context.turn_environment.is_remote:
            raise HTTPException(status_code=501, detail="Remote Pull Request label update is unavailable.")
        from backend.services.github_service import GitHubCommandError, update_pull_request_labels

        try:
            return await update_pull_request_labels(
                _local_service(service).workspace_root_path(),
                number,
                add=request.add,
                remove=request.remove,
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except GitHubCommandError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc

    @router.post("/github/prs/{number}/reviewers")
    async def workspace_github_pr_reviewers_api(
        number: int,
        request: WorkspacePullRequestReviewersRequest,
        workspace_root: str = Query(..., min_length=1),
        service=Depends(_request_service),
    ) -> dict[str, Any]:
        if isinstance(service, ExecutorEditorService) and service.context.turn_environment.is_remote:
            raise HTTPException(status_code=501, detail="Remote Pull Request reviewer update is unavailable.")
        from backend.services.github_service import GitHubCommandError, update_pull_request_reviewers

        try:
            return await update_pull_request_reviewers(
                _local_service(service).workspace_root_path(),
                number,
                add=request.add,
                remove=request.remove,
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except GitHubCommandError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc

    @router.post("/github/prs/{number}/comments")
    async def workspace_github_pr_comments_api(
        number: int,
        request: WorkspacePullRequestCommentRequest,
        workspace_root: str = Query(..., min_length=1),
        service=Depends(_request_service),
    ) -> dict[str, Any]:
        if isinstance(service, ExecutorEditorService) and service.context.turn_environment.is_remote:
            raise HTTPException(status_code=501, detail="Remote Pull Request comments are unavailable.")
        from backend.services.github_service import GitHubCommandError, post_pull_request_comment

        try:
            return await post_pull_request_comment(
                _local_service(service).workspace_root_path(),
                number,
                body=request.body,
                path=request.path,
                line=request.line,
                in_reply_to=request.inReplyTo or request.in_reply_to,
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except GitHubCommandError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc

    @router.post("/github/prs/{number}/comments/{comment_id}/resolve")
    async def workspace_github_pr_resolve_thread_api(
        number: int,
        comment_id: str,
        request: WorkspacePullRequestResolveThreadRequest,
        workspace_root: str = Query(..., min_length=1),
        service=Depends(_request_service),
    ) -> dict[str, Any]:
        if isinstance(service, ExecutorEditorService) and service.context.turn_environment.is_remote:
            raise HTTPException(status_code=501, detail="Remote Pull Request thread resolution is unavailable.")
        from backend.services.github_service import GitHubCommandError, resolve_pull_request_thread

        try:
            return await resolve_pull_request_thread(
                _local_service(service).workspace_root_path(),
                number,
                comment_id,
                resolved=request.resolved,
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except GitHubCommandError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc

    @router.get("/gitlab/mrs")
    async def workspace_gitlab_mrs_api(
        workspace_root: str = Query(..., min_length=1),
        state: str = Query(default="open"),
        limit: int = Query(default=30, ge=1, le=100),
        service=Depends(_request_service),
    ) -> dict[str, Any]:
        if isinstance(service, ExecutorEditorService) and service.context.turn_environment.is_remote:
            raise HTTPException(status_code=501, detail="Remote GitLab Merge Requests lookup is unavailable.")
        from backend.services.github_service import GitHubCommandError, list_gitlab_merge_requests

        try:
            return await list_gitlab_merge_requests(_local_service(service).workspace_root_path(), state=state, limit=limit)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except GitHubCommandError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc

    @router.get("/gitlab/mrs/{number}")
    async def workspace_gitlab_mr_detail_api(
        number: int,
        workspace_root: str = Query(..., min_length=1),
        service=Depends(_request_service),
    ) -> dict[str, Any]:
        if isinstance(service, ExecutorEditorService) and service.context.turn_environment.is_remote:
            raise HTTPException(status_code=501, detail="Remote GitLab Merge Request lookup is unavailable.")
        from backend.services.github_service import GitHubCommandError, get_gitlab_merge_request_detail

        try:
            return await get_gitlab_merge_request_detail(_local_service(service).workspace_root_path(), number)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except GitHubCommandError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc

    @router.post("/gitlab/mrs/{number}/checkout")
    async def workspace_gitlab_mr_checkout_api(
        number: int,
        workspace_root: str = Query(..., min_length=1),
        service=Depends(_request_service),
    ) -> dict[str, Any]:
        if isinstance(service, ExecutorEditorService) and service.context.turn_environment.is_remote:
            raise HTTPException(status_code=501, detail="Remote GitLab Merge Request checkout is unavailable.")
        from backend.services.github_service import GitHubCommandError, checkout_gitlab_merge_request

        try:
            return await checkout_gitlab_merge_request(_local_service(service).workspace_root_path(), number)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except GitHubCommandError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc

    @router.post("/gitlab/mrs/{number}/comments")
    async def workspace_gitlab_mr_comments_api(
        number: int,
        request: WorkspacePullRequestCommentRequest,
        workspace_root: str = Query(..., min_length=1),
        service=Depends(_request_service),
    ) -> dict[str, Any]:
        if isinstance(service, ExecutorEditorService) and service.context.turn_environment.is_remote:
            raise HTTPException(status_code=501, detail="Remote GitLab Merge Request comments are unavailable.")
        from backend.services.github_service import GitHubCommandError, post_gitlab_merge_request_comment

        try:
            return await post_gitlab_merge_request_comment(
                _local_service(service).workspace_root_path(),
                number,
                body=request.body,
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except GitHubCommandError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc

    @router.post("/gitlab/mrs/{number}/merge")
    async def workspace_gitlab_mr_merge_api(
        number: int,
        request: WorkspaceGitLabMergeRequest,
        workspace_root: str = Query(..., min_length=1),
        service=Depends(_request_service),
    ) -> dict[str, Any]:
        if isinstance(service, ExecutorEditorService) and service.context.turn_environment.is_remote:
            raise HTTPException(status_code=501, detail="Remote GitLab Merge Request merge is unavailable.")
        from backend.services.github_service import GitHubCommandError, merge_gitlab_merge_request

        try:
            return await merge_gitlab_merge_request(
                _local_service(service).workspace_root_path(),
                number,
                method=request.method,
                auto_merge=request.auto_merge,
                commit_title=request.commit_title,
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except GitHubCommandError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc

    @router.post("/gitlab/mrs/{number}/state")
    async def workspace_gitlab_mr_state_api(
        number: int,
        request: WorkspacePullRequestStateRequest,
        workspace_root: str = Query(..., min_length=1),
        service=Depends(_request_service),
    ) -> dict[str, Any]:
        if isinstance(service, ExecutorEditorService) and service.context.turn_environment.is_remote:
            raise HTTPException(status_code=501, detail="Remote GitLab Merge Request state update is unavailable.")
        from backend.services.github_service import GitHubCommandError, update_gitlab_merge_request_state

        try:
            return await update_gitlab_merge_request_state(
                _local_service(service).workspace_root_path(),
                number,
                action=request.action,
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except GitHubCommandError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc

    @router.post("/latex/compile")
    async def workspace_latex_compile_api(
        request: WorkspaceLatexCompileRequest,
        workspace_root: str = Query(..., min_length=1),
        service=Depends(_request_service),
    ) -> dict[str, Any]:
        if isinstance(service, ExecutorEditorService) and service.context.turn_environment.is_remote:
            raise HTTPException(status_code=501, detail="Remote LaTeX compilation is unavailable.")
        from .latex_compiler import compile_latex_file

        try:
            return await compile_latex_file(_local_service(service).workspace_root_path(), request.path)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @router.get("/project-index", response_model=WorkspaceProjectIndexResponse)
    async def workspace_project_index_api(
        request: Request,
        workspace_root: str = Query(..., min_length=1),
        include_dependencies: bool = Query(False),
        include_dependency_paths: bool = Query(False),
        previous_revision: int | None = Query(None, ge=0),
        previous_instance_id: str | None = Query(None),
        service=Depends(_request_service),
    ) -> WorkspaceProjectIndexResponse:
        from .project_index_runtime import project_index_runtime

        async def wait_for_disconnect() -> None:
            while True:
                message = await request.receive()
                if message["type"] == "http.disconnect":
                    return

        scan = asyncio.create_task(project_index_runtime.read(service, include_dependencies=include_dependencies,
            include_dependency_paths=include_dependency_paths, previous_revision=previous_revision, previous_instance_id=previous_instance_id))
        disconnect = asyncio.create_task(wait_for_disconnect())
        try:
            completed, _ = await asyncio.wait((scan, disconnect), return_when=asyncio.FIRST_COMPLETED)
            if scan not in completed:
                scan.cancel()
                with suppress(asyncio.CancelledError):
                    await scan
                raise HTTPException(status_code=499, detail="Workspace project scan cancelled because the client disconnected.")
            return await scan
        except OSError as exc:
            raise HTTPException(status_code=500, detail=f"Workspace project scan failed: {exc}") from exc
        finally:
            disconnect.cancel()
            with suppress(asyncio.CancelledError):
                await disconnect
            if not scan.done():
                scan.cancel()
                with suppress(asyncio.CancelledError):
                    await scan

    @router.get("/file", response_model=WorkspaceFileResponse)
    async def workspace_read_file_api(
        http_request: Request,
        path: str = Query(..., min_length=1),
        encoding: str | None = Query(None),
        workspace_root: str = Query(..., min_length=1),
        service=Depends(_request_service),
    ) -> WorkspaceFileResponse:
        # Blocking disk I/O + sha256 must not stall the event loop while a
        # conversation streams tokens over the same process's WebSocket.
        service = await _editor_file_service(http_request, service, path)
        return await _call(service, "read_file", path, **({"encoding": encoding} if encoding is not None else {}))

    @router.get("/raw")
    async def workspace_raw_file_api(
        path: str = Query(..., min_length=1),
        workspace_root: str = Query(..., min_length=1),
        raw_token: str | None = Query(None),
        service=Depends(_request_service),
    ) -> FileResponse:
        _ = raw_token
        return await _call(service, "raw_file_response", path)

    @router.get("/preview")
    async def workspace_preview_file_api(
        path: str = Query(..., min_length=1),
        workspace_root: str = Query(..., min_length=1),
        service=Depends(_request_service),
    ) -> dict[str, object]:
        """Return a bounded, parser-backed preview for a workspace deliverable."""
        return await _call(service, "preview_file", path)

    @router.get("/hex")
    async def workspace_hex_file_api(
        path: str = Query(..., min_length=1),
        workspace_root: str = Query(..., min_length=1),
        offset: int = Query(0, ge=0),
        limit: int = Query(4096, ge=1, le=16384),
        service=Depends(_request_service),
    ) -> dict[str, object]:
        """Return a bounded paginated binary slice encoded as base64 for Hex viewer."""
        if isinstance(service, ExecutorEditorService) and service.context.turn_environment.is_remote:
            raise HTTPException(status_code=501, detail="远端执行环境暂不支持分页十六进制读取。")
        local = _local_service(service)

        def _read_page() -> dict[str, object]:
            resolved = local.resolve_workspace_path(path, follow_final_symlink=False)
            local.ensure_editor_file_allowed(
                local.workspace_root_path() / local.normalize_workspace_relative(path),
                operation="read",
                resolved_path=resolved,
            )
            if not resolved.is_file():
                raise HTTPException(status_code=404, detail=f"未找到文件：{path}")
            size_bytes = resolved.stat().st_size
            clamped_offset = min(max(0, offset), size_bytes)
            with resolved.open("rb") as fh:
                fh.seek(clamped_offset)
                chunk = fh.read(limit)
            return {
                "path": path,
                "size_bytes": size_bytes,
                "offset": clamped_offset,
                "limit": limit,
                "bytes_b64": base64.b64encode(chunk).decode("ascii"),
            }

        return await to_thread_cancel_safe(_read_page)

    @router.put("/file", response_model=WorkspaceFileResponse)
    async def workspace_write_file_api(
        request: WorkspaceFileUpdateRequest,
        workspace_root: str = Query(..., min_length=1),
        service=Depends(_request_service),
    ) -> WorkspaceFileResponse:
        return await _call(
            service, "write_file",
            path=request.path,
            content=request.content,
        )

    @router.put("/file/compare-write", response_model=WorkspaceFileResponse)
    async def workspace_compare_write_file_api(
        request: WorkspaceFileCompareWriteRequest,
        http_request: Request,
        workspace_root: str = Query(..., min_length=1),
        service=Depends(_request_service),
    ) -> WorkspaceFileResponse:
        service = await _editor_file_service(http_request, service, request.path)
        saved = await _call(
            service, "compare_and_write_file",
            path=request.path,
            expected_hash=request.expected_hash,
            content=request.content,
            **{name: getattr(request, name) for name in ("encoding", "source_encoding", "expected_byte_hash")
               if getattr(request, name) is not None},
        )
        if ((saved.workspace_root, saved.path) == (workspace_root, request.path)
                or isinstance(service, ExecutorEditorService) and service.context.turn_environment.is_remote):
            return saved
        return await to_thread_cancel_safe(_local_compare_write_receipt, saved, workspace_root, request.path)

    @router.post("/directory", response_model=WorkspacePathResponse)
    async def workspace_create_directory_api(
        request: WorkspaceDirectoryCreateRequest,
        workspace_root: str = Query(..., min_length=1),
        service=Depends(_request_service),
    ) -> WorkspacePathResponse:
        return await _call(service, "create_directory", request.path)

    @router.post("/rename", response_model=WorkspacePathResponse)
    async def workspace_rename_path_api(
        request: WorkspacePathRenameRequest,
        workspace_root: str = Query(..., min_length=1),
        service=Depends(_request_service),
    ) -> WorkspacePathResponse:
        return await _call(
            service, "rename_path",
            path=request.path,
            new_path=request.new_path,
        )

    @router.post("/copy", response_model=WorkspacePathResponse)
    async def workspace_copy_path_api(
        request: WorkspacePathCopyRequest,
        workspace_root: str = Query(..., min_length=1),
        service=Depends(_request_service),
    ) -> WorkspacePathResponse:
        return await _call(
            service, "copy_path",
            path=request.path,
            new_path=request.new_path,
        )

    @router.delete("/path", response_model=WorkspaceDeleteResponse)
    async def workspace_delete_path_api(
        path: str = Query(..., min_length=1),
        recursive: bool = Query(False),
        workspace_root: str = Query(..., min_length=1),
        service=Depends(_request_service),
    ) -> WorkspaceDeleteResponse:
        return await _call(
            service, "delete_path",
            path=path,
            recursive=recursive,
        )

    @router.post("/import", response_model=ProjectImportResponse)
    async def import_project_api(request: ProjectImportRequest) -> ProjectImportResponse:
        """导入项目文件夹，构建上下文"""
        try:
            return ProjectImportResponse(**(await import_project_payload(request.path)))
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc

    @router.post("/validate")
    async def validate_path_api(request: ProjectImportRequest) -> dict:
        """验证路径有效性"""
        return await asyncio.to_thread(validate_project_path_payload, request.path)

    @router.get("/recent")
    async def recent_projects_api(limit: int = Query(10, ge=1, le=20)) -> dict:
        """获取最近项目列表"""
        return await asyncio.to_thread(list_recent_projects_payload, limit)

    @router.delete("/recent")
    async def remove_recent_project_api(path: str = Query(..., min_length=1)) -> dict:
        """Remove a project from the recent list without touching files on disk."""
        return await to_thread_cancel_safe(remove_recent_project_payload, path)

    @router.get("/git/status")
    async def git_status_api(
        path: str = Query(""),
        workspace_root: str = Query(..., min_length=1),
        service=Depends(_request_service),
    ) -> dict:
        """返回 git 状态：分支、已修改/暂存/未跟踪文件列表"""
        # git subprocesses are blocking calls with multi-second timeouts; keep
        # them off the event loop so streaming is never stalled by status polls.
        if isinstance(service, ExecutorEditorService):
            return await service.git("status", path=path)
        root, owner_root = await asyncio.to_thread(_resolve_git_root, path, workspace_root)
        return await asyncio.to_thread(workspace_git_status_payload, root, workspace_root=owner_root)

    @router.get("/git/branches")
    async def git_branches_api(workspace_root: str = Query(..., min_length=1), path: str = Query(""), base_branch: str | None = Query(None), service=Depends(_request_service)) -> dict:
        from .file_review import file_review_options
        if isinstance(service, ExecutorEditorService):
            await service.select_git_read_root(path)
            return {**await file_review_options(service.workspace_root_value, service, base_branch=base_branch), **service.identity()}
        root, _ = await asyncio.to_thread(_resolve_git_root, path, workspace_root)
        return await file_review_options(root, base_branch=base_branch)

    @router.get("/git/diff")
    async def git_diff_api(
        file: str = Query(""),
        path: str = Query(""),
        base_ref: str = Query("HEAD", min_length=1),
        source: Literal["uncommitted", "unstaged", "staged", "branch", "commit", "refs"] | None = Query(None),
        base_branch: str | None = Query(None),
        commit_sha: str | None = Query(None),
        hide_whitespace: bool = Query(False),
        for_apply: bool = Query(False),
        workspace_root: str = Query(..., min_length=1),
        service=Depends(_request_service),
    ) -> dict:
        """返回指定文件的 git diff"""
        if source is not None:
            from .file_review import file_review_diff
            from backend.diff.review_patch import review_patch
            if source == "commit" and not commit_sha:
                raise HTTPException(422, "Commit review requires commit_sha")
            if source == "refs" and (not base_branch or not commit_sha or for_apply):
                raise HTTPException(422, "Reference comparison requires base_branch and commit_sha and is read-only")
            if isinstance(service, ExecutorEditorService):
                await service.select_git_read_root(path)
                if for_apply:
                    return {"diff": await review_patch(service.workspace_root_value, source, service=service,
                        base_branch=base_branch, commit_sha=commit_sha), **service.identity()}
                return {**await file_review_diff(service.workspace_root_value, service, source=source,
                    base_branch=base_branch, commit_sha=commit_sha, hide_whitespace=hide_whitespace), **service.identity()}
            root, _ = await asyncio.to_thread(_resolve_git_root, path, workspace_root)
            if for_apply:
                return {"diff": await review_patch(str(root), source, base_branch=base_branch, commit_sha=commit_sha)}
            return await file_review_diff(root, source=source, base_branch=base_branch,
                commit_sha=commit_sha, hide_whitespace=hide_whitespace)
        if isinstance(service, ExecutorEditorService):
            return await service.git("diff", path=path, file=file, base_ref=base_ref)
        root, owner_root = await asyncio.to_thread(_resolve_git_root, path, workspace_root)
        if file and not is_path_within((root / file).resolve(), root):
            raise HTTPException(status_code=400, detail="Git file is outside workspace root.")
        return await asyncio.to_thread(workspace_git_diff_payload, root, file, workspace_root=owner_root, base_ref=base_ref)

    @router.get("/git/file")
    async def git_file_api(
        file: str = Query(..., min_length=1),
        source: Literal["uncommitted", "unstaged", "staged", "branch", "commit", "head", "refs"] = Query(...),
        side: Literal["old", "new"] = Query("new"),
        format: Literal["preview", "raw", "text"] = Query("preview"),
        encoding: str | None = Query(None),
        path: str = Query(""),
        base_branch: str | None = Query(None),
        commit_sha: str | None = Query(None),
        workspace_root: str = Query(..., min_length=1),
        service=Depends(_request_service),
    ):
        from .file_review import file_review_contents
        from .file_preview import workspace_file_preview_payload
        from backend.media_types import media_type_for_path
        from urllib.parse import quote

        if isinstance(service, ExecutorEditorService):
            await service.select_git_read_root(path)
            target = await service.allowed(file)
            root = service.workspace_root_value
            identity = service.identity(target)
            name, contents = await file_review_contents(root, service, file=file, source=source,
                side=side, base_branch=base_branch, commit_sha=commit_sha)
        else:
            root, _ = await asyncio.to_thread(_resolve_git_root, path, workspace_root)
            service = _service(str(root))
            service.ensure_not_sensitive_file(service.resolve_workspace_path(str(root / file), follow_final_symlink=False))
            identity = {}
            name, contents = await file_review_contents(root, file=file, source=source,
                side=side, base_branch=base_branch, commit_sha=commit_sha)
        if format == "raw":
            return Response(contents, media_type=media_type_for_path(name), headers={"Cache-Control": "no-cache",
                "Content-Disposition": "inline; filename*=UTF-8''" + quote(Path(name).name)})
        if format == "text":
            from .text_codec import TextCodecError, decode_text
            try:
                decoded = await asyncio.to_thread(decode_text, contents, encoding)
            except TextCodecError as error:
                raise HTTPException(422, str(error)) from error
            return {"path": file, "name": Path(name).name, "content": decoded.content,
                "encoding": decoded.encoding, "byte_hash": decoded.byte_hash, "size_bytes": len(contents), **identity}
        return {**await asyncio.to_thread(workspace_file_preview_payload, Path(name).name, file, contents), **identity}

    @router.get("/git/blame")
    async def git_blame_api(
        file: str = Query(..., min_length=1),
        path: str = Query(""),
        workspace_root: str = Query(..., min_length=1),
        service=Depends(_request_service),
    ):
        from .delivery import workspace_git_blame

        if isinstance(service, ExecutorEditorService) and service.context.turn_environment.is_remote:
            return {"available": False, "lines": []}
        root, _ = await asyncio.to_thread(_resolve_git_root, path, workspace_root)
        local_service = _service(str(root))
        resolved = local_service.resolve_workspace_path(str(root / file), follow_final_symlink=False)
        local_service.ensure_not_sensitive_file(resolved)
        try:
            rel_path = str(resolved.resolve().relative_to(root.resolve())).replace("\\", "/")
        except ValueError as exc:
            raise HTTPException(status_code=400, detail="Git file is outside workspace root.") from exc
        return await workspace_git_blame(root, rel_path)

    @router.get("/git/log")
    async def git_log_api(
        limit: int = Query(25, ge=1, le=100),
        skip: int = Query(0, ge=0),
        path: str = Query(""),
        workspace_root: str = Query(..., min_length=1),
        service=Depends(_request_service),
    ):
        from .delivery import workspace_git_log

        if isinstance(service, ExecutorEditorService):
            await service.select_git_read_root(path)
            return {**await workspace_git_log(service.workspace_root_value, limit=limit, skip=skip, service=service), **service.identity()}
        root, _ = await asyncio.to_thread(_resolve_git_root, path, workspace_root)
        return await workspace_git_log(root, limit=limit, skip=skip)

    @router.get("/timeline")
    async def workspace_file_timeline_api(
        path: str = Query(..., min_length=1),
        workspace_root: str = Query(..., min_length=1),
        service=Depends(_request_service),
    ):
        from .timeline import list_file_snapshots

        if isinstance(service, ExecutorEditorService) and service.context.turn_environment.is_remote:
            return {"available": False, "snapshots": []}
        local = _local_service(service)
        target = local.resolve_workspace_path(path)
        local.ensure_editor_file_allowed(
            local.workspace_root_path() / local.normalize_workspace_relative(path),
            operation="read",
            resolved_path=target,
        )
        rel_path = local.to_workspace_relative(target)
        return {
            "available": True,
            "path": rel_path,
            "snapshots": list_file_snapshots(local.workspace_root_path(), rel_path),
        }

    @router.get("/timeline/content")
    async def workspace_file_timeline_content_api(
        path: str = Query(..., min_length=1),
        snapshot_id: str = Query(..., min_length=1),
        workspace_root: str = Query(..., min_length=1),
        service=Depends(_request_service),
    ):
        from .timeline import read_file_snapshot

        if isinstance(service, ExecutorEditorService) and service.context.turn_environment.is_remote:
            raise HTTPException(status_code=501, detail="Remote executor does not support local file timeline.")
        local = _local_service(service)
        target = local.resolve_workspace_path(path)
        local.ensure_editor_file_allowed(
            local.workspace_root_path() / local.normalize_workspace_relative(path),
            operation="read",
            resolved_path=target,
        )
        rel_path = local.to_workspace_relative(target)
        snapshot = read_file_snapshot(local.workspace_root_path(), rel_path, snapshot_id)
        if snapshot is None:
            raise HTTPException(status_code=404, detail="Timeline snapshot not found.")
        return snapshot

    @router.get("/git/worktree", response_model=WorkspaceGitWorktreeResponse)
    async def git_worktree_api(
        path: str = Query(""),
        workspace_root: str = Query(..., min_length=1),
        service=Depends(_request_service),
    ) -> WorkspaceGitWorktreeResponse:
        """Return linked worktree metadata for the active workspace."""
        if isinstance(service, ExecutorEditorService):
            return WorkspaceGitWorktreeResponse(**(await service.git("worktree", path=path)))
        local = _local_service(service)
        root, owner_root = await asyncio.to_thread(_resolve_git_root, path, str(local.workspace_root_path()))
        return WorkspaceGitWorktreeResponse(**(await asyncio.to_thread(workspace_git_worktree_payload, root, workspace_root=owner_root)))

    @router.post("/git/worktree/switch", response_model=ProjectImportResponse)
    async def git_worktree_switch_api(
        request: WorkspaceGitWorktreeSwitchRequest,
        workspace_root: str = Query(..., min_length=1),
        service=Depends(_request_service),
    ) -> ProjectImportResponse:
        """Switch the active workspace to an existing git worktree."""
        if isinstance(service, ExecutorEditorService) and service.context.turn_environment.is_remote:
            from .executor_worktree import executor_worktree_action
            return ProjectImportResponse(**(await executor_worktree_action(service, "switch", path=request.path)))
        return ProjectImportResponse(
            **(await switch_workspace_git_worktree_payload(_local_service(service).workspace_root_path(), request.path))
        )

    @router.delete("/git/worktree", response_model=WorkspaceGitWorktreeRemoveResponse)
    async def git_worktree_remove_api(
        http_request: Request,
        path: str = Query(..., min_length=1),
        force: bool = Query(False),
        workspace_root: str = Query(..., min_length=1),
        service=Depends(_request_service),
    ) -> WorkspaceGitWorktreeRemoveResponse:
        """Remove a MiniCode isolated worktree."""
        if isinstance(service, ExecutorEditorService) and service.context.turn_environment.is_remote:
            from .executor_worktree import executor_worktree_action
            from .executor_commands import workbench_http_request
            return WorkspaceGitWorktreeRemoveResponse(**(await workbench_http_request(http_request,
                executor_worktree_action(service, "remove", path=path, force=force))))
        return WorkspaceGitWorktreeRemoveResponse(
            **(await to_thread_cancel_safe(
                remove_workspace_git_worktree_payload,
                root=_local_service(service).workspace_root_path(),
                path=path,
                force=force,
            ))
        )

    async def _request_worktree_snapshot_service(request: Request):
        """Resolve worktree snapshot/restore target even when the managed worktree dir was deleted,
        while strictly enforcing `is_workspace_trusted` via `_service(...)` on every local root/repo_root."""
        from backend.api import _state
        from backend.environments.errors import ExecutorError, ExecutorRpcError
        from backend.sandbox.runner import SandboxUnavailableError
        from backend.services.workspace_api_service import capture_workspace_execution
        from backend.services.worktree_settings_service import resolve_managed_worktree_repo_root
        from backend.workspace.executor_editor import ExecutorEditorService
        from backend.workspace.executor_paths import ExecutorPath

        params = request.query_params
        session_id = params.get("session_id", "")
        conversation_id = params.get("conversation_id", "")
        root = str(params.get("workspace_root") or params.get("execution_cwd") or "").strip()
        worktree_path = str(params.get("worktree_path") or "").strip()
        explicit_repo_root = str(params.get("repo_root") or "").strip()
        if not root:
            raise HTTPException(status_code=422, detail="workspace_root is required")

        conversation = None
        env_param = str(params.get("environment_id") or "").strip()
        is_remote_env_param = bool(env_param) and env_param != "local"
        if session_id or conversation_id:
            if not session_id or not conversation_id:
                raise HTTPException(422, "session_id and conversation_id are required together.")
            session = _state.ws_manager.get_session(session_id)
            if session is None:
                raise HTTPException(404, "Session is not connected.")
            if conversation_id != session.active_conversation_id:
                raise HTTPException(409, "Workspace conversation owner is stale.")
            conversation = await asyncio.to_thread(session.conversation_repo.get_conversation_summary, conversation_id)
            if conversation is None or conversation.archived:
                raise HTTPException(404, "The target conversation is not available.")
            conv_env = str(getattr(conversation, "environment_id", "") or "").strip()
            needs_remote_capture = (
                root.startswith("file:")
                or is_remote_env_param
                or (bool(conv_env) and conv_env != "local")
            )
            if needs_remote_capture:
                try:
                    async with capture_workspace_execution(session, conversation_id, environment_id=params.get("environment_id")) as context:
                        if context is not None and context.turn_environment.is_remote:
                            scope = context.permission.environment_scope
                            if root.startswith("file:") and ExecutorPath.parse(root) != ExecutorPath.parse(scope.cwd_uri):
                                raise HTTPException(409, "Workspace execution owner is stale.")
                            async with ExecutorEditorService(context, application_config=session.config) as service:
                                yield service
                            return
                except (ExecutorError, ExecutorRpcError, SandboxUnavailableError) as error:
                    raise HTTPException(409, str(error)) from error
        else:
            configured = _state.bootstrap.environment_manager if _state.bootstrap is not None else None
            if root.startswith("file:") or is_remote_env_param or configured is not None and configured.default_environment_id != "local":
                raise HTTPException(409, "A connected session and conversation owner are required for executor workspace access.")

        if root.startswith("file:") or is_remote_env_param:
            raise HTTPException(409, "No usable execution environment is attached to this workspace URI.")

        effective_root = ""
        if explicit_repo_root:
            effective_root = str(Path(explicit_repo_root).expanduser().resolve(strict=False))
        else:
            derived = resolve_managed_worktree_repo_root(worktree_path or root)
            if not derived and worktree_path:
                derived = resolve_managed_worktree_repo_root(root)
            if derived:
                effective_root = derived
            elif not Path(root).expanduser().resolve(strict=False).is_dir() and conversation is not None:
                fallback = (
                    getattr(conversation, "worktree_repo_root", None)
                    or resolve_managed_worktree_repo_root(
                        str(getattr(conversation, "worktree_path", "") or getattr(conversation, "execution_cwd", "") or "")
                    )
                    or getattr(conversation, "workspace_root", None)
                )
                if fallback and not str(fallback).startswith("file:"):
                    effective_root = str(fallback)
            if not effective_root:
                effective_root = root
        # Always enforce existence + `is_workspace_trusted` on the final target root.
        yield _service(effective_root)

    @router.get("/git/worktree/snapshots", response_model=WorkspaceGitWorktreeSnapshotsResponse)
    async def git_worktree_snapshots_api(
        conversation_id: str | None = Query(None),
        workspace_root: str = Query(..., min_length=1),
        worktree_path: str | None = Query(None),
        repo_root: str | None = Query(None),
        service=Depends(_request_worktree_snapshot_service),
    ) -> WorkspaceGitWorktreeSnapshotsResponse:
        """List pre-deletion worktree snapshots, newest first."""
        del workspace_root
        if isinstance(service, ExecutorEditorService) and service.context.turn_environment.is_remote:
            from .executor_worktree import executor_worktree_action
            return WorkspaceGitWorktreeSnapshotsResponse(**(await executor_worktree_action(service, "snapshots", conversation_id=conversation_id)))
        root = await asyncio.to_thread(_local_service(service).workspace_root_path)
        payload = await asyncio.to_thread(
            workspace_git_worktree_snapshots_payload,
            root,
            conversation_id,
            worktree_path=worktree_path,
            repo_root=str(root),
        )
        return WorkspaceGitWorktreeSnapshotsResponse(**payload)

    @router.post("/git/worktree/restore", response_model=WorkspaceGitWorktreeRestoreResponse)
    async def git_worktree_restore_api(
        request: WorkspaceGitWorktreeRestoreRequest,
        http_request: Request,
        workspace_root: str = Query(..., min_length=1),
        repo_root: str | None = Query(None),
        service=Depends(_request_worktree_snapshot_service),
    ) -> WorkspaceGitWorktreeRestoreResponse:
        """Restore a worktree snapshot to a detached worktree."""
        del workspace_root, repo_root
        if isinstance(service, ExecutorEditorService) and service.context.turn_environment.is_remote:
            from .executor_worktree import executor_worktree_action
            from .executor_commands import workbench_http_request
            return WorkspaceGitWorktreeRestoreResponse(**(await workbench_http_request(http_request,
                executor_worktree_action(service, "restore", snapshot_id=request.snapshot_id, dest=request.dest))))
        effective_root = await asyncio.to_thread(_local_service(service).workspace_root_path)
        return WorkspaceGitWorktreeRestoreResponse(
            **(await to_thread_cancel_safe(
                restore_workspace_git_worktree_snapshot_payload,
                root=effective_root,
                snapshot_id=request.snapshot_id,
                dest=request.dest,
            ))
        )

    from .commit_editor_api import register_commit_editor_routes
    register_commit_editor_routes(router, _request_service)
    return router


def _is_path_within(path: Path, parent: Path) -> bool:
    return is_path_within(path, parent)


