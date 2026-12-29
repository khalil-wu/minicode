from __future__ import annotations

import asyncio
import os
from pathlib import Path
import re
import subprocess
from typing import Any
from contextlib import asynccontextmanager
from dataclasses import replace

from fastapi import HTTPException

from backend.diff.git_integration import is_not_git_repository
from backend.runtime_env import sanitized_git_env
from backend.async_cleanup import to_thread_cancel_safe


def workspace_owner_key(conversation):
    """Only execution and permission changes invalidate a pending editor request."""
    return tuple(getattr(conversation, field, None) for field in (
        "id", "workspace_binding_revision", "workspace_root", "worktree_path", "execution_cwd",
        "project_id", "projectless_browser_root", "permission_mode_revision", "permission_mode",
        "permission_previous_mode", "permission_deny_rules", "permission_overrides", "app_server_policy",
    ))


@asynccontextmanager
async def capture_workspace_execution(session, conversation_id: str, *, environment_id: str | None = None,
        allow_archived: bool = False, conversation_summary=None):
    """Borrow the receiving conversation's actual thread environment owner."""
    from backend.agent.environment_runtime import capture_conversation_environments
    from backend.agent.environment_selection import bind_tool_execution_environment, close_tool_execution_environment, select_turn_environment
    from backend.agent.run_context import RunContext
    from backend.permissions.context import ToolExecutionContext
    from backend.workspace.executor_paths import ExecutorPath

    if getattr(session, "environment_manager", None) is None:
        if environment_id is not None:
            from backend.environments.errors import ExecutorProtocolError
            raise ExecutorProtocolError("No usable execution environment is attached to this workspace request.")
        yield None
        return

    # The HTTP router already read the binding. Build the environment from
    # that same record and let the router recheck it after any slow work.
    conversation = conversation_summary
    if conversation is None:
        conversation = await asyncio.to_thread(session.conversation_repo.get_conversation_summary, conversation_id)
    elif conversation.id != conversation_id:
        raise HTTPException(409, "Workspace conversation owner is stale.")
    if conversation is not None and conversation.permission_mode == "plan":
        conversation = await asyncio.to_thread(session.conversation_repo.get_conversation, conversation_id)
    if conversation is None or conversation.archived and not allow_archived:
        raise HTTPException(404, "The target conversation is not available.")
    permission = session.permission_context_for_conversation(conversation, source="workspace.request")
    config_stack = session.config.config_layer_stack
    permission_checker = session.permission_checker
    directory = conversation.execution_cwd or conversation.worktree_path or conversation.workspace_root
    if not directory:
        raise HTTPException(409, "The conversation has no fixed execution owner.")
    cwd_uri = (ExecutorPath.parse(directory).uri if directory.startswith("file:") else Path(directory).expanduser().resolve().as_uri())
    from backend.workspace.project_sources import local_project_source_selection
    project_id, folders = ((None, ()) if directory.startswith("file:")
        else await to_thread_cancel_safe(local_project_source_selection, directory))
    roots = (cwd_uri,) if directory.startswith("file:") else tuple(root.as_uri() for root in folders)
    snapshot = await capture_conversation_environments(environment_manager=session.environment_manager,
        execution_registry=session.ws_manager.execution_contexts, conversation_repository=session.conversation_repo,
        conversation_id=conversation_id, permission_context=permission, config_stack=config_stack,
        cwd_uri=cwd_uri, workspace_root_uris=roots, require_existing_attachment=directory.startswith("file:"),
        project_source_cwd=cwd_uri if project_id is not None else None)
    try:
        attachment = select_turn_environment(snapshot, environment_id)
        context = ToolExecutionContext(permission=permission, session_id=session.session_id, conversation_id=conversation_id,
            run_context=RunContext(turn_environments=snapshot, environment_manager=session.environment_manager),
            permission_checker=permission_checker, background_manager=session.background_manager)
        captured = bind_tool_execution_environment(context, attachment)
        try:
            yield captured
        finally:
            await close_tool_execution_environment(captured)
    finally:
        await snapshot.aclose()


