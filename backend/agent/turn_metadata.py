"""Optional Codex workspace metadata. See app_server/NOTICE.source-turn-metadata."""
from __future__ import annotations

import asyncio
import re

from backend.agent.environment_selection import bind_tool_execution_environment, close_tool_execution_environment
from backend.environments.errors import ExecutorError
from backend.permissions.context import ToolExecutionContext
from backend.workspace.executor_service import ExecutorWorkspaceService


async def _git_root(service: ExecutorWorkspaceService):
    # git-utils/src/info.rs::find_ancestor_git_entry accepts worktree files
    # and skips incomplete .git directories. Keep all reads on this lease.
    cursor = service.cwd
    while True:
        marker = cursor.joinpath(".git")
        if not service.scope.resolve_access(marker).can_read:
            return None
        info = await service.metadata(marker)
        if info is not None and (not info["isDirectory"] or await service.metadata(marker.joinpath("HEAD"))):
            return cursor
        if cursor.parent == cursor:
            return None
        cursor = cursor.parent


async def _git_output(service: ExecutorWorkspaceService, *args: str) -> bytes | None:
    from backend.workspace.executor_git import run_executor_git_metadata

    try:
        result = await run_executor_git_metadata(service, args)
    except (ExecutorError, OSError, ValueError):
        return None
    return result.stdout if result.returncode == 0 else None


async def enrich_turn_workspaces(run, permission, environment) -> None:
    """Publish one complete snapshot without delaying the first provider request."""
    context = bind_tool_execution_environment(ToolExecutionContext(permission=permission, run_context=run), environment)
    try:
        async with ExecutorWorkspaceService(context) as service:
            root = await _git_root(service)
            if root is None:
                return
            async with asyncio.TaskGroup() as group:
                head = group.create_task(_git_output(service, "rev-parse", "HEAD"))
                changes = group.create_task(_git_output(service, "status", "--porcelain"))
            workspace = {}
            if (sha := head.result()) and re.fullmatch(rb"[0-9a-f]{40}(?:[0-9a-f]{24})?", sha.strip()):
                workspace["latest_git_commit_hash"] = sha.strip().decode("ascii")
            if changes.result() is not None:
                workspace["has_changes"] = bool(changes.result())
            if workspace:
                run.responses_workspaces[root.native] = workspace
    except (ExecutorError, OSError, ValueError):
        # This optional diagnostic has no fallback to host access.
        return
    finally:
        await close_tool_execution_environment(context)
