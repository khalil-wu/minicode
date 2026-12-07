"""Read-only Files comparisons on the workspace request's captured owner."""
from __future__ import annotations

from pathlib import PurePosixPath

from backend.diff.comparison import ComparisonUnavailable, branch_comparison, commit_comparison, refs_comparison, review_options
from backend.diff.git_integration import (
    StructuredDiff, _read_git, get_comparison_diff, get_staged_diff, get_uncommitted_diff,
    get_untracked_file_diffs, get_untracked_files, get_working_tree_diff, is_git_worktree,
    merge_untracked_renames,
)
from backend.services.diff_service import diff_file_payload
from fastapi import HTTPException
from backend.diff.review import ContentTooLarge, MAX_CONTENT_BYTES, _disk_bytes, _object_bytes


async def file_review_options(root, service=None, *, base_branch=None):
    if not await is_git_worktree(str(root), service=service):
        return {"is_git_repo": False, "current_branch": None, "default_base_branch": None,
            "branches": [], "merge_base_sha": None, "commits": [], "comparison_status": "success", "reason": None}
    return {"is_git_repo": True, **await review_options(str(root), service, base_branch=base_branch)}


async def file_review_diff(root, service=None, *, source, base_branch=None, commit_sha=None, hide_whitespace=False):
    is_repo = await is_git_worktree(str(root), service=service)
    result, comparison, status, reason = StructuredDiff(), {}, "success", None
    if is_repo:
        try:
            if source == "branch":
                comparison = await branch_comparison(str(root), service, base_branch=base_branch)
                result = await get_comparison_diff(str(root), [comparison["merge_base_sha"]],
                    service=service, hide_whitespace=hide_whitespace, worktree=True, binary=True)
            elif source == "commit":
                comparison = await commit_comparison(str(root), service, commit_sha)
                result = await get_comparison_diff(str(root), [comparison["parent_sha"], comparison["commit_sha"]],
                    service=service, hide_whitespace=hide_whitespace, binary=True)
            elif source == "refs":
                comparison = await refs_comparison(str(root), service, base_branch, commit_sha)
                result = await get_comparison_diff(str(root), [comparison["base_sha"], comparison["target_sha"]],
                    service=service, hide_whitespace=hide_whitespace, binary=True)
            else:
                read_diff = {"uncommitted": get_uncommitted_diff, "unstaged": get_working_tree_diff, "staged": get_staged_diff}[source]
                result = await read_diff(str(root), service=service, hide_whitespace=hide_whitespace, binary=True)
        except ComparisonUnavailable as unavailable:
            status, reason = "expected", unavailable.reason
        if service is not None:
            result.files = [file for file in result.files if service.scope.resolve_access(service.cwd.joinpath(file.path).uri).can_read]
        if source not in {"staged", "commit", "refs"} and status == "success":
            untracked = await get_untracked_files(str(root), service=service)
            if source in {"uncommitted", "branch"}:
                result.files = [file for file in result.files if file.path not in untracked or file.status == "U"]
            if service is not None:
                untracked = [path for path in untracked if service.scope.resolve_access(service.cwd.joinpath(path).uri).can_read]
            if untracked:
                additions = await get_untracked_file_diffs(str(root), untracked, service=service, binary=True)
                result.files = merge_untracked_renames(result.files, additions)
    return {"is_git_repo": is_repo, "source": source, "status": status, "reason": reason, "comparison": comparison,
        "files": [diff_file_payload(file) for file in result.files], "diff": "".join(file.patch for file in result.files)}


async def file_head_contents(root, service=None, *, file):
    raw = str(file or "").strip().replace("\\", "/")
    if not raw or raw.startswith("/") or ".." in PurePosixPath(raw).parts:
        raise HTTPException(400, f"Invalid workspace file path: {file}")
    normalized = PurePosixPath(raw).as_posix()
    if normalized in {"", "."}:
        raise HTTPException(400, f"Invalid workspace file path: {file}")
    if not await is_git_worktree(str(root), service=service):
        raise HTTPException(404, f"Not a Git repository: {file}")
    if service is not None and not service.scope.resolve_access(service.cwd.joinpath(normalized).uri).can_read:
        raise HTTPException(403, f"Permission denied: {file}")
    head = (await _read_git(str(root), "rev-parse", "--verify", "--quiet", "HEAD^{commit}",
        service=service, allowed_exit_codes=(0, 1))).strip()
    if not head:
        raise HTTPException(404, f"Git HEAD is unavailable: {file}")
    prefix = (await _read_git(str(root), "rev-parse", "--show-prefix",
        service=service, allowed_exit_codes=(0, 1))).strip().strip("/")
    repo_rel = f"{prefix}/{normalized}" if prefix else normalized
    tree_out = await _read_git(str(root), "ls-tree", "-z", "--full-tree", "HEAD", "--", repo_rel,
        service=service, allowed_exit_codes=(0, 128))
    oid = None
    for entry in tree_out.split("\0"):
        if not entry or "\t" not in entry:
            continue
        meta, entry_path = entry.split("\t", 1)
        if entry_path != repo_rel:
            continue
        parts = meta.split()
        if len(parts) >= 3 and parts[1] == "blob":
            oid = parts[2]
        break
    if not oid:
        raise HTTPException(404, f"File is not tracked in Git HEAD: {file}")
    try:
        contents = await _object_bytes(root, oid, service, MAX_CONTENT_BYTES)
    except ContentTooLarge as error:
        raise HTTPException(413, str(error)) from error
    except PermissionError as error:
        raise HTTPException(403, f"Permission denied: {file}") from error
    except (FileNotFoundError, IsADirectoryError) as error:
        raise HTTPException(404, f"Selected Git content is unavailable: {file}") from error
    if contents is None:
        raise HTTPException(404, f"Selected Git content is unavailable: {file}")
    return normalized, contents


async def file_review_contents(root, service=None, *, file, source, side, base_branch=None, commit_sha=None):
    if source == "head":
        return await file_head_contents(root, service, file=file)
    comparison = await file_review_diff(root, service, source=source, base_branch=base_branch, commit_sha=commit_sha)
    if comparison["status"] != "success":
        raise HTTPException(409, comparison["reason"])
    row = next((row for row in comparison["files"] if row["path"] == file), None)
    if row is None:
        raise HTTPException(404, f"File is not part of the selected comparison: {file}")
    name = (row.get("old_path") or file) if side == "old" else file
    absent = row["status"] == "A" and side == "old" or row["status"] == "D" and side == "new"
    try:
        if absent:
            contents = b""
        elif side == "new" and source in {"unstaged", "uncommitted", "branch"}:
            contents = await _disk_bytes(root, file, service, MAX_CONTENT_BYTES)
        else:
            oid = row.get("old_oid" if side == "old" else "new_oid")
            contents = await _object_bytes(root, oid, service, MAX_CONTENT_BYTES) if oid else None
    except ContentTooLarge as error:
        raise HTTPException(413, str(error)) from error
    except PermissionError as error:
        raise HTTPException(403, f"Permission denied: {file}") from error
    except (FileNotFoundError, IsADirectoryError) as error:
        raise HTTPException(404, f"Selected Git content is unavailable: {file}") from error
    if contents is None:
        raise HTTPException(404, f"Selected Git content is unavailable: {file}")
    return name, contents