def search_workspace_directories(root: Path, query: str, limit: int) -> list[dict[str, Any]]:
    from backend.workspace.fuzzy_search import iter_search_paths

    query_lower = query.strip().lower()
    if not query_lower:
        return []

    results: list[dict[str, Any]] = []

    for path, is_dir in iter_search_paths(root):
        if not is_dir:
            continue
        relative = path.relative_to(root)
        rel = relative.as_posix()
        rel_lower = rel.lower()
        remaining = iter(rel_lower)
        if not all(char in remaining for char in query_lower):
            continue

        name_lower = path.name.lower()
        score = 10.0
        if name_lower == query_lower:
            score += 100
        if name_lower.startswith(query_lower):
            score += 70
        if query_lower in name_lower:
            score += 50
        if query_lower in rel_lower:
            score += 20
        score -= min(len(relative.parts), 12) * 1.5

        results.append(
            {
                "path": rel,
                "name": path.name,
                "score": score,
                "matched_indices": [],
                "kind": "folder",
            }
        )

    results.sort(key=lambda item: (-item["score"], item["path"]))
    return results[:limit]


def _is_absolute_search_query(query: str) -> bool:
    stripped = query.strip()
    return (
        stripped.startswith("/")
        or stripped == "~"
        or stripped.startswith("~/")
        or stripped.startswith("~\\")
        or bool(re.match(r"^[A-Za-z]:[\\/]", stripped))
        or stripped.startswith("\\\\")
    )


def _search_absolute_workspace_path(*, root: Path, query: str, kind: str) -> dict[str, Any]:
    from backend.security.sensitive_files import _is_dangerous_path, is_protected_write_path

    resolved_root = root.resolve()
    if not resolved_root.exists() or not resolved_root.is_dir():
        raise FileNotFoundError(f"Workspace folder is missing: {root}")
    stripped = query.strip()
    try:
        candidate = Path(stripped).expanduser()
    except (RuntimeError, ValueError):
        return {"query": query, "results": [], "empty_reason": "outside_workspace"}
    if not candidate.is_relative_to(resolved_root):
        matched_ancestor = None
        for ancestor in (candidate, *candidate.parents):
            try:
                if ancestor.exists() and ancestor.resolve() == resolved_root:
                    matched_ancestor = ancestor
                    break
            except OSError:
                continue
        if matched_ancestor is not None:
            rel_part = candidate.relative_to(matched_ancestor).as_posix()
            candidate = resolved_root if rel_part == "." else resolved_root / rel_part
    lexical_normalized = Path(os.path.normpath(str(candidate)))
    if not lexical_normalized.is_relative_to(resolved_root):
        return {"query": query, "results": [], "empty_reason": "outside_workspace"}
    resolved_target = candidate.resolve(strict=False)
    if not resolved_target.is_relative_to(resolved_root):
        return {"query": query, "results": [], "empty_reason": "outside_workspace"}
    launch_path = resolved_root / ".minicode" / "launch.json"
    if not (lexical_normalized == launch_path and resolved_target == launch_path):
        rel_lexical = lexical_normalized.relative_to(resolved_root)
        rel_resolved = resolved_target.relative_to(resolved_root)
        if (
            is_protected_write_path(lexical_normalized, resolved_path=resolved_target)
            or (lexical_normalized != resolved_root and _is_dangerous_path(rel_lexical))
            or (resolved_target != resolved_root and _is_dangerous_path(rel_resolved))
        ):
            raise HTTPException(status_code=403, detail="Refusing to read protected path.")
    if not os.path.lexists(resolved_target):
        return {"query": query, "results": []}
    if not resolved_target.exists():
        return {"query": query, "results": []}
    if not os.access(resolved_target, os.R_OK):
        raise HTTPException(status_code=403, detail=f"Permission denied: {query}")
    relative = resolved_target.relative_to(resolved_root).as_posix()
    if resolved_target.is_dir():
        if kind == "file" or relative == ".":
            return {"query": query, "results": [], "empty_reason": "directory"}
        return {
            "query": query,
            "results": [{
                "path": relative,
                "name": resolved_target.name,
                "score": 1000.0,
                "matched_indices": [],
                "kind": "folder",
            }],
        }
    if not resolved_target.is_file() or kind == "folder" or relative == ".":
        return {"query": query, "results": []}
    return {
        "query": query,
        "results": [{
            "path": relative,
            "name": resolved_target.name,
            "score": 1000.0,
            "matched_indices": [],
            "kind": "file",
        }],
    }


