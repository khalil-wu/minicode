"""Desktop conversation, attachment and document upload routes."""

from __future__ import annotations

import asyncio
import json
import logging
from typing import Any, Literal

from backend.artifact.media import AUDIO_MEDIA_EXTENSIONS

from urllib.parse import quote

from fastapi import APIRouter, Depends, File, HTTPException, Query, Request, Response, UploadFile
from starlette.concurrency import run_in_threadpool

from backend.agent.query_engine import QueryEngine
from backend.async_cleanup import _consume_task_result
from backend.attachments.store import MAX_ATTACHMENT_CONTENT_BYTES
from backend.conversations.models import CONVERSATION_ID_PATTERN
from backend.services.chat_api_service import (
    ChatApiServiceError,
    attachment_native_payload,
    attachment_preview_payload,
    delete_uploaded_attachment_payload,
    generated_artifact_native_payload,
    reserve_attachment_upload_context,
    run_rest_chat,
    upload_document_payload,
)

from . import _state
from .i18n import bind_request_locale, t_api
from .models import (
    ChatRequest,
    ChatResponse,
    GoalCleanupRequest,
    GoalCleanupResponse,
    GoalMaterializeRequest,
    GoalMaterializeResponse,
    GoalResolveRequest,
    GoalResolveResponse,
    UploadResponse,
)
from backend.services.tool_registry_factory import get_attachment_store as _get_attachment_store
from backend.services.conversation_resources_service import (
    background_command_detail,
    conversation_resource_page,
    resolve_background_command_owner,
)
from backend.services.conversation_search_service import (
    conversation_search_occurrences_page,
    conversation_search_page,
)
from backend.services.conversation_directory_service import ConversationDirectoryRequest, conversation_directory_page
from backend.services.conversation_payload_service import restore_tool_artifact_sources
from backend.ws.command_scope import resolve_command_scope
from backend.conversations.import_export import import_conversation_tree

_UPLOAD_READ_CHUNK = 1024 * 1024

router = APIRouter(dependencies=[Depends(bind_request_locale)])
logger = logging.getLogger(__name__)


@router.post("/api/conversations/list")
async def list_conversations(request: ConversationDirectoryRequest, response: Response,
        session_id: str = Query(..., min_length=1)):
    session = _state.ws_manager.get_session(session_id)
    if session is None:
        raise HTTPException(404, "Session is not connected.")
    response.headers["Cache-Control"] = "no-store"
    try:
        return await run_in_threadpool(conversation_directory_page, session, request)
    except ValueError as error:
        raise HTTPException(422, str(error)) from error


@router.get("/api/conversations/search")
async def search_conversations(
    session_id: str = Query(..., min_length=1), query: str = Query(..., min_length=1, max_length=512),
    archived: bool = Query(False), project: str | None = Query(None),
    sort: str = Query("updated", pattern="^(updated|created|alphabetical)$"),
    cursor: str = Query(""), limit: int = Query(50, ge=1, le=200),
) -> dict:
    session = _state.ws_manager.get_session(session_id)
    if session is None:
        raise HTTPException(status_code=404, detail="Session is not connected.")
    try:
        return await run_in_threadpool(conversation_search_page, session, session_id=session_id,
                                       query=query, archived=archived, project=project, sort=sort,
                                       cursor=cursor, limit=limit)
    except ChatApiServiceError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc


@router.get("/api/conversations/{conversation_id}/search-occurrences")
async def search_conversation_occurrences(
    conversation_id: str,
    response: Response,
    session_id: str = Query(..., min_length=1),
    query: str = Query(..., min_length=1, max_length=512),
    case_sensitive: bool = Query(False),
    cursor: str = Query(""),
    limit: int = Query(50, ge=1, le=200),
) -> dict:
    session = _state.ws_manager.get_session(session_id)
    if session is None:
        raise HTTPException(status_code=404, detail="Session is not connected.")
    response.headers["Cache-Control"] = "no-store"
    try:
        return await run_in_threadpool(
            conversation_search_occurrences_page,
            session,
            conversation_id=conversation_id,
            query=query,
            case_sensitive=case_sensitive,
            cursor=cursor,
            limit=limit,
        )
    except ChatApiServiceError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc

@router.post("/api/conversations/import")
async def import_conversations(
    file: UploadFile = File(...), session_id: str = Query(..., min_length=1), workspace_root: str = Query(""),
):
    import json
    from pathlib import Path
    from backend.workspace.trust import is_workspace_trusted
    session = _state.ws_manager.get_session(session_id)
    if session is None: raise HTTPException(status_code=404, detail="Session is not connected.")
    if workspace_root and not is_workspace_trusted(Path(workspace_root)):
        raise HTTPException(status_code=403, detail=t_api("chat.workspace_untrusted"))
    content = await file.read(25 * 1024 * 1024 + 1)
    if len(content) > 25 * 1024 * 1024: raise HTTPException(status_code=413, detail=t_api("chat.import_too_large"))
    try:
        payload = json.loads(content)
    except (json.JSONDecodeError, UnicodeError) as exc:
        raise HTTPException(status_code=422, detail=t_api("chat.import_invalid_json", error=exc)) from exc
    try:
        return await run_in_threadpool(
            import_conversation_tree, session.conversation_repo, payload, workspace_root,
            attachment_store=session.attachment_store, artifact_store=session.artifact_store,
        )
    except (OSError, json.JSONDecodeError, UnicodeError, ExceptionGroup) as exc:
        logger.exception("Conversation import could not preserve its stored resources")
        raise HTTPException(status_code=500, detail=t_api("chat.import_storage_failed")) from exc
    except (ValueError, KeyError, TypeError) as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc


@router.get("/api/conversations/{conversation_id}/resources")
async def conversation_resources(
    conversation_id: str, session_id: str = Query(..., min_length=1),
    after: str = Query(""), limit: int = Query(60, ge=1, le=200),
    query: str = Query(""), kind: str = Query("all", pattern="^(all|file|image|attachment|execution)$"),
    workspace_root: str | None = Query(None),
) -> dict:
    try:
        return await run_in_threadpool(conversation_resource_page, session_id=session_id,
                                       conversation_id=conversation_id, ws_manager=_state.ws_manager,
                                       after=after, limit=limit, query=query, kind=kind, expected_workspace_root=workspace_root)
    except ChatApiServiceError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc
    except (OSError, UnicodeError) as exc:
        logger.exception("Failed to read the attachment inventory")
        raise HTTPException(status_code=500, detail=t_api("chat.resources_storage_failed", error_type=type(exc).__name__)) from exc


@router.get("/api/conversations/{conversation_id}/background-commands/{command_id}")
async def background_command(
    conversation_id: str, command_id: str, session_id: str = Query(..., min_length=1),
    cursor: int = Query(0, ge=0), max_chars: int = Query(20000, ge=1, le=100000),
) -> dict:
    session = _state.ws_manager.get_session(session_id)
    if session is None:
        raise HTTPException(status_code=404, detail="Session is not connected.")
    try:
        return await run_in_threadpool(
            background_command_detail,
            session,
            conversation_id,
            command_id,
            cursor=cursor,
            max_chars=max_chars,
            ws_manager=_state.ws_manager,
        )
    except ChatApiServiceError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc
    except (OSError, ValueError) as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@router.post("/api/conversations/{conversation_id}/background-commands/{command_id}/stop")
