"""Desktop worktree preferences and the worktrees actually created by MiniCode."""
from __future__ import annotations

import json
import logging
import os
import secrets
import subprocess
import sys
from functools import lru_cache
from pathlib import Path
from threading import Lock
from typing import Callable, Literal
from uuid import uuid4

from pydantic import BaseModel, ConfigDict, Field, field_validator

from backend.agent.markdown_scopes import get_minicode_config_home_dir
from backend.atomic_io import atomic_write_text, canonical_file_path_key, file_mutation_locks
from backend.conversations.models import utc_now_iso
from backend.runtime_env import sanitized_git_env, worktree_safe_git_prefix


def _run_safe_git_sync(
    args: list[str],
    *,
    cwd: str | Path,
    env: dict[str, str],
    timeout: float,
) -> subprocess.CompletedProcess[str]:
    """Run an internal Git subprocess in its own process group and terminate the full tree on timeout."""
    import signal

    popen_kwargs: dict = {
        "cwd": cwd,
        "env": env,
        "stdin": subprocess.DEVNULL,
        "stdout": subprocess.PIPE,
        "stderr": subprocess.PIPE,
        "text": True,
        "encoding": "utf-8",
        "errors": "replace",
    }
    if os.name != "nt":
        popen_kwargs["start_new_session"] = True
    proc = subprocess.Popen(args, **popen_kwargs)
    try:
        stdout, stderr = proc.communicate(timeout=timeout)
        return subprocess.CompletedProcess(args, proc.returncode, stdout, stderr)
    except subprocess.TimeoutExpired:
        try:
            if os.name != "nt":
                os.killpg(proc.pid, signal.SIGKILL)
            else:
                proc.kill()
        except OSError:
            try:
                proc.kill()
            except OSError:
                pass
        try:
            proc.communicate(timeout=2)
        except Exception:
            pass
        raise


logger = logging.getLogger(__name__)
WORKTREE_PREFERENCES_FILE: Path | None = None
MANAGED_WORKTREES_FILE: Path | None = None


def _worktree_preferences_file() -> Path:
    """Resolve the worktree preferences file dynamically at call time.

    ``WORKTREE_PREFERENCES_FILE`` remains as a backwards-compatible monkeypatch
    seam: when set to a non-``None`` path it takes precedence over
    ``get_minicode_config_home_dir()``.
    """
    if WORKTREE_PREFERENCES_FILE is not None:
        return Path(WORKTREE_PREFERENCES_FILE)
    return get_minicode_config_home_dir() / "worktree-preferences.json"


def _managed_worktrees_file() -> Path:
    """Resolve the managed worktrees registry file dynamically at call time.

    ``MANAGED_WORKTREES_FILE`` remains as a backwards-compatible monkeypatch
    seam: when set to a non-``None`` path it takes precedence over
    ``get_minicode_config_home_dir()``.
    """
    if MANAGED_WORKTREES_FILE is not None:
        return Path(MANAGED_WORKTREES_FILE)
    return get_minicode_config_home_dir() / "managed-worktrees.json"
WorktreeCreationPreference = Literal["ask", "always", "dirty", "never"]
_PREFERENCE_SUBSCRIPTIONS: set[WorktreePreferenceSubscription] = set()
_PREFERENCE_SUBSCRIPTIONS_LOCK = Lock()