def workspace_search_payload(
    *,
    root: Path,
    query: str,
    limit: int,
    include_tests: bool,
    kind: str,
) -> dict[str, Any]:
    if _is_absolute_search_query(query):
        return _search_absolute_workspace_path(root=root, query=query, kind=kind)
    from backend.workspace.fuzzy_search import get_global_fuzzy_search

    results: list[dict[str, Any]] = []
    if kind in {"file", "all"}:
        engine = get_global_fuzzy_search(root)
        matches = engine.search(query=query, max_results=limit, include_tests=include_tests)
        results.extend(
            {
                "path": str(match.path.relative_to(root)).replace("\\", "/"),
                "name": match.path.name,
                "score": match.score,
                "matched_indices": match.matched_indices,
                "kind": "file",
            }
            for match in matches
        )
    if kind in {"folder", "all"}:
        results.extend(search_workspace_directories(root, query, limit))
    results.sort(key=lambda item: (-item["score"], item["path"]))
    return {
        "query": query,
        "results": results[:limit],
    }


async def import_project_payload(raw_path: str) -> dict[str, Any]:
    from backend.workspace.context import WorkspaceContext
    from backend.workspace.path_utils import normalize_project_import_path
    from backend.workspace.recent_projects import RecentProjectStore
    from backend.workspace.state import set_active_workspace_root

    normalized_path = normalize_project_import_path(raw_path)
    workspace_ctx = WorkspaceContext(normalized_path)
    metadata = await workspace_ctx.initialize()

    store = RecentProjectStore()
    store.add(
        path=str(metadata.root_path),
        name=metadata.name,
        project_type=metadata.project_type,
    )
    set_active_workspace_root(metadata.root_path)

    return {
        "success": True,
        "project": workspace_ctx.to_dict(),
        "summary": workspace_ctx.get_project_summary(),
        "file_count": metadata.file_count,
    }


def validate_project_path_payload(raw_path: str) -> dict[str, Any]:
    from backend.workspace.path_utils import build_missing_path_hint, normalize_project_import_path

    try:
        path = normalize_project_import_path(raw_path)
    except ValueError as exc:
        return {"valid": False, "error": str(exc)}
    if not path.exists():
        payload: dict[str, Any] = {
            "valid": False,
            "error": "路径不存在",
            "normalized_path": str(path),
        }
        hint = build_missing_path_hint(raw_path)
        if hint:
            payload["hint"] = hint
        return payload
    if not path.is_dir():
        return {
            "valid": False,
            "error": "不是目录",
            "normalized_path": str(path),
        }

    project_type = "unknown"
    if (path / "pyproject.toml").exists() or (path / "setup.py").exists():
        project_type = "python"
    elif (path / "package.json").exists():
        project_type = "node"
    elif (path / "Cargo.toml").exists():
        project_type = "rust"
    elif (path / "go.mod").exists():
        project_type = "go"

    return {
        "valid": True,
        "name": path.name,
        "project_type": project_type,
        "has_git": (path / ".git").is_dir(),
        "normalized_path": str(path),
    }


def list_recent_projects_payload(limit: int) -> dict[str, Any]:
    from backend.workspace.recent_projects import RecentProjectStore

    store = RecentProjectStore()
    projects = store.list(limit=limit)
    return {"projects": [project.to_dict() for project in projects]}


def remove_recent_project_payload(path: str) -> dict[str, Any]:
    from backend.workspace.recent_projects import RecentProjectStore

    normalized_path = str(Path(path).resolve())
    store = RecentProjectStore()
    removed = store.remove(normalized_path)
    return {"removed": removed, "path": normalized_path}


def resolve_workspace_git_root(path: str, workspace_root: Path) -> Path:
    root = workspace_root.resolve()
    if path:
        candidate = Path(path).expanduser()
        root = (candidate if candidate.is_absolute() else root / candidate).resolve()
    if not root.is_dir():
        raise HTTPException(status_code=409, detail="Git folder does not exist.")
    return root


