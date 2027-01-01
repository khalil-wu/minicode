"""Resolve the native account before an API adapter can see its conversation."""

from __future__ import annotations

import asyncio
from pathlib import Path
from typing import Any, Awaitable, Callable

from backend.async_cleanup import to_thread_cancel_safe


class CompactionOwnerError(RuntimeError):
    """Compaction cannot use the API provider for this conversation."""


async def run_official_compaction(
    current: Any,
    binding: dict[str, Any],
    *,
    focus: str,
    on_started: Callable[[], Awaitable[None]] | None = None,
) -> None:
    from backend.official_agents.compaction import NativeCompactionUnavailable, compact_official_session
    from backend.services.official_agents_service import get_official_agents_service

    if focus:
        raise CompactionOwnerError("official_focus")
    if binding.get("provider") not in {"codex", "antigravity"} or not binding.get("native_session_id"):
        raise CompactionOwnerError("official_managed")
    cwd = current.execution_cwd or current.worktree_path or current.workspace_root
    if not cwd or cwd.startswith("file:") or not Path(cwd).is_dir():
        raise CompactionOwnerError("owner_unavailable")
    service = get_official_agents_service()
    task = asyncio.current_task()

    async def stop() -> None:
        if task is not None and task is not asyncio.current_task() and not task.done():
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)

    try:
        spec = await service.turn_launch_spec(binding, cwd)
        spec["permission_mode"] = current.permission_mode
        # As on restart, the ACP runtime verifies the selected effort against
        # the live session's configOptions, not the default API model.
        if binding.get("reasoning_effort"):
            spec["reasoning_effort"] = binding["reasoning_effort"]
        unregister = service.register_session(binding["connection_id"], stop, catalog_owner=spec.get("catalog_owner"))
        try:
            if on_started is not None:
                await on_started()
            result = await compact_official_session(
                spec, session_id=binding["native_session_id"], model=binding["model"],
            )
        finally:
            unregister()
    except NativeCompactionUnavailable:
        raise CompactionOwnerError("official_managed") from None
    except Exception:
        # Native errors can contain provider diagnostics, auth URLs or user data.
        raise CompactionOwnerError("official_failed") from None
    if not isinstance(result, dict) or result.get("status") != "completed":
        raise CompactionOwnerError("official_failed")


async def official_compaction_binding(repository: Any, conversation_id: str) -> dict[str, Any] | None:
    from backend.official_agents.session_store import OfficialSessionStore

    # In-memory repositories have no persistent native sessions.
    if not hasattr(repository, "storage_root"):
        return None
    try:
        return await to_thread_cancel_safe(OfficialSessionStore(repository).get, conversation_id)
    except (OSError, ValueError):
        # A broken binding is not permission to send the transcript to a
        # different provider.
        raise CompactionOwnerError("owner_unavailable") from None