async def stop_background_command(
    conversation_id: str, command_id: str, session_id: str = Query(..., min_length=1),
) -> dict:
    session = _state.ws_manager.get_session(session_id)
    if session is None:
        raise HTTPException(status_code=404, detail="Session is not connected.")
    try:
        scope = resolve_command_scope(session, {"conversation_id": conversation_id})
        resolved = resolve_background_command_owner(
            session,
            scope.conversation_id,
            command_id,
            ws_manager=_state.ws_manager,
        )
        if resolved is None:
            from backend.services.conversation_resources_service import stop_persisted_background_command

            stopped, reconciled = await run_in_threadpool(
                stop_persisted_background_command,
                session,
                scope.conversation_id,
                command_id,
                ws_manager=_state.ws_manager,
            )
            if reconciled is not None and stopped:
                emit_recovered = getattr(
                    getattr(session, "session_lifecycle", None),
                    "_emit_recovered_background_tasks",
                    None,
                )
                if callable(emit_recovered):
                    await emit_recovered([reconciled])
        else:
            owner, _command = resolved
            stopped = await owner.background_manager.cancel(command_id, conversation_id=scope.conversation_id)
        detail = await run_in_threadpool(
            background_command_detail,
            session,
            scope.conversation_id,
            command_id,
            cursor=0,
            max_chars=20000,
            ws_manager=_state.ws_manager,
        )
        return {**detail, "stopped": stopped}
    except ChatApiServiceError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc
    except (OSError, ValueError) as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc

@router.get("/api/conversations/{conversation_id}/messages")
async def conversation_messages(
    conversation_id: str,
    session_id: str = Query(..., min_length=1),
    before_message_id: str = Query(""),
    limit: int = Query(80, ge=1, le=200),
) -> dict:
    session = _state.ws_manager.get_session(session_id)
    if session is None:
        raise HTTPException(status_code=404, detail="Session not found")
    try:
        if hasattr(session.conversation_repo, "get_conversation_view"):
            view = await run_in_threadpool(
                session.conversation_repo.get_conversation_view,
                conversation_id,
                limit=limit,
                before_message_id=before_message_id,
            )
            if view is None:
                raise HTTPException(status_code=404, detail="Conversation not found")
            page = {
                "conversation_id": conversation_id,
                "revision": view["revision"],
                "transcript": view["transcript"],
                "transcript_page": view["transcript_page"],
            }
            workspace_root = view.get("execution_cwd") or view.get("workspace_root") or ""
        else:
            page = await run_in_threadpool(
                session.conversation_repo.get_transcript_page,
                conversation_id,
                limit=limit,
                before_message_id=before_message_id,
            )
            if page is None:
                raise HTTPException(status_code=404, detail="Conversation not found")
            workspace_root = page.get("execution_cwd") or page.get("workspace_root") or ""
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    return await run_in_threadpool(
        restore_tool_artifact_sources,
        page,
        session.artifact_store,
        conversation_id=conversation_id,
        workspace_root=workspace_root,
    )

@router.get("/api/conversations/{conversation_id}/messages/{message_id}/tools")
async def conversation_message_tools(
    conversation_id: str, message_id: str,
    session_id: str = Query(..., min_length=1), before: int = Query(..., ge=0),
    limit: int = Query(40, ge=1, le=200),
    revision: str = Query("", max_length=64),
) -> dict:
    session = _state.ws_manager.get_session(session_id)
    if session is None:
        raise HTTPException(status_code=404, detail="Session not found")
    try:
        page = await run_in_threadpool(session.conversation_repo.get_message_tool_items,
                                      conversation_id, message_id, before=before, limit=limit, revision=revision)
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    if page is None:
        raise HTTPException(status_code=404, detail="Message not found")
    return page


@router.get("/api/conversations/{conversation_id}/messages/{message_id}/turn-diff")
async def conversation_message_turn_diff(
    conversation_id: str, message_id: str,
    session_id: str = Query(..., min_length=1), turn_id: str = Query(..., min_length=1, max_length=1_024),
    revision: int | None = Query(None, ge=0),
) -> dict:
    session = _state.ws_manager.get_session(session_id)
    if session is None:
        raise HTTPException(status_code=404, detail="Session not found")
    try:
        result = await run_in_threadpool(session.conversation_repo.get_message_turn_diff,
                                        conversation_id, message_id, turn_id=turn_id, revision=revision)
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    if result is None:
        raise HTTPException(status_code=404, detail="Turn diff not found")
    return result


