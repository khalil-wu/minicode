"""Desktop-only operations dispatched on the host that owns the window."""
from __future__ import annotations

import asyncio
import hmac
import json
import os
from pathlib import Path
import shutil
import stat

import httpx
from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel

from backend.api import _state
from backend.async_cleanup import _consume_task_result
from backend.attachments.store import MAX_ATTACHMENT_CONTENT_BYTES
from backend.atomic_io import atomic_write_text, file_mutation_locks
from backend.security.sensitive_files import is_protected_write_path
from backend.services.chat_api_service import ChatApiServiceError, reserve_attachment_upload_context, upload_document_payload
from backend.services.tool_registry_factory import get_attachment_store
from backend.services.workspace_api_service import workspace_search_payload
from backend.workspace.service import WorkspaceService
from backend.workspace.trust import TRUSTED_WORKSPACES_FILE, trusted_workspace_roots

from .terminal import NativeTerminals


class NativeRequest(BaseModel):
    window_instance_id: str
    window_owner_id: str
    window_binding_token: str
    channel: str
    args: list


def _service(path: str) -> tuple[WorkspaceService, Path]:
    target = Path(path).expanduser().resolve()
    roots = [root for root in trusted_workspace_roots() if target.is_relative_to(root)]
    if not roots:
        raise HTTPException(403, "remote path is outside the selected host's trusted workspaces")
    root = max(roots, key=lambda item: len(item.parts))
    return WorkspaceService(get_workspace_root=lambda: root), target


_FORBIDDEN_TRUST_EXACT_DIRS = (
    Path("/etc"),
    Path("/private"),
    Path("/private/etc"),
    Path("/var"),
    Path("/private/var"),
    Path("/usr"),
    Path("/bin"),
    Path("/sbin"),
    Path("/lib"),
    Path("/lib64"),
    Path("/opt"),
    Path("/root"),
    Path("/boot"),
    Path("/proc"),
    Path("/sys"),
    Path("/dev"),
    Path("/Users"),
    Path("/home"),
    Path("/System"),
    Path("/Library"),
    Path("/Applications"),
)


def _is_forbidden_trust_directory(
    target: Path,
    *,
    daemon_dir: Path | None = None,
    state_root: Path | None = None,
) -> bool:
    resolved_target = target.expanduser().resolve(strict=False)
    if resolved_target.parent == resolved_target:
        return True
    if _is_forbidden_remote_attachment_path(
        resolved_target,
        daemon_dir=daemon_dir,
        state_root=state_root,
    ):
        return True
    try:
        home = Path.home().resolve(strict=False)
        if resolved_target == home or home.is_relative_to(resolved_target):
            return True
    except OSError:
        pass
    for exact_dir in _FORBIDDEN_TRUST_EXACT_DIRS:
        try:
            if resolved_target == exact_dir or resolved_target == exact_dir.resolve(strict=False):
                return True
        except OSError:
            if resolved_target == exact_dir:
                return True
    return False


def _trust(
    path: str,
    *,
    daemon_dir: Path | None = None,
    state_root: Path | None = None,
) -> str:
    target = Path(path).expanduser().resolve(strict=True)
    if not target.is_dir():
        raise HTTPException(409, "remote workspace path is not a directory")
    if _is_forbidden_trust_directory(target, daemon_dir=daemon_dir, state_root=state_root):
        raise HTTPException(403, "refusing to trust a filesystem root, home, system, or protected directory")
    with file_mutation_locks([TRUSTED_WORKSPACES_FILE]):
        payload = json.loads(TRUSTED_WORKSPACES_FILE.read_text(encoding="utf-8")) if TRUSTED_WORKSPACES_FILE.exists() else []
        roots = payload if isinstance(payload, list) else payload["roots"]
        if str(target) not in roots:
            roots.append(str(target))
            TRUSTED_WORKSPACES_FILE.parent.mkdir(parents=True, exist_ok=True)
            atomic_write_text(TRUSTED_WORKSPACES_FILE, json.dumps(payload, ensure_ascii=False, indent=2))
    return str(target)


