"""Local named projects and their explicitly selected source folders."""
from __future__ import annotations
import logging
import shutil
from pathlib import Path
from uuid import uuid4
from typing import Any, Literal
from fastapi import APIRouter, HTTPException, Query, Response
from pydantic import BaseModel, Field, model_validator
from backend.async_cleanup import to_thread_cancel_safe
from backend.workspace.recent_projects import RecentProjectStore
from backend.workspace.trust import (
    is_workspace_trusted,
    project_trust_level_from_user_config,
    trust_created_task_directory,
    untrust_created_task_directory,
)
from backend.workspace.delivery import run_delivery_command
from backend.atomic_io import canonical_file_path_key
from backend.services.thread_metadata_service import publish_project_metadata as _publish
from backend.services.project_git_inventory_service import is_local_project_git_path, project_git_inventory
from . import _state

router = APIRouter()
logger = logging.getLogger(__name__)

_MAX_SOURCE_FOLDERS = 64
_MAX_PATH_LENGTH = 4096


class IconProjectMarker(BaseModel):
    kind: Literal["icon"]
    icon: Literal["bar-chart", "book", "brain", "currency-dollar", "customize", "desk-globe", "dumbbell", "edit", "flask", "folder", "function", "globe", "graduation-cap", "health", "heart", "kettlebell", "logs", "lotus", "music", "palette", "paw", "plane", "plant", "popcorn", "scale", "stethoscope", "suitcase", "terminal", "wrench", "writing"]


class EmojiProjectMarker(BaseModel):
    kind: Literal["emoji"]
    emoji: str = Field(min_length=1, max_length=32)


class ProjectAppearance(BaseModel):
    color: Literal["black", "blue", "green", "orange", "pink", "purple", "red", "yellow"]
    marker: IconProjectMarker | EmojiProjectMarker = Field(discriminator="kind")


class ProjectCreate(BaseModel):
    name: str = Field(default="", max_length=120)
    source_folders: list[str] = Field(default_factory=list, max_length=_MAX_SOURCE_FOLDERS)
    # Onboarding passes an explicit preference. Ordinary managed projects require Git.
    initialize_git_repository: bool | None = None
    appearance: ProjectAppearance | None = None


class ProjectUpdate(BaseModel):
    path: str = Field(min_length=1, max_length=_MAX_PATH_LENGTH)
    name: str | None = Field(default=None, min_length=1, max_length=120)
    source_folders: list[str] | None = Field(default=None, max_length=_MAX_SOURCE_FOLDERS)
    pinned: bool | None = None
    appearance: ProjectAppearance | None = None

    @model_validator(mode="after")
    def nonnull_updates(self):
        for field in ("name", "source_folders", "pinned"):
            if field in self.model_fields_set and getattr(self, field) is None: raise ValueError(f"{field} cannot be null")
        return self


def _accepted_folders(folders: list[str]) -> list[str]:
    accepted = []
    for folder in folders:
        if not isinstance(folder, str) or len(folder) > _MAX_PATH_LENGTH:
            raise HTTPException(422, "Source folder path is invalid or too long.")
        path = Path(folder).expanduser().resolve()
        if not path.is_dir(): raise HTTPException(409, f"Source folder does not exist: {path}")
        # A declared restricted project may be listed. It receives no trust
        # grant, execution roots or Git inventory privileges from registration.
        if not is_workspace_trusted(path) and project_trust_level_from_user_config(path) != "untrusted":
            raise HTTPException(403, f"Source folder is not trusted: {path}")
        accepted.append(str(path))
    return accepted


def _cleanup_managed_workspace(root_path: str | Path) -> None:
    root = Path(root_path)
    try:
        untrust_created_task_directory(root)
    except Exception:
        pass
    container = root.parent
    if container.exists():
        shutil.rmtree(container, ignore_errors=True)


async def _create_managed_workspace(store: RecentProjectStore, *, initialize_git_repository: bool | None = None) -> str:
    root = store._store_path.parent / "projects" / str(uuid4()) / "workspace"
    created_dir = False
    try:
        await to_thread_cancel_safe(lambda: root.mkdir(parents=True))
        created_dir = True
        if initialize_git_repository is not False:
            try:
                await run_delivery_command(root, ["git", "init", "-b", "main"])
            except (HTTPException, OSError, TimeoutError) as error:
                # Desktop 49173 initializeDefaultWorkspace tolerates unavailable Git.
                if initialize_git_repository is None:
                    raise
                logger.warning("Failed to initialize default workspace git repository: %s", error)
        await to_thread_cancel_safe(trust_created_task_directory, root)
        return str(root.resolve())
    except BaseException:
        if created_dir:
            await to_thread_cancel_safe(_cleanup_managed_workspace, root)
        raise


def _update_error_status_code(error: ValueError) -> int:
    message = str(error).lower()
    if any(token in message for token in ("already belongs", "already exists", "conflict", "duplicate")):
        return 409
    if any(token in message for token in ("not found", "does not exist", "unknown project")):
        return 404
    return 400