async def chat(request: ChatRequest) -> ChatResponse:
    """Legacy in-process chat helper; not a desktop HTTP route."""
    return ChatResponse(
        **(
            await run_rest_chat(
                message=request.message,
                max_iterations=request.max_iterations,
                conversation_id=request.conversation_id,
                bootstrap=_state.bootstrap,
                query_engine=QueryEngine(),
            )
        )
    )


def _validate_conversation_id(conversation_id: str, *, allow_empty: bool = False) -> str:
    clean_id = str(conversation_id or "").strip()
    if not clean_id:
        if allow_empty:
            return ""
        raise HTTPException(status_code=400, detail="conversation_id is required.")
    if not CONVERSATION_ID_PATTERN.fullmatch(clean_id):
        raise HTTPException(status_code=400, detail="Invalid conversation_id.")
    return clean_id


@router.post("/api/uploads", response_model=UploadResponse)
async def upload_document(
    request: Request,
    session_id: str = Query(..., min_length=1),
    conversation_id: str = Query(""),
    workspace_root: str = Query(""),
    file: UploadFile = File(...),
) -> UploadResponse:
    """Upload a document into one fixed conversation owner."""
    try:
        clean_conversation_id = _validate_conversation_id(conversation_id, allow_empty=True)
        # Reserve the owner on the ASGI event-loop thread before the first
        # await. Conversation switches during body transfer or parsing can no
        # longer move the attachment into a different chat.
        upload_context = reserve_attachment_upload_context(
            session_id=session_id,
            conversation_id=clean_conversation_id,
            workspace_root=workspace_root,
            ws_manager=_state.ws_manager,
            attachment_store=_get_attachment_store(),
        )
    except HTTPException:
        await file.close()
        raise
    except ChatApiServiceError as exc:
        await file.close()
        raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc

    # Read in bounded chunks and reject early once the same 50 MB limit the
    # attachment store enforces is exceeded, instead of pulling an unbounded
    # body fully into memory (and then base64/vectorizing it) before the store's
    # post-hoc size check runs. Closes the upload OOM window.
    upload_task: asyncio.Task[dict] | None = None
    client_aborted = False

    def _cleanup_aborted_upload(finished: asyncio.Task[dict]) -> None:
        if finished.cancelled():
            return
        try:
            result = finished.result()
        except Exception:
            return
        aborted_artifact_id = str(result.get("artifact_id") or "").strip() if isinstance(result, dict) else ""
        if not aborted_artifact_id:
            return
        try:
            upload_context.attachment_store.delete_one(
                aborted_artifact_id,
                conversation_id=upload_context.conversation_id,
                workspace_root=str(upload_context.workspace_root or ""),
            )
            if upload_context.artifact_store is not None and callable(getattr(upload_context.artifact_store, "delete_one", None)):
                upload_context.artifact_store.delete_one(
                    aborted_artifact_id,
                    conversation_id=upload_context.conversation_id,
                    workspace_root=str(upload_context.workspace_root or ""),
                )
        except Exception:
            logger.debug("Failed to clean up aborted upload %s", aborted_artifact_id, exc_info=True)

    try:
        chunks: list[bytes] = []
        total = 0
        while True:
            chunk = await file.read(_UPLOAD_READ_CHUNK)
            if not chunk:
                break
            total += len(chunk)
            if total > MAX_ATTACHMENT_CONTENT_BYTES:
                raise HTTPException(status_code=413, detail="Upload exceeds the 50 MB limit.")
            chunks.append(chunk)
        if await request.is_disconnected():
            client_aborted = True
            raise HTTPException(status_code=499, detail="Upload cancelled by client.")
        raw_content = b"".join(chunks)
        try:
            # PDF/Office/archive extraction is synchronous and can be CPU or disk
            # intensive. Keep it off the ASGI event loop so an upload cannot starve
            # WebSocket heartbeat/reconnect traffic for the same desktop session.
            def persist_upload() -> dict:
                try:
                    return upload_document_payload(
                        context=upload_context,
                        file_name=file.filename,
                        raw_content=raw_content,
                    )
                finally:
                    upload_context.release()

            # Cancelling the HTTP request does not stop a parsing thread. Its
            # owner reservation must remain live until its final disk write,
            # and if the client cancelled mid-flight we delete the orphan upload
            # once persistence completes.
            upload_task = asyncio.create_task(run_in_threadpool(persist_upload))
            upload_task.add_done_callback(_consume_task_result)
            try:
                payload = await asyncio.shield(upload_task)
            except asyncio.CancelledError:
                client_aborted = True
                if upload_task.done():
                    _cleanup_aborted_upload(upload_task)
                else:
                    upload_task.add_done_callback(_cleanup_aborted_upload)
                raise
            if await request.is_disconnected():
                client_aborted = True
                aborted_id = str(payload.get("artifact_id") or "").strip() if isinstance(payload, dict) else ""
                if aborted_id:
                    await run_in_threadpool(
                        upload_context.attachment_store.delete_one,
                        aborted_id,
                        conversation_id=upload_context.conversation_id,
                        workspace_root=str(upload_context.workspace_root or ""),
                    )
                    if upload_context.artifact_store is not None and callable(getattr(upload_context.artifact_store, "delete_one", None)):
                        await run_in_threadpool(
                            upload_context.artifact_store.delete_one,
                            aborted_id,
                            conversation_id=upload_context.conversation_id,
                            workspace_root=str(upload_context.workspace_root or ""),
                        )
                raise HTTPException(status_code=499, detail="Upload cancelled by client.")
        except ChatApiServiceError as exc:
            raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc
    finally:
        if upload_task is None:
            upload_context.release()
        await file.close()

    return UploadResponse(**payload)