_SENSITIVE_REMOTE_HOME_SUBDIRS = (
    ".ssh",
    ".gnupg",
    ".aws",
    ".azure",
    ".kube",
    ".docker",
    ".codex",
    ".minicode",
    ".agents",
    ".config/gh",
    ".config/gcloud",
    ".config/op",
    ".config/aws",
    ".config/helm",
    ".config/stripe",
    ".config/hub",
    ".cargo",
    ".gem",
    ".m2",
    ".composer",
    ".password-store",
    "Library/Keychains",
    "Library/Application Support",
)
_SENSITIVE_REMOTE_HOME_FILES = (
    ".netrc",
    ".npmrc",
    ".pypirc",
    ".git-credentials",
    ".vault-token",
    ".env",
    ".zsh_history",
    ".bash_history",
    ".sh_history",
    ".python_history",
    ".psql_history",
    ".mysql_history",
    ".node_repl_history",
    ".lesshst",
    ".sqlite_history",
)
_SENSITIVE_SYSTEM_PATHS = (
    Path("/etc"),
    Path("/private/etc"),
    Path("/proc"),
    Path("/sys"),
    Path("/dev"),
    Path("/var/db"),
    Path("/private/var/db"),
    Path("/root"),
    Path("/boot"),
)


def _is_forbidden_remote_attachment_path(
    target: Path,
    *,
    daemon_dir: Path | None = None,
    state_root: Path | None = None,
) -> bool:
    if is_protected_write_path(target):
        return True
    try:
        resolved_target = target.expanduser().resolve(strict=False)
    except OSError:
        resolved_target = target
    if is_protected_write_path(resolved_target):
        return True
    for protected_root in (daemon_dir, state_root):
        if protected_root is not None:
            try:
                resolved_root = protected_root.expanduser().resolve(strict=False)
                if resolved_target == resolved_root or resolved_target.is_relative_to(resolved_root):
                    return True
            except OSError:
                pass
    try:
        home = Path.home().resolve(strict=False)
        for subdir in _SENSITIVE_REMOTE_HOME_SUBDIRS:
            sensitive_dir = (home / subdir).resolve(strict=False)
            raw_sensitive_dir = home / subdir
            if (
                resolved_target == raw_sensitive_dir
                or resolved_target.is_relative_to(raw_sensitive_dir)
                or resolved_target == sensitive_dir
                or resolved_target.is_relative_to(sensitive_dir)
            ):
                return True
        for filename in _SENSITIVE_REMOTE_HOME_FILES:
            if resolved_target == home / filename:
                return True
    except OSError:
        pass
    for sys_path in _SENSITIVE_SYSTEM_PATHS:
        try:
            resolved_sys = sys_path.resolve(strict=False)
            if (
                resolved_target == sys_path
                or resolved_target.is_relative_to(sys_path)
                or resolved_target == resolved_sys
                or resolved_target.is_relative_to(resolved_sys)
            ):
                return True
        except OSError:
            pass
    return False


_FOLDER_FILE_COUNT_LIMIT = 1000


# Source NOTICE: Codex desktop 26.1201.41126/build33981, app.asar
# .vite/build/early-bootstrap-404-dd4d5648f2632cdc.js, module77757.$mc (i1).
# Child directory-read errors propagate to the existing host HTTP error mapping.
def _count_folder_files(
    folder_path: str,
    *,
    daemon_dir: Path | None = None,
    state_root: Path | None = None,
) -> int | None:
    """Count regular files under a remote folder using the source traversal limits."""
    if not isinstance(folder_path, str) or not folder_path.strip():
        raise HTTPException(422, "folder path is required")
    target = Path(folder_path).expanduser().resolve(strict=True)
    if not target.is_dir():
        raise HTTPException(409, "remote attachment folder path is not a directory")
    if target.parent == target or _is_forbidden_remote_attachment_path(
        target, daemon_dir=daemon_dir, state_root=state_root
    ):
        raise HTTPException(403, "remote attachment folder path is a protected or sensitive host path")

    directories_remaining = _FOLDER_FILE_COUNT_LIMIT

    def walk(directory: Path, files_remaining: int) -> int | None:
        nonlocal directories_remaining
        entries = list(os.scandir(directory))
        count = 0
        for entry in entries:
            try:
                if entry.is_symlink():
                    continue
                if entry.is_file(follow_symlinks=False):
                    count += 1
                    if count == files_remaining:
                        return count
                    continue
                if not entry.is_dir(follow_symlinks=False):
                    continue
            except OSError:
                continue
            if directories_remaining == 0:
                return None
            directories_remaining -= 1
            child_count = walk(Path(entry.path), files_remaining - count)
            if child_count is None:
                return None
            count += child_count
            if count == files_remaining:
                break
        return count

    return walk(target, _FOLDER_FILE_COUNT_LIMIT)