def run_ui_git_metadata(root: Path, *args: str, timeout: float = 10) -> subprocess.CompletedProcess[str]:
    """Fixed app-owned metadata queries for an authenticated, trusted workspace.

    Model Git tools retain their ToolExecutionContext and sandbox runner; the
    workbench's own inventory does not require a model execution environment.
    """
    from backend.runtime_env import detect_fsmonitor_override

    hooks_path = "NUL" if os.name == "nt" else "/dev/null"
    env = sanitized_git_env(root)
    fsmonitor_cfg = detect_fsmonitor_override(root, env=env)
    return subprocess.run(
        ["git", "--no-optional-locks", "--literal-pathspecs", "-c", "safe.bareRepository=explicit",
         "-c", f"core.hooksPath={hooks_path}", "-c", fsmonitor_cfg, *args], cwd=root,
        env=env, stdin=subprocess.DEVNULL, capture_output=True,
        text=True, encoding="utf-8", timeout=timeout,
    )


def _run_workspace_git(root: Path, *args: str) -> str:
    result = run_ui_git_metadata(root, *args)
    result.check_returncode()
    return result.stdout


def workspace_git_status_payload(root: Path, *, workspace_root: Path | None = None) -> dict[str, Any]:
    try:
        prefix = _run_workspace_git(root, "rev-parse", "--show-prefix").removesuffix("\n")
        status = parse_workspace_git_status(_run_workspace_git(
            root, "status", "--porcelain=v1", "--branch", "-z", "--untracked-files=all", "--", ".",
        ))
        # Porcelain paths are repository-relative even when Git runs in a
        # subdirectory. The workspace API and file buttons use workspace paths.
        for field in ("modified", "staged", "untracked"):
            status[field] = [path.removeprefix(prefix) for path in status[field]]
        return {"is_git_repo": True, **status}
    except (OSError, subprocess.SubprocessError) as exc:
        if isinstance(exc, subprocess.CalledProcessError) and is_not_git_repository(exc.returncode, exc.stderr or ""):
            return {"is_git_repo": False, "branch": "", "modified": [], "staged": [], "untracked": []}
        return {"branch": "", "modified": [], "staged": [], "untracked": [], "error": str(getattr(exc, "stderr", None) or exc).strip()}


def parse_workspace_git_status_records(stdout: str) -> dict[str, Any]:
    branch = ""
    modified: list[tuple[str, str | None]] = []
    staged: list[tuple[str, str | None]] = []
    untracked: list[tuple[str, str | None]] = []
    records = iter(stdout.rstrip("\0").split("\0"))
    for line in records:
        if line.startswith("## "):
            branch = line[3:].split("...")[0].strip()
            branch = branch.removeprefix("No commits yet on ").removeprefix("Initial commit on ")
        elif line.startswith("??"):
            untracked.append((line[3:], None))
        elif len(line) >= 2:
            xy, file_path = line[:2], line[3:]
            # In porcelain -z the destination precedes the source.
            source_path = next(records, None) if ("R" in xy or "C" in xy) else None
            if xy[1] != " ":
                modified.append((file_path, source_path))
            if xy[0] != " " and xy[0] != "?":
                staged.append((file_path, source_path))
    return {"branch": branch, "modified": modified, "staged": staged, "untracked": untracked}


def parse_workspace_git_status(stdout: str) -> dict[str, Any]:
    parsed = parse_workspace_git_status_records(stdout)
    return {
        "branch": parsed["branch"],
        "modified": [dest for dest, _ in parsed["modified"]],
        "staged": [dest for dest, _ in parsed["staged"]],
        "untracked": [dest for dest, _ in parsed["untracked"]],
    }