@router.delete("/api/uploads/{artifact_id}")
async def delete_uploaded_attachment(
    artifact_id: str,
    session_id: str = Query(..., min_length=1),
    conversation_id: str = Query(..., min_length=1),
    workspace_root: str = Query(""),
    queued_message_id: str = "",
) -> dict[str, object]:
    """Delete one unreferenced or draft uploaded attachment for a session owner."""
    clean_conversation_id = _validate_conversation_id(conversation_id)
    try:
        return await run_in_threadpool(
            delete_uploaded_attachment_payload,
            session_id=session_id,
            conversation_id=clean_conversation_id,
            artifact_id=artifact_id,
            workspace_root=workspace_root,
            queued_message_id=queued_message_id,
            ws_manager=_state.ws_manager,
            attachment_store=_get_attachment_store(),
        )
    except ChatApiServiceError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc


@router.get("/api/attachments/preview")
async def preview_attachment(
    session_id: str = Query(..., min_length=1),
    conversation_id: str = Query(..., min_length=1),
    artifact_id: str = Query(..., min_length=1),
) -> dict[str, object]:
    """Return a bounded, session-owned attachment preview over HTTP."""
    clean_conversation_id = _validate_conversation_id(conversation_id)
    try:
        return await run_in_threadpool(
            attachment_preview_payload,
            session_id=session_id,
            conversation_id=clean_conversation_id,
            artifact_id=artifact_id,
            ws_manager=_state.ws_manager,
            attachment_store=_get_attachment_store(),
        )
    except ChatApiServiceError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc
    except (OSError, ValueError, UnicodeError) as exc:
        logger.exception("Failed to read the requested stored attachment")
        raise HTTPException(status_code=500, detail=t_api("chat.attachment_storage_failed", error_type=type(exc).__name__)) from exc


def _is_ascii_digits(value: str) -> bool:
    return bool(value) and value.isascii() and value.isdigit()


