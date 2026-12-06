"""Lightweight git worktree isolation for delegated subagents.

Mirrors cc's AgentTool worktree flow (cc/src/utils/worktree.ts
createAgentWorktree / hasWorktreeChanges / removeAgentWorktree): create a
throwaway worktree on a temporary branch under ``.minicode/worktrees/``,
run the subagent inside it, then remove worktree + branch when nothing
changed and keep it (reporting the path) when it did.

Git subprocess operations are synchronous; async callers use
``asyncio.to_thread``. Creation returns its actual failure reason to the owner.
Requested worktree isolation must fail startup when creation fails; it must not
start the subagent in the original workspace instead.
"""

from __future__ import annotations

import logging
import subprocess
from dataclasses import dataclass
from pathlib import Path

from backend.atomic_io import atomic_write_text, canonical_file_path_key, file_mutation_locks
from backend.runtime_env import sanitized_git_env
from backend.services.git_settings_service import generated_branch_name, validate_git_branch_name
from backend.services.worktree_settings_service import (
    is_managed_worktree_path, managed_worktree_root, refresh_worktree_upstream,
    register_managed_worktree, unregister_managed_worktree,
)

logger = logging.getLogger(__name__)

_GIT_TIMEOUT_S = 60

# Worktrees created (or resumed) by this process. Stale-cleanup never touches
# these, so concurrent delegations cannot race the janitor.
_ACTIVE_WORKTREE_PATHS: set[str] = set()
# Git roots already swept this process; stale cleanup runs once per root.
_STALE_SWEEP_DONE: set[str] = set()


@dataclass(frozen=True)
class AgentWorktree:
    """A created subagent worktree."""

    worktree_path: Path
    branch: str
    head_commit: str
    git_root: Path
    # Creation ownership survives a later checkout or preference change.
    temporary_branch: str