def workspace_git_diff_payload(root: Path, file: str, *, workspace_root: Path | None = None, base_ref: str = "HEAD") -> dict[str, Any]:
    try:
        # Verify the repository separately: an unborn HEAD is a normal state,
        # while a failed Git command must never look like an empty diff.
        _run_workspace_git(root, "rev-parse", "--show-toplevel")
        try:
            baseline = _run_workspace_git(root, "rev-parse", "--verify", "--quiet", "--end-of-options", base_ref).strip()
            if base_ref != "HEAD":
                baseline = _run_workspace_git(root, "merge-base", "HEAD", baseline).strip()
        except subprocess.CalledProcessError as exc:
            if exc.returncode != 1 or base_ref != "HEAD":
                raise
            baseline = _run_workspace_git(root, "hash-object", "-t", "tree", "--stdin").strip()

        paths = (file,) if file else (".",)
        diff_args = ("diff", "--relative", "--no-color", "--no-textconv", "--no-ext-diff")
        patches = [_run_workspace_git(root, *diff_args, baseline, "--", *paths)]
        untracked = _run_workspace_git(root, "ls-files", "--others", "--exclude-standard", "-z", "--", *paths)
        for path in untracked.split("\0"):
            if not path:
                continue
            try:
                patches.append(_run_workspace_git(root, *diff_args, "--no-index", "--", "/dev/null", path))
            except subprocess.CalledProcessError as exc:
                if exc.returncode != 1:  # --no-index returns 1 when there are differences.
                    raise
                patches.append(exc.stdout)
        return {"is_git_repo": True, "diff": "".join(patches)}
    except (OSError, subprocess.SubprocessError) as exc:
        if isinstance(exc, subprocess.CalledProcessError) and is_not_git_repository(exc.returncode, exc.stderr or ""):
            return {"is_git_repo": False, "diff": ""}
        return {"diff": "", "error": str(getattr(exc, "stderr", None) or exc).strip()}


def workspace_git_worktree_payload(root: Path, *, workspace_root: Path | None = None) -> dict[str, Any]:
    try:
        from backend.workspace.worktree import WorktreeManager, isolated_worktree_root, summarize_worktree_status

        common_dir = resolve_git_common_dir(root)
        manager = WorktreeManager(root)
        worktrees = manager.list_worktrees()
        status = summarize_worktree_status(root, worktrees)
        from backend.services.worktree_settings_service import is_managed_worktree_path

        entries: list[dict[str, Any]] = []
        for worktree in status.worktrees:
            is_isolated = is_managed_worktree_path(worktree.path, status.main_repo_path or root)
            entries.append(
                {
                    "path": str(worktree.path),
                    "branch": worktree.branch,
                    "commit": worktree.commit[:8],
                    "is_main": bool(status.main_repo_path and worktree.path == status.main_repo_path),
                    "is_current": worktree.path == status.current_path,
                    "is_detached": worktree.is_detached,
                    "is_isolated": is_isolated,
                    "can_remove": is_isolated and worktree.path != status.current_path,
                }
            )

        return {
            "is_git_repo": True,
            "is_worktree": status.is_worktree,
            "current_path": str(status.current_path),
            "main_repo_path": str(status.main_repo_path) if status.main_repo_path else None,
            "current_branch": status.current_branch,
            "common_git_dir": str(common_dir) if common_dir else None,
            "worktree_count": status.worktree_count,
            "worktrees": entries,
        }
    except Exception as exc:
        if isinstance(exc, subprocess.CalledProcessError) and is_not_git_repository(exc.returncode, exc.stderr or ""):
            return {"is_git_repo": False, "current_path": str(root), "worktrees": []}
        return {"current_path": str(root), "error": str(exc)}


def resolve_git_common_dir(root: Path) -> Path | None:
    common_dir_raw = _run_workspace_git(root, "rev-parse", "--git-common-dir").strip()
    if not common_dir_raw:
        return None
    common_dir_path = Path(common_dir_raw)
    if common_dir_path.is_absolute():
        return common_dir_path.resolve()
    return (root / common_dir_path).resolve()


async def switch_workspace_git_worktree_payload(current_root: Path, target_path: str) -> dict[str, Any]:
    from backend.workspace.context import WorkspaceContext
    from backend.workspace.recent_projects import RecentProjectStore
    from backend.workspace.state import set_active_workspace_root
    from backend.workspace.worktree import WorktreeManager

    target = Path(target_path).resolve()
    if not target.exists() or not target.is_dir():
        return _project_import_failure()

    try:
        worktrees = await asyncio.to_thread(lambda: WorktreeManager(current_root).list_worktrees())
        allowed_paths = {item.path.resolve() for item in worktrees}
        if target not in allowed_paths:
            return _project_import_failure()

        workspace_ctx = WorkspaceContext(target)
        metadata = await workspace_ctx.initialize()

        store = RecentProjectStore()
        store.add(
            path=str(metadata.root_path),
            name=metadata.name,
            project_type=metadata.project_type,
        )
        set_active_workspace_root(metadata.root_path)

        return {
            "success": True,
            "project": workspace_ctx.to_dict(),
            "summary": workspace_ctx.get_project_summary(),
            "file_count": metadata.file_count,
        }
    except Exception:
        return _project_import_failure()