def _parse_byte_range(
    value: str,
    total: int,
) -> tuple[Literal["none", "range", "unsatisfiable"], tuple[int, int] | None]:
    raw = str(value or "").strip()
    if not raw.startswith("bytes=") or "," in raw:
        return "none", None
    spec = raw[6:].strip()
    if not spec:
        return "none", None
    start_text, separator, end_text = spec.partition("-")
    if not separator:
        return "none", None
    if not start_text:
        if not _is_ascii_digits(end_text):
            return "none", None
        suffix = int(end_text)
        if suffix <= 0 or total <= 0:
            return "unsatisfiable", None
        return "range", (max(0, total - suffix), total - 1)
    if not _is_ascii_digits(start_text):
        return "none", None
    start = int(start_text)
    if end_text:
        if not _is_ascii_digits(end_text):
            return "none", None
        end = int(end_text)
        if end < start:
            return "none", None
    if total <= 0 or start >= total:
        return "unsatisfiable", None
    resolved_end = min(int(end_text), total - 1) if end_text else total - 1
    return "range", (start, resolved_end)


def _native_body_response(
    request: Request,
    *,
    body: bytes,
    media_type: str,
    file_name: str,
    download: bool = False,
) -> Response:
    total = len(body)
    inline_media = media_type == "application/pdf" or media_type in AUDIO_MEDIA_EXTENSIONS or media_type in {
        "image/png", "image/jpeg", "image/gif", "image/webp", "image/bmp", "image/avif",
    }
    disposition = "inline" if inline_media and not download else "attachment"
    headers = {
        "Accept-Ranges": "bytes",
        "Cache-Control": "private, max-age=300",
        "Content-Disposition": f"{disposition}; filename*=UTF-8''{quote(file_name, safe='')}",
        "X-Content-Type-Options": "nosniff",
    }
    kind, selected = _parse_byte_range(request.headers.get("range", ""), total)
    if kind == "unsatisfiable":
        return Response(
            content=b"",
            status_code=416,
            headers={
                "Accept-Ranges": "bytes",
                "Cache-Control": "private, max-age=300",
                "Content-Range": f"bytes */{total}",
                "Content-Length": "0",
                "X-Content-Type-Options": "nosniff",
            },
        )
    if kind == "none" or selected is None:
        headers["Content-Length"] = str(total)
        return Response(content=body, media_type=media_type, headers=headers)
    start, end = selected
    headers["Content-Range"] = f"bytes {start}-{end}/{total}"
    headers["Content-Length"] = str(end - start + 1)
    return Response(content=body[start:end + 1], status_code=206, media_type=media_type, headers=headers)


@router.get("/api/attachments/raw")
async def raw_attachment(
    request: Request,
    session_id: str = Query(..., min_length=1),
    conversation_id: str = Query(..., min_length=1),
    artifact_id: str = Query(..., min_length=1),
    asset_token: str | None = Query(None),
    download: bool = Query(False),
) -> Response:
    """Return the owner-scoped original for native preview or download."""
    # The HTTP auth middleware validates this short-lived token against the
    # session and artifact before routing the request. Keeping the query
    # parameter here makes that authorization boundary explicit.
    _ = asset_token
    clean_conversation_id = _validate_conversation_id(conversation_id)
    try:
        body, media_type, file_name = await run_in_threadpool(
            attachment_native_payload,
            session_id=session_id,
            conversation_id=clean_conversation_id,
            artifact_id=artifact_id,
            ws_manager=_state.ws_manager,
            attachment_store=_get_attachment_store(),
        )
    except ChatApiServiceError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc
    except (OSError, ValueError, UnicodeError) as exc:
        logger.exception("Failed to read the original stored attachment")
        raise HTTPException(status_code=500, detail=t_api("chat.attachment_storage_failed", error_type=type(exc).__name__)) from exc

    return _native_body_response(
        request,
        body=body,
        media_type=media_type,
        file_name=file_name,
        download=download,
    )