@router.get("/api/projects")
def list_projects(response: Response) -> dict[str, Any]:
    response.headers["Cache-Control"] = "no-store"
    return {"projects": [project.to_dict() for project in RecentProjectStore().list()]}


@router.get("/api/workspace/trust-state")
def workspace_trust_state(
    response: Response,
    path: str = Query(min_length=1, max_length=_MAX_PATH_LENGTH),
) -> dict[str, Any]:
    """Expose config.toml `[projects.<path>].trust_level` for the consent dialog.

    Codex opens its ProjectFolderConsentDialog in an untrusted variant when the
    folder is explicitly marked untrusted in config.toml; the renderer needs
    that declaration before rendering the trust/restricted action.
    """
    response.headers["Cache-Control"] = "no-store"
    root = Path(path).expanduser().resolve()
    return {
        "path": str(root),
        "trustLevel": project_trust_level_from_user_config(root),
        "trusted": is_workspace_trusted(root),
    }


def _inventory_project(project_path: str) -> tuple[str, tuple[str, ...]]:
    if not is_local_project_git_path(project_path):
        raise HTTPException(422, "Project Git inventory requires a local registered project.")
    identity = canonical_file_path_key(project_path)
    project = next((project for project in RecentProjectStore().list()
                    if is_local_project_git_path(project.path) and canonical_file_path_key(project.path) == identity), None)
    if project is None:
        raise HTTPException(404, "Project not found.")
    roots = project.workspace_roots
    if not all(is_local_project_git_path(root) for root in roots):
        raise HTTPException(422, "Project Git inventory requires local source folders.")
    for root in roots:
        if not is_workspace_trusted(Path(root)):
            raise HTTPException(403, f"Source folder is not trusted: {root}")
    return project.path, roots


@router.get("/api/projects/git-origins")
async def project_git_origins(response: Response, project_path: str = Query(min_length=1, max_length=_MAX_PATH_LENGTH),
                              force_refresh: bool = False) -> dict[str, Any]:
    response.headers["Cache-Control"] = "no-store"
    registered_path, roots = await to_thread_cancel_safe(_inventory_project, project_path)
    inventory = await to_thread_cancel_safe(project_git_inventory.inventory, registered_path, roots, force_refresh=force_refresh)
    current = await to_thread_cancel_safe(_inventory_project, project_path)
    if current != (registered_path, roots):
        raise HTTPException(409, "Project source folders changed during Git discovery.")
    return inventory


@router.post("/api/projects")
async def create_project(request: ProjectCreate) -> dict[str, Any]:
    name = request.name.strip()
    folders = await to_thread_cancel_safe(_accepted_folders, request.source_folders)
    store = RecentProjectStore()
    managed_root = None
    if not folders:
        managed_root = await _create_managed_workspace(store, initialize_git_repository=request.initialize_git_repository)
    try:
        project = await to_thread_cancel_safe(
            store.create,
            name,
            folders,
            request.appearance.model_dump(exclude_none=True) if request.appearance else None,
            managed_workspace_root=managed_root,
        )
    except ValueError as error:
        if managed_root is not None:
            await to_thread_cancel_safe(_cleanup_managed_workspace, managed_root)
        raise HTTPException(409, str(error)) from error
    except BaseException:
        if managed_root is not None:
            await to_thread_cancel_safe(_cleanup_managed_workspace, managed_root)
        raise
    project_git_inventory.invalidate()
    return {"project": project.to_dict(), **await _publish()}


@router.patch("/api/projects")
async def update_project(request: ProjectUpdate) -> dict[str, Any]:
    updates = request.model_dump(exclude_unset=True, exclude={"path"})
    store = RecentProjectStore()
    if "name" in updates:
        updates["name"] = updates["name"].strip()
        if not updates["name"]: raise HTTPException(422, "Project name is required.")
    if "source_folders" in updates:
        updates["source_folders"] = await to_thread_cancel_safe(_accepted_folders, updates["source_folders"])
    created_managed_root: str | None = None
    if updates.get("source_folders") == []:
        projects = await to_thread_cancel_safe(store.list)
        project = next((project for project in projects if canonical_file_path_key(project.path) == canonical_file_path_key(request.path)), None)
        if project is None: raise HTTPException(404, "Project not found.")
        if project.managed_workspace_root is None:
            created_managed_root = await _create_managed_workspace(store)
            updates["managed_workspace_root"] = created_managed_root
    try:
        project = await to_thread_cancel_safe(store.update, request.path, updates)
    except ValueError as error:
        if created_managed_root is not None:
            await to_thread_cancel_safe(_cleanup_managed_workspace, created_managed_root)
        raise HTTPException(_update_error_status_code(error), str(error)) from error
    except BaseException:
        if created_managed_root is not None:
            await to_thread_cancel_safe(_cleanup_managed_workspace, created_managed_root)
        raise
    if "source_folders" in updates:
        project_git_inventory.invalidate()
    return {"project": project.to_dict(), **await _publish()}