def _project_import_failure() -> dict[str, Any]:
    return {"success": False, "project": {}, "summary": "", "file_count": 0}


def remove_workspace_git_worktree_payload(*, root: Path, path: str, force: bool) -> dict[str, Any]:
    from backend.workspace.worktree import WorktreeManager, isolated_worktree_root, summarize_worktree_status

    target = Path(path).resolve()
    try:
        manager = WorktreeManager(root)
        worktrees = manager.list_worktrees()
        status = summarize_worktree_status(root, worktrees)
        from backend.services.worktree_settings_service import is_managed_worktree_path
        target_entry = next((item for item in worktrees if item.path.resolve() == target), None)
        if target_entry is None:
            return {"removed": False, "path": str(target), "error": "Worktree not found"}
        if target == status.current_path:
            return {"removed": False, "path": str(target), "error": "Cannot remove current worktree"}
        if not is_managed_worktree_path(target, status.main_repo_path or root):
            return {
                "removed": False,
                "path": str(target),
                "branch": target_entry.branch,
                "error": "Only MiniCode-managed worktrees can be removed",
            }

        removal = manager.safe_remove_worktree(target, force=force)
        if removal.needs_force:
            return {
                "removed": False,
                "path": str(target),
                "branch": target_entry.branch,
                "error": removal.error or "Worktree has local changes; force is required",
            }
        return {
            "removed": removal.removed,
            "path": str(target),
            "branch": target_entry.branch,
            "snapshot_id": removal.snapshot.id if removal.snapshot else None,
            "snapshot_ref": removal.snapshot.snapshot_ref if removal.snapshot else None,
            "error": None if removal.removed else (removal.error or "git worktree remove failed"),
        }
    except Exception as exc:
        return {"removed": False, "path": str(target), "error": str(exc)}


def workspace_git_worktree_snapshots_payload(
    root: Path,
    conversation_id: str | None,
    *,
    worktree_path: str | None = None,
    repo_root: str | None = None,
) -> dict[str, Any]:
    try:
        from backend.services.worktree_settings_service import resolve_managed_worktree_repo_root
        from backend.workspace.worktree import WorktreeManager

        effective_root = root
        if repo_root and str(repo_root).strip():
            effective_root = Path(str(repo_root).strip()).expanduser().resolve(strict=False)
        else:
            resolved = resolve_managed_worktree_repo_root(worktree_path or root)
            if resolved:
                effective_root = Path(resolved)
        manager = WorktreeManager(effective_root)
        records = manager.list_snapshots(conversation_id)
        return {
            "snapshots": [
                {
                    "id": record.id,
                    "conversation_id": record.conversation_id,
                    "branch": record.branch,
                    "original_path": record.original_path,
                    "snapshot_sha": record.snapshot_sha,
                    "snapshot_ref": record.snapshot_ref,
                    "label": record.label,
                    "created_at": record.created_at,
                }
                for record in records
            ]
        }
    except Exception as exc:
        return {"error": str(exc)}


def restore_workspace_git_worktree_snapshot_payload(
    *,
    root: Path,
    snapshot_id: str,
    dest: str | None,
) -> dict[str, Any]:
    try:
        from backend.services.worktree_settings_service import resolve_managed_worktree_repo_root
        from backend.workspace.worktree import WorktreeManager

        resolved = resolve_managed_worktree_repo_root(root)
        effective_root = Path(resolved) if resolved else root
        manager = WorktreeManager(effective_root)
        result = manager.restore_snapshot(snapshot_id, dest=Path(dest) if dest else None)
        return {
            "restored": result.restored,
            "snapshot_id": snapshot_id,
            "path": str(result.path) if result.path else "",
            "branch": result.snapshot.branch if result.snapshot else "",
            "error": result.error,
        }
    except Exception as exc:
        return {"restored": False, "snapshot_id": snapshot_id, "error": str(exc)}


def is_path_within(path: Path, parent: Path) -> bool:
    try:
        path.resolve().relative_to(parent.resolve())
        return True
    except ValueError:
        return False