@router.get("/api/artifacts/raw")
async def raw_generated_artifact(
    request: Request,
    session_id: str = Query(..., min_length=1),
    conversation_id: str = Query(..., min_length=1),
    artifact_id: str = Query(..., min_length=1),
    asset_token: str | None = Query(None),
) -> Response:
    """Stream owner-scoped generated images and audio, including byte ranges."""

    _ = asset_token
    clean_conversation_id = _validate_conversation_id(conversation_id)
    try:
        body, media_type, file_name = await run_in_threadpool(
            generated_artifact_native_payload,
            session_id=session_id,
            conversation_id=clean_conversation_id,
            artifact_id=artifact_id,
            ws_manager=_state.ws_manager,
        )
    except ChatApiServiceError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc
    return _native_body_response(
        request,
        body=body,
        media_type=media_type,
        file_name=file_name,
    )


def _goal_session_owner(
    *,
    session_id: str,
    conversation_id: str,
    reject_archived: bool,
) -> tuple[Any, str, str]:
    session = _state.ws_manager.get_session(session_id)
    if session is None:
        raise HTTPException(status_code=404, detail=f"Session '{session_id}' is not connected.")
    clean_id = _validate_conversation_id(conversation_id)
    conversation = session.conversation_repo.get_conversation_summary(clean_id)
    if conversation is None:
        raise HTTPException(status_code=404, detail="The target conversation is not available.")
    if reject_archived and bool(getattr(conversation, "archived", False)):
        raise HTTPException(status_code=409, detail="Archived conversations cannot update goals.")
    workspace_root = str(
        session.session_lifecycle.workspace_root_for_conversation(conversation) or ""
    )
    return session, clean_id, workspace_root


@router.post("/api/goal-attachments/materialize", response_model=GoalMaterializeResponse)
async def materialize_goal_attachments(request: GoalMaterializeRequest) -> GoalMaterializeResponse:
    from backend.services.goal_attachment_service import materialize_goal_draft

    session, conversation_id, workspace_root = _goal_session_owner(
        session_id=request.session_id,
        conversation_id=request.conversation_id,
        reject_archived=True,
    )
    attachment_store = getattr(session, "attachment_store", None) or _get_attachment_store()
    try:
        payload = await run_in_threadpool(
            materialize_goal_draft,
            conversation_id=conversation_id,
            workspace_root=workspace_root,
            objective=request.objective,
            pasted_text_attachments=[item.model_dump() for item in request.pasted_text_attachments],
            image_attachments=[item.model_dump() for item in request.image_attachments],
            attachment_store=attachment_store,
        )
    except ChatApiServiceError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc
    return GoalMaterializeResponse(**payload)


@router.post("/api/goal-attachments/resolve", response_model=GoalResolveResponse)
async def resolve_goal_attachments(request: GoalResolveRequest) -> GoalResolveResponse:
    from backend.services.goal_attachment_service import resolve_goal_objective

    _session, conversation_id, workspace_root = _goal_session_owner(
        session_id=request.session_id,
        conversation_id=request.conversation_id,
        reject_archived=False,
    )
    try:
        payload = await run_in_threadpool(
            resolve_goal_objective,
            conversation_id=conversation_id,
            workspace_root=workspace_root,
            objective=request.objective,
        )
    except ChatApiServiceError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc
    return GoalResolveResponse(**payload)


@router.post("/api/goal-attachments/cleanup", response_model=GoalCleanupResponse)
async def cleanup_goal_attachments(request: GoalCleanupRequest) -> GoalCleanupResponse:
    from backend.services.goal_attachment_service import cleanup_goal_attachment_directory

    _session, conversation_id, workspace_root = _goal_session_owner(
        session_id=request.session_id,
        conversation_id=request.conversation_id,
        reject_archived=False,
    )
    removed = await run_in_threadpool(
        cleanup_goal_attachment_directory,
        conversation_id=conversation_id,
        workspace_root=workspace_root,
        attachment_directory=request.attachment_directory,
    )
    return GoalCleanupResponse(removed=removed)

