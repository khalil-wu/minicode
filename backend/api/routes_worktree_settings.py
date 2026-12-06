"""Settings and lifecycle actions for host-local managed worktrees."""
import logging

from fastapi import APIRouter, HTTPException, Response
from pydantic import BaseModel, ConfigDict

from backend.api import _state
from backend.async_cleanup import to_thread_cancel_safe
from backend.services.worktree_settings_service import (
    WorktreePreferences, default_worktree_root, get_worktree_preferences,
    list_managed_worktrees, remove_managed_worktree, update_worktree_preferences,
    WorktreeCreationPreference, WorktreeRepository,
    list_worktree_repository_preferences, update_worktree_repository_preference,
)


logger = logging.getLogger(__name__)
router = APIRouter()


@router.get("/api/settings/worktrees")
def get_worktree_settings(response: Response) -> dict:
    response.headers["Cache-Control"] = "no-store"
    return {**get_worktree_preferences().model_dump(), "default_worktree_root": str(default_worktree_root())}


@router.put("/api/settings/worktrees")
def put_worktree_settings(request: WorktreePreferences, response: Response) -> dict:
    response.headers["Cache-Control"] = "no-store"
    if "repository_preferences" in request.model_fields_set:
        raise HTTPException(400, "Use the repository preference endpoint to update repository rules")
    try:
        preferences = update_worktree_preferences(request)
    except OSError as error:
        logger.warning("Failed to save worktree preferences: %s", error)
        raise HTTPException(500, "Failed to save worktree preferences") from error
    return {**preferences.model_dump(), "default_worktree_root": str(default_worktree_root())}


class WorktreeRepositoryPreferenceRequest(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")
    repository: WorktreeRepository
    preference: WorktreeCreationPreference | None
    cwd: str | None = None


@router.get("/api/settings/worktrees/repositories")
def get_worktree_repositories(response: Response) -> dict:
    response.headers["Cache-Control"] = "no-store"
    return {"repositories": list_worktree_repository_preferences()}


@router.put("/api/settings/worktrees/repositories")
def put_worktree_repository(request: WorktreeRepositoryPreferenceRequest, response: Response) -> dict:
    response.headers["Cache-Control"] = "no-store"
    try:
        update_worktree_repository_preference(request.repository, request.preference, cwd=request.cwd)
    except ValueError as error:
        raise HTTPException(409, str(error)) from error
    except OSError as error:
        logger.warning("Failed to save repository worktree preference: %s", error)
        raise HTTPException(500, "Failed to save repository worktree preference") from error
    return {"repositories": list_worktree_repository_preferences()}


@router.get("/api/settings/worktrees/managed")
def get_managed_worktrees(response: Response) -> dict:
    response.headers["Cache-Control"] = "no-store"
    return {"worktrees": list_managed_worktrees(ws_manager=_state.ws_manager)}


class WorktreeRemovalRequest(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")
    path: str
    force: bool = False


@router.post("/api/settings/worktrees/remove")
async def remove_worktree(request: WorktreeRemovalRequest) -> dict:
    try:
        remove_kwargs = {"ws_manager": _state.ws_manager, "archive_conversations": True}
        if request.force:
            remove_kwargs["force"] = True
        result = await to_thread_cancel_safe(
            remove_managed_worktree,
            request.path,
            **remove_kwargs,
        )
    except OSError as error:
        logger.warning("Failed to remove managed worktree %s: %s", request.path, error)
        raise HTTPException(500, "Failed to remove worktree") from error
    ws_manager = _state.ws_manager
    if result.get("removed") and result.get("archived_conversation_ids") and ws_manager is not None:
        for session in ws_manager.iter_sessions():
            if not getattr(session, "is_connected", False):
                continue
            try:
                await session.send_conversation_list()
            except Exception:
                logger.exception(
                    "Failed to broadcast conversation list after archiving worktree chats for session %s",
                    getattr(session, "session_id", ""),
                )
    return result
