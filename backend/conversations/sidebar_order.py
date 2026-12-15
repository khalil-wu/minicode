"""Source sidebar occurrence order; independent from pins and execution cwd."""
from __future__ import annotations

from collections.abc import Callable
from functools import cache
from typing import Any

from backend.atomic_io import canonical_file_path_key


def empty_sidebar_order() -> dict[str, Any]:
    return {"revision": 0, "sort_mode": "updated_at", "project_order": [],
            "project_thread_orders": {}, "recent_thread_ids": []}


def normalize_sidebar_order(saved: dict[str, Any]) -> dict[str, Any]:
    # Native pSzu.$6 retires these legacy modes on read. MiniCode's manual
    # occurrence schema already has valid saved slots; keep them and revision.
    if saved.get("sort_mode") in {None, "created_at", "priority"}:
        return {**saved, "sort_mode": "updated_at"}
    return saved


def project_key(project_id: str) -> str:
    return canonical_file_path_key(project_id).replace("\\", "/").rstrip("/") if project_id else ""


def project_membership() -> Callable[[str | None, str], str]:
    """Resolve explicit IDs and legacy roots against one sidebar snapshot."""
    normalize = cache(project_key)

    @cache
    def named_roots() -> dict[str, str]:
        from backend.workspace.recent_projects import RecentProjectStore

        return {normalize(root): normalize(project.path)
                for project in RecentProjectStore().list() if project.named
                for root in project.workspace_roots}

    def resolve(project_id: str | None, root: str) -> str:
        # As in the directory's project query, only NULL means inferred.
        # An explicit assignment (including "" for a removed chat) wins.
        if project_id is not None:
            return normalize(project_id)
        root = normalize(root)
        return named_roots().get(root, root) if root else ""

    return resolve


def ordered_members(saved: list[str], current: list[str]) -> list[str]:
    membership = set(current)
    retained = set(saved)
    return [identifier for identifier in saved if identifier in membership] + [identifier for identifier in current if identifier not in retained]


def replace_visible_slots(current: list[str], visible_ids: list[str], moved_id: str, before_id: str | None) -> list[str]:
    visible = set(visible_ids)
    if (len(visible) != len(visible_ids) or not visible.issubset(current) or moved_id not in visible
            or before_id is not None and before_id not in visible):
        raise ValueError("The sidebar items changed before this reorder")
    if before_id == moved_id:
        return current
    next_visible = [identifier for identifier in visible_ids if identifier != moved_id]
    next_visible.insert(len(next_visible) if before_id is None else next_visible.index(before_id), moved_id)
    replacements = iter(next_visible)
    return [next(replacements) if identifier in visible else identifier for identifier in current]


def thread_orders(conversations: list[Any], saved: dict[str, Any]) -> tuple[list[str], dict[str, list[str]]]:
    # Archived and pinned rows retain their occurrence slots while hidden.
    threads = sorted((item for item in conversations if item.conversation_type == "main"),
                     key=lambda item: (item.updated_at, item.id), reverse=True)
    projects: dict[str, list[str]] = {}
    membership = project_membership()
    for item in threads:
        key = membership(item.project_id, item.worktree_path or item.workspace_root)
        if key:
            projects.setdefault(key, []).append(item.id)
    return (ordered_members(saved["recent_thread_ids"], [item.id for item in threads]),
            {key: ordered_members(saved["project_thread_orders"].get(key, []), identifiers) for key, identifiers in projects.items()})