def _directory_entries(
    path: str | None,
    directories_only: bool,
    *,
    daemon_dir: Path | None = None,
    state_root: Path | None = None,
) -> dict:
    directory = path.strip() if path and path.strip() else str(Path.home())
    target = Path(directory).expanduser()
    try:
        resolved_target = target.resolve(strict=True)
    except FileNotFoundError as exc:
        raise HTTPException(404, f"Directory not found: {target}") from exc
    if not resolved_target.is_dir():
        raise HTTPException(404, f"Directory not found: {target}")
    if _is_forbidden_remote_attachment_path(
        resolved_target,
        daemon_dir=daemon_dir,
        state_root=state_root,
    ):
        raise HTTPException(403, "remote directory path is a protected or sensitive host path")
    with os.scandir(resolved_target) as contents:
        entries = []
        for entry in contents:
            entry_path = Path(entry.path)
            if _is_forbidden_remote_attachment_path(
                entry_path,
                daemon_dir=daemon_dir,
                state_root=state_root,
            ):
                continue
            try:
                link_stat = os.lstat(entry.path)
                if stat.S_ISLNK(link_stat.st_mode):
                    resolved_entry = entry_path.resolve(strict=True)
                    if _is_forbidden_remote_attachment_path(
                        resolved_entry,
                        daemon_dir=daemon_dir,
                        state_root=state_root,
                    ):
                        continue
                    mode = resolved_entry.stat().st_mode
                else:
                    mode = link_stat.st_mode
            except OSError:
                # Source fs/readDirectory omits an entry whose target metadata
                # cannot be read, including a dangling directory link.
                continue
            directory_entry = stat.S_ISDIR(mode)
            entries.append({"name": entry.name, "path": str(target / entry.name), "type": "directory" if directory_entry else "file"})
    return {"directoryPath": directory, "parentPath": str(target.parent) if target.parent != target else None,
            "entries": [entry for entry in entries if not directories_only or entry["type"] == "directory"]}