def _git(cwd: Path, *args: str) -> subprocess.CompletedProcess[str] | None:
    from backend.runtime_env import worktree_safe_git_env, worktree_safe_git_prefix

    is_working_tree_op = bool(
        (len(args) >= 2 and args[0] == "worktree" and args[1] == "add")
        or (len(args) >= 1 and args[0] in {"checkout", "reset", "switch"})
    )
    try:
        return subprocess.run(
            [*worktree_safe_git_prefix(), *args],
            cwd=str(cwd),
            env=worktree_safe_git_env(cwd, disable_filters=is_working_tree_op),
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=_GIT_TIMEOUT_S,
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        logger.warning("git %s failed in %s: %s", " ".join(args), cwd, exc)
        return None


def _git_output(cwd: Path, *args: str) -> str:
    result = _git(cwd, *args)
    if result is None or result.returncode != 0:
        return ""
    return (result.stdout or "").strip()


def find_git_root(base: Path) -> Path | None:
    """Canonical main-repo root for ``base`` (follows linked worktrees)."""
    common = _git_output(base, "rev-parse", "--path-format=absolute", "--git-common-dir")
    if not common:
        return None
    common_path = Path(common)
    # <root>/.git for a normal repo; bare/odd layouts fall back to toplevel.
    if common_path.name == ".git":
        return common_path.parent
    toplevel = _git_output(base, "rev-parse", "--show-toplevel")
    return Path(toplevel) if toplevel else None


def create_agent_worktree(
    slug: str,
    base: Path,
    *,
    detached: bool = False,
    codex_layout: bool = False,
    owner_thread_id: str | None = None,
) -> tuple[AgentWorktree | None, str]:
    """Create a temporary worktree for a subagent.

    Returns ``(worktree, "")`` on success or ``(None, reason)`` when isolation
    is unavailable (not a git repo, git missing, add failed).
    """
    from backend.agent.checkpoint import validate_storage_id
    from backend.services.worktree_settings_service import (
        allocate_codex_worktree_path,
        bind_worktree_thread,
        ensure_spotlight_excluded,
    )

    try:
        slug = validate_storage_id(slug, field_name="worktree_slug")
    except ValueError as exc:
        return None, str(exc)

    git_root = find_git_root(base)
    if git_root is None:
        return None, f"{base} is not inside a git repository (or git is unavailable)"

    head = _git_output(base, "rev-parse", "HEAD")
    if not head:
        return None, f"could not resolve HEAD in {git_root} (empty repository?)"

    worktrees_dir = managed_worktree_root()
    ensure_spotlight_excluded(worktrees_dir)
    if codex_layout:
        try:
            worktree_path = allocate_codex_worktree_path(git_root, root=worktrees_dir)
        except (OSError, RuntimeError) as exc:
            return None, f"could not allocate worktree path under {worktrees_dir}: {exc}"
    else:
        worktree_path = worktrees_dir / slug
    branch = "" if detached else generated_branch_name(slug)
    if branch:
        branch_error = validate_git_branch_name(branch)
        if branch_error:
            return None, f"Invalid Git branch name '{branch}': {branch_error}"
    if worktree_path.exists():
        return None, f"worktree path already exists: {worktree_path}"
    try:
        worktree_path.parent.mkdir(parents=True, exist_ok=True)
    except OSError as exc:
        return None, f"could not create {worktree_path.parent}: {exc}"

    refresh_worktree_upstream(git_root)
    if detached:
        result = _git(
            git_root, "worktree", "add", "--detach", "--end-of-options", str(worktree_path), f"{head}^{{commit}}",
        )
    else:
        result = _git(
            git_root, "worktree", "add", "-b", branch, str(worktree_path), head,
        )
    if result is None or result.returncode != 0:
        stderr = (result.stderr or "").strip() if result is not None else "git unavailable"
        return None, f"git worktree add failed: {stderr[:300]}"

    # Keep throwaway worktrees out of git status without touching .gitignore.
    _ensure_excluded(git_root)
    logger.info("Created agent worktree %s (branch %s)", worktree_path, branch or "HEAD(detached)")
    resolved_path = worktree_path.resolve()
    register_managed_worktree(resolved_path, git_root, branch=branch)
    if owner_thread_id:
        try:
            bind_worktree_thread(resolved_path, owner_thread_id)
        except Exception as exc:
            logger.debug("Could not write codex-thread.json for %s: %s", resolved_path, exc)
    _ACTIVE_WORKTREE_PATHS.add(canonical_file_path_key(resolved_path))
    return (
        AgentWorktree(
            worktree_path=resolved_path,
            branch=branch or "HEAD",
            head_commit=head,
            git_root=git_root.resolve(),
            temporary_branch=branch,
        ),
        "",
    )


def _ensure_excluded(git_root: Path) -> None:
    try:
        git_dir = _git_output(git_root, "rev-parse", "--path-format=absolute", "--git-dir")
        if not git_dir:
            return
        exclude = Path(git_dir) / "info" / "exclude"
        entry = ".minicode/"
        with file_mutation_locks([exclude]):
            existing = exclude.read_text(encoding="utf-8") if exclude.exists() else ""
            if entry not in existing.splitlines():
                exclude.parent.mkdir(parents=True, exist_ok=True)
                suffix = "" if not existing or existing.endswith(("\n", "\r")) else "\n"
                atomic_write_text(exclude, f"{existing}{suffix}{entry}\n")
    except OSError as exc:  # best-effort only
        logger.debug("Could not update git exclude for %s: %s", git_root, exc)


def has_worktree_changes(worktree: AgentWorktree) -> bool:
    """True when the worktree has uncommitted files or new commits.

    Conservative: any git failure counts as "changed" so the worktree is kept.
    """
    status = _git(worktree.worktree_path, "status", "--porcelain", "--ignored")
    if status is None or status.returncode != 0:
        return True
    if (status.stdout or "").strip():
        return True
    rev_list = _git(
        worktree.worktree_path,
        "rev-list",
        "--count",
        f"{worktree.head_commit}..HEAD",
    )
    if rev_list is None or rev_list.returncode != 0:
        return True
    try:
        return int((rev_list.stdout or "0").strip()) > 0
    except ValueError:
        return True


def remove_agent_worktree(worktree: AgentWorktree, *, environment_runner=None, environment_git_metadata=None) -> bool:
    """Remove a clean agent worktree and delete its temporary branch."""
    from backend.workspace.local_environment_lifecycle import run_worktree_environment
    run_worktree_environment(worktree.git_root, worktree.worktree_path, "cleanup",
        runner=environment_runner, git_metadata=environment_git_metadata)
    result = _git(
        worktree.git_root, "worktree", "remove", "--force", str(worktree.worktree_path)
    )
    if result is None or result.returncode != 0:
        stderr = (result.stderr or "").strip() if result is not None else "git unavailable"
        logger.warning("Failed to remove agent worktree %s: %s", worktree.worktree_path, stderr)
        return False
    temporary_branch = worktree.temporary_branch
    if temporary_branch:
        branch_result = _git(worktree.git_root, "branch", "-D", temporary_branch)
        if branch_result is None or branch_result.returncode != 0:
            logger.warning("Could not delete agent worktree branch %s", temporary_branch)
    logger.info("Removed agent worktree %s", worktree.worktree_path)
    unregister_managed_worktree(worktree.worktree_path)
    return True


def cleanup_agent_worktree(worktree: AgentWorktree, *, environment_runner=None, environment_git_metadata=None) -> tuple[bool, str]:
    """Remove the worktree when unchanged; keep it (with its path) otherwise.

    Returns ``(kept, worktree_path_if_kept)``.
    """
    _ACTIVE_WORKTREE_PATHS.discard(canonical_file_path_key(worktree.worktree_path))
    if has_worktree_changes(worktree):
        logger.info("Agent worktree has changes, keeping: %s", worktree.worktree_path)
        return True, str(worktree.worktree_path)
    if not remove_agent_worktree(worktree, environment_runner=environment_runner,
        environment_git_metadata=environment_git_metadata):
        return True, str(worktree.worktree_path)
    return False, ""


def resume_agent_worktree(
    worktree_path: str | Path,
    *,
    expected_repo_root: str | Path,
    expected_subagent_id: str,
    expected_worktree_branch: str,
    expected_head_commit: str = "",
) -> AgentWorktree | None:
    """Re-adopt a worktree recorded in a checkpoint for a resumed subagent.

    The actual branch is read from Git; the created branch comes from its
    durable owner and remains the only branch eligible for cleanup.
    Returns ``None`` when the directory is gone or no longer a valid worktree;
    the caller must then refuse the isolated resume.
    """
    try:
        from backend.agent.checkpoint import validate_storage_id

        subagent_id = validate_storage_id(
            expected_subagent_id,
            field_name="subagent_id",
        )
        expected_base = Path(expected_repo_root).resolve()
        repo_root = (find_git_root(expected_base) or expected_base).resolve()
        path = Path(worktree_path).resolve()
        if not is_managed_worktree_path(path, repo_root):
            return None
        is_codex_bucket_layout = (
            path.name == repo_root.name
            and len(path.parent.name) == 4
            and all(ch in "0123456789abcdef" for ch in path.parent.name.lower())
        )
        if path.name != subagent_id and not is_codex_bucket_layout:
            return None
        if not path.is_dir():
            return None
        git_root = find_git_root(path)
        if git_root is None or git_root.resolve() != repo_root:
            return None
        # The worktree must actually be a linked worktree of this repo (its
        # branch/HEAD are re-derived rather than trusted from the checkpoint).
        toplevel = _git_output(path, "rev-parse", "--show-toplevel")
        if not toplevel or Path(toplevel).resolve() != path.resolve():
            return None
        branch = _git_output(path, "rev-parse", "--abbrev-ref", "HEAD")
        # Anchor head_commit to the main repo HEAD, not the worktree HEAD:
        # commits made before the process died then look "ahead" to
        # has_worktree_changes, so cleanup keeps the worktree instead of
        # deleting a branch that holds real work.
        head = expected_head_commit or _git_output(git_root, "rev-parse", "HEAD") or _git_output(path, "rev-parse", "HEAD")
        if not branch or not head:
            return None
        resolved = path.resolve()
        _ACTIVE_WORKTREE_PATHS.add(canonical_file_path_key(resolved))
        return AgentWorktree(
            worktree_path=resolved,
            branch=branch,
            head_commit=head,
            git_root=git_root.resolve(),
            temporary_branch=expected_worktree_branch,
        )
    except OSError as exc:
        logger.warning("Could not resume agent worktree %s: %s", worktree_path, exc)
        return None


def cleanup_stale_worktrees(base: Path) -> None:
    """Prune missing registrations without guessing another process is dead.

    Live directory cleanup belongs to its durable subagent resource owner or
    an explicit user operation. A process-local active set cannot prove that
    another process abandoned a clean worktree.
    """
    git_root = find_git_root(base)
    if git_root is None:
        return
    root_key = canonical_file_path_key(git_root)
    if root_key not in _STALE_SWEEP_DONE:
        pruned = _git(git_root, "worktree", "prune")
        if pruned is not None and pruned.returncode == 0:
            _STALE_SWEEP_DONE.add(root_key)
