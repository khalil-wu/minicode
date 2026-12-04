from __future__ import annotations

from pathlib import Path
from typing import TYPE_CHECKING, Iterable

if TYPE_CHECKING:
    from backend.agent.run_context import RunContext

# The paths MiniCode refuses to auto-edit: version control, editor state, and
# MiniCode's own behaviour-defining files. There is deliberately no
# credential-file list here — .env / .npmrc / SSH keys are governed by the
# permission and approval flow, not by a hard refusal.
DANGEROUS_FILES = {
    ".gitconfig",
    ".gitmodules",
    ".bashrc",
    ".bash_profile",
    ".zshrc",
    ".zprofile",
    ".profile",
    ".ripgreprc",
    ".mcp.json",
}
DANGEROUS_DIRECTORIES = {
    ".git",
    ".vscode",
    ".idea",
    # MiniCode/Codex instructions, rules, hooks, environments, skills, plugins, and cloud creds;
    # an agent must not silently rewrite directories that define its behaviour or hold credentials.
    ".minicode",
    ".codex",
    ".agents",
    ".aws",
}


def _is_dangerous_path(path: Path) -> bool:
    name = path.name.lower()
    if name in DANGEROUS_FILES:
        return True
    return any(part.lower() in DANGEROUS_DIRECTORIES for part in path.parts)


# ``is_protected_write_path`` is the single dangerous-path implementation.
# ``is_sensitive_file`` remains a compatibility alias for older integrations;
# it deliberately delegates instead of carrying a second rule set.
def application_state_roots(run_context: RunContext | None = None) -> tuple[Path, ...]:
    """Actual host-owned storage, independent of workspace directory names."""
    from backend.config import DATA_ROOT

    roots = [DATA_ROOT]
    if run_context is not None:
        if run_context.agent_runtime is not None:
            roots.append(run_context.agent_runtime.state_root)
        if run_context.conversation_repository is not None:
            roots.append(run_context.conversation_repository.storage_root)
    return tuple(dict.fromkeys(path.resolve() for path in roots))


def registered_managed_workspace_roots() -> tuple[Path, ...]:
    """Return currently trusted managed project workspaces stored under DATA_ROOT."""
    from backend.workspace.recent_projects import RecentProjectPersistenceError, RecentProjectStore
    from backend.workspace.trust import is_workspace_trusted

    try:
        projects = RecentProjectStore().list()
    except (OSError, RecentProjectPersistenceError, ValueError):
        return ()

    roots: list[Path] = []
    for project in projects:
        if not project.named or not project.managed_workspace_root:
            continue
        try:
            managed = Path(project.managed_workspace_root).expanduser().resolve()
        except OSError:
            continue
        if managed.is_dir() and is_workspace_trusted(managed):
            roots.append(managed)
    return tuple(dict.fromkeys(roots))


def _is_within_protected_root(
    target: Path,
    protected_roots: Iterable[Path],
    managed_roots: tuple[Path, ...],
) -> bool:
    for root in protected_roots:
        if not target.is_relative_to(root):
            continue
        # Only exempt files inside an actively registered, trusted managed workspace
        # that lives beneath an application state root; explicit child state_roots remain protected.
        exempted = any(
            managed != root and managed.is_relative_to(root) and target.is_relative_to(managed)
            for managed in managed_roots
        )
        if not exempted:
            return True
    return False


def is_protected_write_path(
    path: Path,
    *,
    state_roots: Iterable[Path] = (),
    application_roots: Iterable[Path] | None = None,
    managed_roots: Iterable[Path] | None = None,
    resolved_path: Path | None = None,
) -> bool:
    if _is_dangerous_path(path):
        return True
    if not path.is_absolute():
        return False
    # Batch readers can reuse their request's canonical roots and target. The
    # ordinary file-tool callers still resolve both through this same rule.
    target = path.resolve() if resolved_path is None else resolved_path
    if _is_dangerous_path(target):
        return True
    roots = application_state_roots() if application_roots is None else application_roots
    hit_roots = tuple(root for root in (*roots, *state_roots) if target.is_relative_to(root))
    if not hit_roots:
        return False
    resolved_managed = registered_managed_workspace_roots() if managed_roots is None else tuple(managed_roots)
    return _is_within_protected_root(target, hit_roots, resolved_managed)


def is_sensitive_file(path: Path) -> bool:
    return is_protected_write_path(path)