class RemoteNative:
    def __init__(
        self,
        emit,
        bridge_endpoint: str,
        bridge_token: str,
        *,
        daemon_dir: Path | None = None,
        state_root: Path | None = None,
    ):
        self.terminals = NativeTerminals(emit)
        self.bridge_token = bridge_token
        self.daemon_dir = daemon_dir
        self.state_root = state_root
        self.bridge = httpx.AsyncClient(base_url=bridge_endpoint, headers={"authorization": f"Bearer {bridge_token}"}, timeout=30, trust_env=False)
        self.router = APIRouter(prefix="/api/desktop-host")
        self.router.add_api_route("/native", self.request, methods=["POST"])

    async def _binding(self, request: NativeRequest) -> None:
        response = await self.bridge.post("/v1/window-binding", json={
            "window_instance_id": request.window_instance_id, "window_owner_id": request.window_owner_id,
            "window_binding_token": request.window_binding_token,
        })
        if response.status_code != 200 or response.json().get("ok") is not True:
            raise HTTPException(403, "remote desktop window binding is no longer active")

    async def request(self, request: NativeRequest, http_request: Request):
        channel, args = request.channel.removeprefix("minicode:"), request.args
        if channel == "window:release":
            token = http_request.headers.get("x-minicode-desktop-lifecycle-token", "")
            if not hmac.compare_digest(token.encode(), self.bridge_token.encode()):
                raise HTTPException(403, "remote desktop lifecycle authority is required to release a window")
            await self.terminals.release_window(request.window_instance_id)
            return {"released": True}
        await self._binding(request)
        if channel == "workspace:directoryEntries":
            return await asyncio.to_thread(
                _directory_entries,
                args[0],
                args[1],
                daemon_dir=self.daemon_dir,
                state_root=self.state_root,
            )
        if channel == "workspace:trust":
            return await asyncio.to_thread(
                _trust,
                args[0],
                daemon_dir=self.daemon_dir,
                state_root=self.state_root,
            )
        if channel == "attachments:importRemoteFile":
            return await self._import_attachment(request, args[0])
        if channel == "attachments:countFolderFiles":
            folder_path = args[0] if args else ""
            try:
                return await asyncio.to_thread(
                    _count_folder_files,
                    folder_path,
                    daemon_dir=self.daemon_dir,
                    state_root=self.state_root,
                )
            except FileNotFoundError as exc:
                raise HTTPException(404, str(exc)) from exc
            except PermissionError as exc:
                raise HTTPException(403, str(exc)) from exc
            except OSError as exc:
                raise HTTPException(400, str(exc)) from exc
        if channel.startswith("pty:"):
            if channel == "pty:spawn":
                if not args[1]:
                    raise HTTPException(422, "remote terminal conversation owner is required")
                _service(args[0])
            return await self.terminals.request(channel.removeprefix("pty:"), args, request.window_instance_id)
        if channel == "env:detect":
            return {**{command: shutil.which(command) is not None for command in ("git", "python", "node", "docker", "ollama")},
                    "home": str(Path.home())}
        if channel == "openPreferredPath":
            _service(args[0])
            return {"openInEditor": True, "path": str(Path(args[0]).expanduser().resolve())}
        if channel in {"openPath", "revealPath"}:
            raise HTTPException(409, "use the selected host's MiniCode editor to open remote files")
        if channel.startswith("fs:"):
            return await asyncio.to_thread(self._filesystem, channel, args)
        raise HTTPException(404, f"unknown remote desktop operation: {channel}")

    async def _import_attachment(self, request: NativeRequest, source: dict) -> dict:
        session = _state.ws_manager.get_session(source["sessionId"])
        if session is None or (session.window_instance_id, session.window_owner_id) != (request.window_instance_id, request.window_owner_id):
            raise HTTPException(403, "remote attachment session belongs to another window")
        try:
            context = reserve_attachment_upload_context(session_id=source["sessionId"],
                conversation_id=source["conversationId"], workspace_root=source["workspaceRoot"],
                ws_manager=_state.ws_manager, attachment_store=get_attachment_store())
        except ChatApiServiceError as exc:
            raise HTTPException(exc.status_code, exc.detail) from exc

        def persist_import() -> dict:
            try:
                target = Path(source["path"]).expanduser().resolve(strict=True)
                if _is_forbidden_remote_attachment_path(
                    target,
                    daemon_dir=self.daemon_dir,
                    state_root=self.state_root,
                ):
                    raise HTTPException(403, "remote attachment path is a protected or sensitive host path")
                if not stat.S_ISREG(target.stat().st_mode):
                    raise HTTPException(409, "remote attachment path is not a regular file")
                with target.open("rb") as stream:
                    content = stream.read(MAX_ATTACHMENT_CONTENT_BYTES + 1)
                if len(content) > MAX_ATTACHMENT_CONTENT_BYTES:
                    raise HTTPException(413, "Upload exceeds the 50 MB limit.")
                payload = upload_document_payload(context=context, file_name=target.name, raw_content=content,
                    source_path=str(target))
                return {**payload, "source": {"path": str(target), "name": target.name,
                    "mediaType": payload["attachment"]["media_type"], "sizeBytes": len(content)}}
            except FileNotFoundError as exc:
                raise HTTPException(404, str(exc)) from exc
            except PermissionError as exc:
                raise HTTPException(403, str(exc)) from exc
            except OSError as exc:
                raise HTTPException(400, str(exc)) from exc
            finally:
                context.release()

        # The parsing thread owns its reservation until its actual final write,
        # even if the renderer closes or the native HTTP request is cancelled.
        task = asyncio.create_task(asyncio.to_thread(persist_import))
        task.add_done_callback(_consume_task_result)
        try:
            return await asyncio.shield(task)
        except ChatApiServiceError as exc:
            raise HTTPException(exc.status_code, exc.detail) from exc

    def _filesystem(self, channel: str, args: list):
        service, target = _service(args[0])
        relative = str(target.relative_to(service.workspace_root_path()))
        if channel == "fs:listTree":
            result = service.list_tree(relative).model_dump()
            root = service.workspace_root_path()
            result["requested_path"] = str(target)
            for entry in result["entries"]:
                entry["path"] = str(root / entry["path"])
            return result
        if channel == "fs:readFile":
            result = service.read_file(relative).model_dump()
            result["path"] = str(target)
            return result
        if channel == "fs:searchFiles":
            root, query, limit, kind = args
            return workspace_search_payload(root=Path(root).expanduser().resolve(), query=query, limit=limit,
                                            include_tests=True, kind=kind)
        if channel == "fs:deletePath":
            import send2trash

            service.ensure_not_workspace_root(target)
            service.ensure_write_allowed(target)
            recursive, confirmed = args[1:3]
            if target.is_dir() and recursive and not confirmed:
                count = sum(1 for _ in target.rglob("*"))
                if count > 50:
                    return {"needsConfirmation": True, "path": str(target), "entryCount": count}
            send2trash.send2trash(str(target))
            return {"deleted": True, "path": str(target)}
        raise HTTPException(404, f"unknown remote filesystem operation: {channel}")

    async def close(self) -> None:
        await self.terminals.close()
        await self.bridge.aclose()