class WorktreeRepository(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")

    host_id: Literal["local"] = "local"
    common_dir: str
    root: str

    @field_validator("common_dir", "root")
    @classmethod
    def absolute_path(cls, value: str) -> str:
        if not Path(value).is_absolute():
            raise ValueError("Repository paths must be absolute")
        return value


class WorktreeRepositoryPreference(WorktreeRepository):
    preference: WorktreeCreationPreference


class WorktreePreferences(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")

    worktree_root: str = ""
    auto_cleanup_enabled: bool = True
    keep_count: int = Field(default=15, ge=1)
    upstream_refresh_mode: Literal["never", "best-effort"] = "never"
    default_creation_preference: WorktreeCreationPreference = "ask"
    confirm_before_delete: bool = True
    repository_preferences: list[WorktreeRepositoryPreference] = Field(default_factory=list)

    @field_validator("worktree_root")
    @classmethod
    def absolute_root(cls, value: str) -> str:
        value = value.strip()
        if value and not Path(value).is_absolute():
            raise ValueError("Worktree root must be an absolute path")
        return value


def _read_preferences(preferences_file: Path | None = None) -> WorktreePreferences:
    target = preferences_file if preferences_file is not None else _worktree_preferences_file()
    try:
        source = target.read_text(encoding="utf-8")
    except FileNotFoundError:
        return WorktreePreferences()
    return WorktreePreferences.model_validate_json(source)


def get_worktree_preferences() -> WorktreePreferences:
    target = _worktree_preferences_file()
    with file_mutation_locks([target]):
        return _read_preferences(target)


def update_worktree_preferences(updates: WorktreePreferences) -> WorktreePreferences:
    target = _worktree_preferences_file()
    with file_mutation_locks([target]):
        preferences = _read_preferences(target).model_copy(update=updates.model_dump(exclude_unset=True))
        atomic_write_text(target, json.dumps(preferences.model_dump(), ensure_ascii=False, indent=2) + "\n")
        _publish_worktree_preferences(preferences, path=target)
        return preferences


def resolve_worktree_repository(cwd: str | Path) -> WorktreeRepository | None:
    """Git's common directory identifies a repository across linked checkouts."""
    try:
        directory = Path(cwd).expanduser().resolve()
        result = _run_safe_git_sync(
            [
                *worktree_safe_git_prefix(),
                "--no-optional-locks",
                "rev-parse",
                "--path-format=absolute",
                "--git-common-dir",
                "--show-toplevel",
            ],
            cwd=directory,
            env={**sanitized_git_env(directory), "GIT_TERMINAL_PROMPT": "0", "GIT_OPTIONAL_LOCKS": "0"},
            timeout=10,
        )
        return _repository_from_git_result(result.returncode, result.stdout)
    except (OSError, ValueError, subprocess.TimeoutExpired):
        return None


def _repository_from_git_result(returncode: int, output: str) -> WorktreeRepository | None:
    values = output.splitlines()
    if returncode or len(values) != 2:
        return None
    common = Path(values[0]).resolve()
    root = common.parent if common.name == ".git" else Path(values[1]).resolve()
    return WorktreeRepository(common_dir=str(common), root=str(root))


async def resolve_execution_worktree_repository(context, cwd: Path) -> WorktreeRepository | None:
    """Model-side metadata uses the same captured Git sandbox as creation."""
    from backend.async_cleanup import to_thread_cancel_safe
    from backend.tools.git_support import _run_git

    if context is None:
        return await to_thread_cancel_safe(resolve_worktree_repository, cwd)
    result = await _run_git(["git", "rev-parse", "--path-format=absolute", "--git-common-dir", "--show-toplevel"],
        root=cwd, context=context, sandbox_policy=context.sandbox_policy, timeout=10)
    return _repository_from_git_result(result.returncode, result.stdout.decode("utf-8", errors="replace"))


def _same_worktree_repository(left: WorktreeRepository, right: WorktreeRepository) -> bool:
    return (left.host_id == right.host_id
        and canonical_file_path_key(left.common_dir) == canonical_file_path_key(right.common_dir))


def effective_worktree_creation_preference(
    cwd: str | Path | None = None, *, repository: WorktreeRepository | None = None,
    preferences: WorktreePreferences | None = None,
) -> WorktreeCreationPreference:
    preferences = preferences if preferences is not None else get_worktree_preferences()
    if preferences.repository_preferences and repository is None and cwd is not None:
        repository = resolve_worktree_repository(cwd)
    if repository is not None:
        saved = next((entry for entry in reversed(preferences.repository_preferences)
            if _same_worktree_repository(entry, repository)), None)
        if saved is not None:
            return saved.preference
    return preferences.default_creation_preference


def list_worktree_repository_preferences(*, workspace_roots=None) -> list[dict]:
    from backend.workspace.recent_projects import RecentProjectStore

    saved = get_worktree_preferences().repository_preferences
    rows = {canonical_file_path_key(entry.common_dir): {
        "repository": entry.model_dump(exclude={"preference"}), "preference": entry.preference, "cwd": None,
    } for entry in saved}
    if workspace_roots is None:
        workspace_roots = [root for project in RecentProjectStore().list() for root in project.workspace_roots]
    roots = {canonical_file_path_key(cwd): cwd for cwd in workspace_roots}
    for cwd in roots.values():
        repository = resolve_worktree_repository(cwd)
        if repository is not None:
            rows.setdefault(canonical_file_path_key(repository.common_dir), {
                "repository": repository.model_dump(), "preference": None, "cwd": str(cwd),
            })
    return sorted(rows.values(), key=lambda row: (Path(row["repository"]["root"]).name.casefold(), row["repository"]["root"]))


def update_worktree_repository_preference(
    repository: WorktreeRepository, preference: WorktreeCreationPreference | None, *, cwd: str | None = None,
    verified_repository: WorktreeRepository | None = None,
) -> None:
    # Re-resolve current project rows before writing, as the folder may now
    # belong to a different Git repository. Saved rules remain resettable
    # after their checkout has been moved or removed.
    target = _worktree_preferences_file()
    with file_mutation_locks([target]):
        settings = _read_preferences(target)
        known = next((entry for entry in settings.repository_preferences
            if _same_worktree_repository(entry, repository)), None)
        if verified_repository is not None or cwd is not None or known is None:
            current = verified_repository or resolve_worktree_repository(cwd if cwd is not None else repository.root)
            if current is None or not _same_worktree_repository(current, repository):
                raise ValueError("Worktree repository is unavailable or has changed")
            repository = current
        elif known is not None:
            repository = WorktreeRepository.model_validate(known.model_dump(exclude={"preference"}))
        entries = [entry for entry in settings.repository_preferences if not _same_worktree_repository(entry, repository)]
        if preference is not None:
            entries.append(WorktreeRepositoryPreference(**repository.model_dump(), preference=preference))
        settings.repository_preferences = entries
        atomic_write_text(target, json.dumps(settings.model_dump(), ensure_ascii=False, indent=2) + "\n")
        _publish_worktree_preferences(settings, path=target)


def _publish_worktree_preferences(preferences: WorktreePreferences, *, path: Path | None = None) -> None:
    target = path if path is not None else _worktree_preferences_file()
    with _PREFERENCE_SUBSCRIPTIONS_LOCK:
        subscriptions = tuple(_PREFERENCE_SUBSCRIPTIONS)
    for subscription in subscriptions:
        if subscription.path == target:
            subscription.changed(preferences)


class WorktreePreferenceSubscription:
    """A pending request observes preference changes; the existing UI owns its answer."""

    def __init__(self, repository: WorktreeRepository, on_change: Callable[[str], None]):
        self.repository, self.on_change = repository, on_change
        self.path = _worktree_preferences_file()
        # Reading and subscribing share the settings mutation lock, so no
        # update can disappear between an initial ask and listener admission.
        with file_mutation_locks([self.path]):
            self.preference = effective_worktree_creation_preference(repository=repository, preferences=_read_preferences(self.path))
            self.initial_preference = self.preference
            self.active = self.preference == "ask"
            if self.active:
                with _PREFERENCE_SUBSCRIPTIONS_LOCK:
                    _PREFERENCE_SUBSCRIPTIONS.add(self)

    def close(self) -> None:
        with file_mutation_locks([self.path]):
            self.active = False
            with _PREFERENCE_SUBSCRIPTIONS_LOCK:
                _PREFERENCE_SUBSCRIPTIONS.discard(self)

    def changed(self, preferences: WorktreePreferences) -> None:
        # Called while the publisher still holds the settings mutation lock.
        if not self.active:
            return
        preference = effective_worktree_creation_preference(repository=self.repository, preferences=preferences)
        if preference != "ask":
            self.preference = preference
            self.close()
            self.on_change(preference)

    def answer(self, preference: str, verified_repository: WorktreeRepository | None = None) -> str:
        with file_mutation_locks([self.path]):
            if not self.active:
                return self.preference
            if preference not in {"once", "dismiss", "always", "dirty", "never"}:
                raise ValueError("Unknown worktree preference answer")
            if preference not in {"once", "dismiss"}:
                if verified_repository is None or not _same_worktree_repository(self.repository, verified_repository):
                    raise ValueError("Worktree repository changed before saving its preference")
                # Keep the listener active until the durable write succeeds;
                # this write publishes to every pending request for the repo.
                update_worktree_repository_preference(self.repository, preference, verified_repository=verified_repository)
            else:
                self.preference = preference
                self.close()
            return self.preference


def worktree_preference_context(cwd: str | Path | None = None, *, repository: WorktreeRepository | None = None) -> str:
    preference = effective_worktree_creation_preference(cwd, repository=repository)
    return render_worktree_preference_context(preference)


def render_worktree_preference_context(preference: WorktreeCreationPreference) -> str:
    return (f"<worktree_preference>{preference}</worktree_preference>\n"
        "<worktree_preference_guidance>Follow the latest app-supplied worktree_preference when editing Git repositories. "
        "With always, reuse or create a worktree before editing. With dirty, use one only if the checkout has confirmed "
        "uncommitted changes, including untracked files. With ask, use the worktree permission prompt when isolation is needed. "
        "With never, create only on explicit request.</worktree_preference_guidance>")


CODEX_THREAD_METADATA_FILENAME = "codex-thread.json"
CODEX_THREAD_METADATA_VERSION = 1
SPOTLIGHT_EXCLUDE_FILENAME = ".metadata_never_index"


def ensure_spotlight_excluded(directory: Path) -> None:
    """Create `.metadata_never_index` on macOS so Spotlight skips managed worktrees."""
    if sys.platform != "darwin":
        return
    try:
        directory.mkdir(parents=True, exist_ok=True)
        marker = directory / SPOTLIGHT_EXCLUDE_FILENAME
        if not marker.exists():
            marker.touch(exist_ok=True)
    except OSError as exc:
        logger.debug("Could not write %s in %s: %s", SPOTLIGHT_EXCLUDE_FILENAME, directory, exc)


def allocate_codex_worktree_path(
    repo_root: Path,
    *,
    root: Path | None = None,
    bucket: str | None = None,
) -> Path:
    """Allocate a Codex-compatible `<managed_root>/<4-hex-bucket>/<repo_name>` checkout path."""
    base_root = (root or managed_worktree_root()).resolve()
    ensure_spotlight_excluded(base_root)
    repo_name = repo_root.resolve().name or "repo"
    for _ in range(32):
        chosen_bucket = (bucket or secrets.token_hex(2)).lower()
        bucket_dir = base_root / chosen_bucket
        candidate = bucket_dir / repo_name
        if not candidate.exists():
            ensure_spotlight_excluded(bucket_dir)
            return candidate
        if bucket is not None:
            raise FileExistsError(f"Worktree path already exists: {candidate}")
    raise RuntimeError(f"Could not allocate unique worktree path under {base_root}")


def _worktree_metadata_path(checkout: Path) -> Path | None:
    from backend.runtime_env import worktree_safe_git_env, worktree_safe_git_prefix

    resolved = checkout.expanduser().resolve()
    if not resolved.exists():
        return None
    try:
        res = _run_safe_git_sync(
            [*worktree_safe_git_prefix(), "--no-optional-locks", "rev-parse", "--path-format=absolute", "--git-path", CODEX_THREAD_METADATA_FILENAME],
            cwd=str(resolved),
            env={**worktree_safe_git_env(resolved, disable_filters=False), "GIT_OPTIONAL_LOCKS": "0"},
            timeout=15,
        )
    except (OSError, subprocess.TimeoutExpired):
        return None
    if res.returncode != 0:
        return None
    raw = (res.stdout or "").strip()
    if not raw:
        return None
    target = Path(raw)
    return target if target.is_absolute() else (resolved / target).resolve()


def worktree_owner_thread_id(checkout: Path) -> str | None:
    """Read Desktop/CLI-compatible `codex-thread.json` ownerThreadId from a worktree's gitdir."""
    meta_path = _worktree_metadata_path(checkout)
    if meta_path is None or not meta_path.is_file():
        return None
    try:
        payload = json.loads(meta_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise ValueError(f"Invalid worktree owner metadata at {meta_path}: {exc}") from exc
    if not isinstance(payload, dict):
        raise ValueError(f"Invalid worktree owner metadata at {meta_path}")
    unknown = set(payload) - {"version", "ownerThreadId"}
    if unknown or payload.get("version") != CODEX_THREAD_METADATA_VERSION:
        raise ValueError(f"Invalid worktree owner metadata at {meta_path}")
    owner = payload.get("ownerThreadId")
    if not isinstance(owner, str) or not owner.strip():
        raise ValueError(f"Invalid worktree owner metadata at {meta_path}")
    return owner


def bind_worktree_thread(checkout: Path, thread_id: str) -> Path:
    """Atomically bind a managed worktree to `thread_id` via `codex-thread.json` (noclobber)."""
    tid = str(thread_id or "").strip()
    if not tid:
        raise ValueError("worktree owner thread ID cannot be empty")
    existing = worktree_owner_thread_id(checkout)
    if existing is not None:
        if existing == tid:
            path = _worktree_metadata_path(checkout)
            assert path is not None
            return path
        raise ValueError(f"worktree already belongs to thread {existing}")

    meta_path = _worktree_metadata_path(checkout)
    if meta_path is None:
        raise RuntimeError(f"Could not resolve git metadata path for worktree {checkout}")
    meta_path.parent.mkdir(parents=True, exist_ok=True)
    body = json.dumps(
        {"version": CODEX_THREAD_METADATA_VERSION, "ownerThreadId": tid},
        ensure_ascii=False,
    ).encode("utf-8")
    tmp_path = meta_path.with_name(f".{CODEX_THREAD_METADATA_FILENAME}.{os.getpid()}.{secrets.token_hex(4)}.tmp")
    try:
        tmp_path.write_bytes(body)
        try:
            os.link(tmp_path, meta_path)
        except FileExistsError:
            current = worktree_owner_thread_id(checkout)
            if current == tid:
                return meta_path
            raise ValueError("worktree was concurrently assigned to another thread")
        except OSError:
            # Fallback when hardlinks are unsupported on filesystem: O_CREAT | O_EXCL atomic create.
            try:
                fd = os.open(str(meta_path), os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o644)
                try:
                    os.write(fd, body)
                finally:
                    os.close(fd)
            except FileExistsError:
                current = worktree_owner_thread_id(checkout)
                if current == tid:
                    return meta_path
                raise ValueError("worktree was concurrently assigned to another thread")
    finally:
        try:
            if tmp_path.exists():
                tmp_path.unlink()
        except OSError:
            pass
    return meta_path


def default_worktree_root() -> Path:
    return (_worktree_preferences_file().parent / "worktrees").resolve()


def managed_worktree_root() -> Path:
    return Path(get_worktree_preferences().worktree_root or default_worktree_root()).resolve()


def _read_registry(registry_file: Path | None = None) -> list[dict]:
    target = registry_file if registry_file is not None else _managed_worktrees_file()
    try:
        return json.loads(target.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return []


def register_managed_worktree(path: Path, repo_root: Path, *, branch: str = "") -> None:
    path = path.resolve()
    repo_root = repo_root.resolve()
    legacy_root = (repo_root / ".minicode" / "worktrees").resolve()
    current_root = managed_worktree_root()
    registry_file = _managed_worktrees_file()
    with file_mutation_locks([registry_file]):
        records = _read_registry(registry_file)
        owner = next((record for record in records if canonical_file_path_key(record["path"]) == canonical_file_path_key(repo_root)), None)
        if owner is not None:
            repo_root = Path(owner["repo_root"]).resolve()
        previous_parent = any(Path(record["path"]).parent.resolve() == path.parent and Path(record["repo_root"]).resolve() == repo_root for record in records)
        if not previous_parent and not any(path != root and path.is_relative_to(root) for root in (current_root, legacy_root)):
            return
        prior = next((record for record in records if canonical_file_path_key(record["path"]) == canonical_file_path_key(path)), None)
        if prior is not None and not prior.get("removed_at"):
            return
        if prior is not None:
            records.remove(prior)
        now = utc_now_iso()
        records.append({"path": str(path), "repo_root": str(repo_root.resolve()), "branch": branch,
            "created_at": now, "last_used_at": now})
        atomic_write_text(registry_file, json.dumps(records, ensure_ascii=False, indent=2) + "\n")


def is_managed_worktree_path(path: Path, repo_root: Path) -> bool:
    path = path.resolve()
    legacy_root = (repo_root / ".minicode" / "worktrees").resolve()
    if path != legacy_root and path.is_relative_to(legacy_root):
        return True
    current_root = managed_worktree_root()
    if path != current_root and path.is_relative_to(current_root):
        try:
            if worktree_owner_thread_id(path) is not None:
                return True
        except ValueError:
            pass
    registry_file = _managed_worktrees_file()
    with file_mutation_locks([registry_file]):
        return any(canonical_file_path_key(record["path"]) == canonical_file_path_key(path)
            and canonical_file_path_key(record["repo_root"]) == canonical_file_path_key(repo_root) for record in _read_registry(registry_file))


def managed_worktree_record(path: Path) -> dict | None:
    registry_file = _managed_worktrees_file()
    with file_mutation_locks([registry_file]):
        return next((record for record in _read_registry(registry_file)
            if canonical_file_path_key(record["path"]) == canonical_file_path_key(path)), None)


def resolve_managed_worktree_repo_root(
    worktree_path: str | Path | None,
    *,
    workspace_root: str | Path | None = None,
) -> str:
    """Resolve the owning source git repository root for any managed worktree path.

    Handles modern Codex-layout pools (``~/.minicode/worktrees/<bucket>/<repo>``),
    registered managed worktrees in ``managed-worktrees.json`` (even after the
    checkout directory has been deleted), legacy ``<repo>/.minicode/worktrees/<id>``,
    and existing linked git worktrees.
    """
    raw = str(worktree_path or "").strip()
    if not raw or raw.startswith("file:"):
        return ""
    try:
        candidate = Path(raw).expanduser().resolve(strict=False)
    except OSError:
        return ""
    record = managed_worktree_record(candidate)
    if record is not None:
        repo_root = str(record.get("repo_root") or "").strip()
        if repo_root:
            try:
                return str(Path(repo_root).expanduser().resolve(strict=False))
            except OSError:
                return repo_root
    if (
        len(candidate.parents) >= 3
        and candidate.parent.name == "worktrees"
        and candidate.parents[1].name == ".minicode"
    ):
        return str(candidate.parents[2])
    if candidate.exists():
        try:
            from backend.agent.worktree import find_git_root

            git_root = find_git_root(candidate)
            if git_root is not None and canonical_file_path_key(git_root) != canonical_file_path_key(candidate):
                return str(git_root.resolve(strict=False))
        except Exception:
            pass
    ws_raw = str(workspace_root or "").strip()
    if ws_raw and not ws_raw.startswith("file:"):
        try:
            ws_path = Path(ws_raw).expanduser().resolve(strict=False)
            if canonical_file_path_key(ws_path) != canonical_file_path_key(candidate):
                return str(ws_path)
        except OSError:
            pass
    return ""


def unregister_managed_worktree(path: Path) -> None:
    registry_file = _managed_worktrees_file()
    with file_mutation_locks([registry_file]):
        records = _read_registry(registry_file)
        record = next((record for record in records if canonical_file_path_key(record["path"]) == canonical_file_path_key(path)), None)
        if record is not None:
            record["removed_at"] = utc_now_iso()
            atomic_write_text(registry_file, json.dumps(records, ensure_ascii=False, indent=2) + "\n")


def is_managed_worktree_parent(parent: Path, repo_root: Path) -> bool:
    legacy_root = (repo_root / ".minicode" / "worktrees").resolve()
    if parent == legacy_root or parent.is_relative_to(legacy_root):
        return True
    registry_file = _managed_worktrees_file()
    with file_mutation_locks([registry_file]):
        return any(Path(record["path"]).parent == parent and Path(record["repo_root"]) == repo_root for record in _read_registry(registry_file))


def refresh_worktree_upstream(repo_root: Path) -> None:
    if get_worktree_preferences().upstream_refresh_mode == "never":
        return
    try:
        result = _run_safe_git_sync(
            [*worktree_safe_git_prefix(), "--no-optional-locks", "fetch", "--all", "--prune"],
            cwd=repo_root,
            env={**sanitized_git_env(repo_root), "GIT_TERMINAL_PROMPT": "0", "GIT_OPTIONAL_LOCKS": "0"},
            timeout=30,
        )
    except (OSError, subprocess.TimeoutExpired) as error:
        logger.warning("Worktree upstream refresh did not complete: %s", error)
        return
    if result.returncode:
        logger.warning("Worktree upstream refresh failed: %s", result.stderr.strip())


def list_managed_worktrees(*, repository=None, ws_manager=None) -> list[dict]:
    from backend.agent.conversation_query_guard import conversation_query_guards
    from backend.agent.runtime import default_runtime_if_initialized
    from backend.conversations.repository import ConversationRepository
    from backend.ws.conversation_activity import conversation_activity_blockers
    from backend.workspace.trust import is_workspace_trusted

    repository = repository if repository is not None else ConversationRepository()
    conversations = repository.list_conversations(include_attached=True)
    loaded = {context.conversation_id for context in ws_manager.execution_contexts.contexts()} if ws_manager is not None else set()
    sessions = ws_manager.resource_sessions() if ws_manager is not None else ()
    runtime = default_runtime_if_initialized()
    agents = runtime.list_runs(include_subagents=True)["subagents"] if runtime is not None else []
    registry_file = _managed_worktrees_file()
    with file_mutation_locks([registry_file]):
        records = _read_registry(registry_file)
    known_paths = {canonical_file_path_key(record["path"]) for record in records}
    for conversation in conversations:
        if not conversation.worktree_path:
            continue
        path = Path(conversation.worktree_path).resolve()
        if (canonical_file_path_key(path) not in known_paths
                and path.parent.name == "worktrees" and path.parent.parent.name == ".minicode"):
            records.append({"path": str(path), "repo_root": str(path.parents[2]), "branch": conversation.git_branch,
                "created_at": conversation.created_at, "last_used_at": conversation.updated_at, "auto_cleanup_eligible": False})
            known_paths.add(canonical_file_path_key(path))
    # Resolve each conversation/session path once per listing. A project can
    # have many trees; repeating filesystem resolution for every tree turns a
    # settings refresh into trees × conversations path walks. Keep this cache
    # local so a subsequent removal still checks fresh ownership and trust.
    @lru_cache(maxsize=None)
    def resolved(value):
        return Path(value).resolve()

    @lru_cache(maxsize=None)
    def trusted(repo_root):
        return is_workspace_trusted(repo_root)

    conversation_paths = [(conversation, tuple(resolved(value) for value in dict.fromkeys((
        conversation.worktree_path, conversation.execution_cwd, conversation.workspace_root)) if value))
        for conversation in conversations]
    session_roots = [resolved(root) for session in sessions
        if (root := session.session_lifecycle.current_workspace_root()) is not None]
    live_agent_paths = {resolved(agent["worktree_path"]) for agent in agents if agent.get("worktree_path")
        and (agent["status"] in {"running", "pending", "blocked"} or agent.get("cleanup_pending"))}
    results = []
    for record in records:
        if record.get("removed_at"):
            continue
        try:
            path = resolved(record["path"])
            repo_root = resolved(record["repo_root"])
        except OSError:
            continue
        if not path.is_dir():
            continue
        matches = [conversation for conversation, paths in conversation_paths
            if any(value.is_relative_to(path) for value in paths)]
        ids = [conversation.id for conversation in matches]
        reason = ""
        if any(conversation.pinned for conversation in matches):
            reason = "pinned"
        elif not trusted(repo_root):
            reason = "repository_not_trusted"
        elif any(conversation.id in loaded or conversation_query_guards().active_claim(conversation.id) is not None
                 or conversation_query_guards().has_transition(conversation.id) for conversation in matches):
            reason = "loaded_or_running_conversation"
        elif any(root.is_relative_to(path) for root in session_roots):
            reason = "loaded_workspace"
        elif sessions and any(any(conversation_activity_blockers(sessions[0], conversation.id).values()) for conversation in matches):
            reason = "live_workspace_resources"
        elif path in live_agent_paths:
            reason = "live_agent"
        has_local_changes = False
        try:
            from backend.workspace.worktree import NotGitRepositoryError, WorktreeManager
            from backend.sandbox.runner import SandboxUnavailableError

            has_local_changes = WorktreeManager(repo_root).has_local_changes(path)
        except (NotGitRepositoryError, OSError, subprocess.SubprocessError, SandboxUnavailableError):
            has_local_changes = False
        results.append({**record, "conversation_ids": ids, "pinned": any(conversation.pinned for conversation in matches),
            "auto_cleanup_eligible": record.get("auto_cleanup_eligible", True),
            "has_local_changes": has_local_changes,
            "last_used_at": max([record["last_used_at"], *(conversation.updated_at for conversation in matches)]),
            "can_remove": not reason, "protection_reason": reason})
    return sorted(results, key=lambda record: record["last_used_at"], reverse=True)


def remove_managed_worktree(
    path: str,
    *,
    repository=None,
    ws_manager=None,
    archive_conversations: bool = False,
    force: bool = False,
) -> dict:
    from backend.agent.conversation_query_guard import conversation_query_guards
    from backend.conversations.repository import ConversationRepository
    from backend.workspace.worktree import NotGitRepositoryError, WorktreeManager
    from backend.sandbox.runner import SandboxUnavailableError

    repository = repository if repository is not None else ConversationRepository()
    record = next((record for record in list_managed_worktrees(repository=repository, ws_manager=ws_manager)
        if canonical_file_path_key(record["path"]) == canonical_file_path_key(path)), None)
    if record is None:
        return {"removed": False, "error": "Managed worktree not found"}
    if not record["can_remove"]:
        return {"removed": False, "error": record["protection_reason"]}
    guards, transitions = conversation_query_guards(), []
    try:
        for conversation_id in record["conversation_ids"]:
            transition = guards.try_transition(conversation_id, owner_id=f"worktree-cleanup:{uuid4().hex}")
            if transition is None:
                return {"removed": False, "error": "Conversation started running before worktree cleanup"}
            transitions.append(transition)
        target = Path(record["path"]).resolve()
        try:
            manager = WorktreeManager(Path(record["repo_root"]))
            dirty = manager.has_local_changes(target)
        except (NotGitRepositoryError, OSError, subprocess.SubprocessError, SandboxUnavailableError) as error:
            return {"removed": False, "error": f"Could not inspect worktree: {error}"}
        if dirty and not force:
            return {"removed": False, "error": "Worktree has local changes"}
        if manager._has_index_lock(target):
            return {
                "removed": False,
                "reason_code": "index-locked",
                "error": "Git's index is locked. Try again after the current Git operation finishes.",
            }
        snapshot = manager.snapshot_worktree(target, branch=record["branch"], label="Before managed worktree cleanup")
        if snapshot is None:
            return {"removed": False, "reason_code": "snapshot-lookup-failed", "error": "Worktree snapshot failed"}
        ok_lossless, verify_reason, verify_error = manager.verify_snapshot_lossless(
            target,
            snapshot.snapshot_sha,
            include_ignored=True,
            raw_worktree=bool(getattr(snapshot, "raw_worktree", False)),
        )
        if not ok_lossless:
            return {
                "removed": False,
                "snapshot_id": snapshot.id,
                "reason_code": verify_reason or "checkout-not-prunable",
                "error": verify_error or "Worktree snapshot failed lossless verification",
            }
        removal = manager.safe_remove_worktree(target, force=force, snapshot=False)
        if not removal.removed:
            return {
                "removed": False,
                "snapshot_id": snapshot.id,
                "reason_code": removal.reason_code,
                "error": removal.error,
            }
        archived_conversation_ids: list[str] = []
        for conversation_id in record["conversation_ids"]:
            repository.thread_resources.add(conversation_id, "worktree_snapshot", snapshot.id, snapshot.to_dict())
            repository.update_workspace_binding(conversation_id, workspace_root=record["repo_root"],
                git_branch="", worktree_path="", git_isolated=False)
            if archive_conversations:
                archived_summary = repository.set_archived(conversation_id, True)
                if archived_summary is not None:
                    archived_conversation_ids.append(conversation_id)
                try:
                    from backend.memory.generation import evict_thread_memory_outputs

                    evict_thread_memory_outputs(record["repo_root"], conversation_id)
                except Exception:
                    logger.exception("Failed to evict memory outputs for archived worktree chat %s", conversation_id)
        return {
            "removed": True,
            "snapshot_id": snapshot.id,
            "archived_conversation_ids": archived_conversation_ids,
            "error": None,
        }
    finally:
        for transition in transitions:
            guards.release_transition(transition)


def cleanup_managed_worktrees(*, repository=None, ws_manager=None) -> list[dict]:
    preferences = get_worktree_preferences()
    if not preferences.auto_cleanup_enabled:
        return []
    records = [record for record in list_managed_worktrees(repository=repository, ws_manager=ws_manager) if record["auto_cleanup_eligible"]]
    return [{"path": record["path"], **remove_managed_worktree(record["path"], repository=repository, ws_manager=ws_manager)}
        for record in records[preferences.keep_count:] if record["can_remove"]]
