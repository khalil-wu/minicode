from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass
from pathlib import Path
import subprocess
from typing import Any, TYPE_CHECKING
from uuid import uuid4

from backend.runtime_env import sanitized_git_env, worktree_safe_git_prefix
from backend.services.git_settings_service import generated_branch_name, validate_git_branch_name
from backend.services.workspace_service import readonly_git_policy, run_readonly_git
from backend.workspace.worktree import isolated_worktree_root
from backend.sandbox.runner import SandboxUnavailableError

if TYPE_CHECKING:
    from backend.sandbox import SandboxPolicy


def _git(root: Path, *args: str) -> tuple[bool, str]:
    """Explicit worktree control-plane writes, not readonly UI snapshots."""
    env = sanitized_git_env(root)
    env["LC_ALL"] = "C"
    env["LC_MESSAGES"] = "C"
    env["LANGUAGE"] = "C"
    try:
        result = subprocess.run(
            [*worktree_safe_git_prefix(), *args],
            cwd=root,
            env=env,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=10,
            check=True,
        )
        return True, (result.stdout or "").strip()
    except (OSError, subprocess.CalledProcessError, subprocess.TimeoutExpired, UnicodeDecodeError) as exc:
        return False, str(getattr(exc, "stderr", "") or exc)


def _git_snapshot(root: Path, *args: str, sandbox_policy: SandboxPolicy | None = None) -> tuple[bool, str]:
    try:
        result = run_readonly_git(root, *args, timeout=10, sandbox_policy=sandbox_policy)
        result.check_returncode()
        return True, result.stdout.rstrip("\r\n")
    except (OSError, subprocess.SubprocessError, SandboxUnavailableError) as exc:
        return False, str(getattr(exc, "stderr", "") or exc)


@dataclass(frozen=True)
class HandoffGitSnapshot:
    status: str
    head: str
    branch: str
    ignored: list[str]


def _workspace_snapshot(
    root: Path,
    *,
    sandbox_policy: SandboxPolicy | None = None,
    relative_prefix: str | None = "",
    collect_ignored: bool = True,
) -> HandoffGitSnapshot:
    # Porcelain paths are repository-relative. ls-files' old ignored-file
    # sample was cwd-relative, so a source inside another linked checkout
    # needs its actual prefix; the main checkout's prefix is already known.
    if relative_prefix is None:
        prefix_ok, relative_prefix = _git_snapshot(root, "rev-parse", "--show-prefix", sandbox_policy=sandbox_policy)
        if not prefix_ok:
            return HandoffGitSnapshot("<status unavailable>", "", "", [])
    args = ["status", "--porcelain=v2", "-z", "--branch", "--untracked-files=all"]
    if collect_ignored:
        args.append("--ignored=traditional")
    ok, output = _git_snapshot(root, *args, sandbox_policy=sandbox_policy)
    if not ok:
        return HandoffGitSnapshot("<status unavailable>", "", "", [])
    head = ""
    branch = ""
    changes: list[str] = []
    ignored: list[str] = []
    records = iter(output.split("\0"))
    for record in records:
        if record.startswith("# branch.oid "):
            value = record.removeprefix("# branch.oid ")
            head = "" if value == "(initial)" else value
        elif record.startswith("# branch.head "):
            value = record.removeprefix("# branch.head ")
            branch = "" if value == "(detached)" else value
        elif record.startswith("! "):
            path = record[2:]
            if len(ignored) < 20 and path.startswith(relative_prefix):
                ignored.append(path.removeprefix(relative_prefix))
        elif record and not record.startswith("# "):
            changes.append(record)
            if record.startswith("2 "):
                orig = next(records, None)
                if orig is not None:
                    changes.append(orig)
    return HandoffGitSnapshot("\0".join(changes), head, branch, ignored)


def _check(code: str, severity: str, message: str, **details: Any) -> dict[str, Any]:
    return {"code": code, "severity": severity, "message": message, **({"details": details} if details else {})}


def build_handoff_preflight(
    conversation: Any,
    *,
    target: str,
    conversation_repo: Any,
    main_worktree_root: Any,
    has_running_turn: bool,
    dirty_action: str = "block",
    local_branch: str = "",
    branch_name: str = "",
    existing_worktree_path: str = "",
) -> dict[str, Any]:
    conversation_id = str(getattr(conversation, "id", "") or "")
    isolated = bool(getattr(conversation, "git_isolated", False))
    direction = "worktree_to_local" if target == "local" else "local_to_worktree"
    source = str(getattr(conversation, "worktree_path", "") or getattr(conversation, "workspace_root", "")).strip()
    if not source:
        return {
            "conversation_id": conversation_id, "target": target, "direction": direction,
            "source": {"path": "", "branch": "", "head": ""},
            "destination": {"path": "", "branch": ""},
            "main_checkout": {"path": "", "branch": "", "head": ""},
            "checks": [_check("source.missing", "blocking", "This conversation has no workspace to move.")],
            "allowed": False, "fingerprint": "", "dirty_action": dirty_action,
            "reuse_branch": False, "reuse_existing_worktree": False,
            "local_branches": [], "local_checkout_branch": "",
            "supports_custom_branch": True, "supports_reuse_worktree": True,
        }
    source_path = Path(source).resolve()
    base_root = main_worktree_root(source_path)
    source_policy = readonly_git_policy(source_path)
    main_policy = readonly_git_policy(base_root)
    managed_wt_root = isolated_worktree_root(base_root).resolve()
    worktree_path = managed_wt_root / conversation_id
    checks: list[dict[str, Any]] = []

    if target not in {"local", "worktree"}:
        checks.append(_check("target.invalid", "blocking", "Handoff target must be local or worktree."))
    if (target == "local") != isolated:
        checks.append(_check("direction.invalid", "blocking", "Conversation is already bound to the requested workspace type."))
    if has_running_turn:
        checks.append(_check("turn.running", "blocking", "Wait for the running turn to finish before moving this task."))
    if not base_root.exists():
        checks.append(_check("repository.missing", "blocking", "The main Git checkout no longer exists.", path=str(base_root)))

    source_prefix = "" if getattr(conversation, "worktree_path", "") or source_path == base_root else (
        source_path.relative_to(base_root).as_posix() + "/" if source_path.is_relative_to(base_root) else None
    )
    source_snapshot = _workspace_snapshot(source_path, sandbox_policy=source_policy, relative_prefix=source_prefix) if source_path.exists() else HandoffGitSnapshot("<missing>", "", "", [])
    source_status, source_head, source_branch = source_snapshot.status, source_snapshot.head, source_snapshot.branch
    default_worktree_branch = generated_branch_name(conversation_id) if target == "worktree" else source_branch
    clean_custom_branch = str(branch_name or "").strip() if direction == "local_to_worktree" else ""
    clean_existing_wt = str(existing_worktree_path or "").strip() if direction == "local_to_worktree" else ""
    worktree_branch = clean_custom_branch or default_worktree_branch
    if source_path == base_root:
        main_status, main_head, main_branch = source_status, source_head, source_branch
    else:
        main_snapshot = _workspace_snapshot(base_root, sandbox_policy=main_policy, collect_ignored=False) if base_root.exists() else HandoffGitSnapshot("<missing>", "", "", [])
        main_status, main_head, main_branch = main_snapshot.status, main_snapshot.head, main_snapshot.branch
    if source_status and source_status != "<missing>" and source_status != "<status unavailable>":
        if dirty_action == "stash":
            checks.append(_check("source.dirty.stash", "warning", "Local changes will be stashed and restored in the destination workspace."))
        else:
            checks.append(_check("source.dirty", "blocking", "Commit changes, or choose 'stash' to move tracked and untracked changes safely."))
    if source_status == "<missing>":
        checks.append(_check("source.missing", "blocking", "The source workspace no longer exists.", path=str(source_path)))
    if source_status == "<status unavailable>":
        checks.append(_check("source.status_unavailable", "blocking", "Could not verify source Git status."))

    reuse_branch = False
    reuse_existing_worktree = False
    existing_wt_head = ""
    existing_wt_status = ""
    local_branches: list[str] = []
    local_checkout_branch = ""
    local_checkout_head = ""
    if direction == "local_to_worktree":
        if clean_existing_wt:
            raw_wt = Path(clean_existing_wt).expanduser()
            resolved_wt = raw_wt.resolve()
            if resolved_wt == source_path:
                checks.append(_check(
                    "existing_worktree.same_as_source",
                    "blocking",
                    "Selected worktree is already the conversation's current workspace.",
                    path=str(resolved_wt),
                ))
            elif raw_wt.is_symlink() or not resolved_wt.is_relative_to(managed_wt_root) or resolved_wt == managed_wt_root:
                checks.append(_check(
                    "existing_worktree.outside_managed_root",
                    "blocking",
                    "Selected worktree must be inside the repository's managed worktrees directory.",
                    path=str(resolved_wt),
                ))
            elif not resolved_wt.is_dir():
                checks.append(_check(
                    "existing_worktree.missing",
                    "blocking",
                    "The selected existing worktree directory does not exist.",
                    path=str(resolved_wt),
                ))
            else:
                wt_ok, wt_list_out = _git_snapshot(base_root, "worktree", "list", "--porcelain", sandbox_policy=main_policy)
                registered_wts: set[Path] = set()
                if wt_ok:
                    for line in wt_list_out.splitlines():
                        if line.startswith("worktree "):
                            try:
                                registered_wts.add(Path(line.removeprefix("worktree ").strip()).resolve())
                            except OSError:
                                pass
                if resolved_wt not in registered_wts:
                    checks.append(_check(
                        "existing_worktree.unregistered",
                        "blocking",
                        "The selected path is not a registered Git worktree of this repository.",
                        path=str(resolved_wt),
                    ))
                else:
                    in_use_ids: list[str] = []
                    for item in conversation_repo.list_conversations(include_attached=True):
                        if str(getattr(item, "id", "")) == conversation_id or getattr(item, "archived", False):
                            continue
                        item_wt = str(getattr(item, "worktree_path", "") or getattr(item, "workspace_root", "")).strip()
                        if not item_wt:
                            continue
                        try:
                            if Path(item_wt).resolve() == resolved_wt:
                                in_use_ids.append(str(getattr(item, "id", "")))
                        except OSError:
                            continue
                    if in_use_ids:
                        checks.append(_check(
                            "existing_worktree.in_use",
                            "blocking",
                            "The selected worktree is already attached to another active conversation.",
                            conversation_ids=in_use_ids,
                        ))
                    wt_snap = _workspace_snapshot(resolved_wt, sandbox_policy=readonly_git_policy(resolved_wt), collect_ignored=False)
                    existing_wt_head = wt_snap.head
                    existing_wt_status = wt_snap.status
                    if wt_snap.status and wt_snap.status not in {"<missing>", "<status unavailable>"}:
                        checks.append(_check(
                            "target.dirty",
                            "blocking",
                            "The target worktree must be clean before moving this task into it.",
                            path=str(resolved_wt),
                        ))
                    elif wt_snap.status == "<status unavailable>":
                        checks.append(_check(
                            "target.status_unavailable",
                            "blocking",
                            "Could not verify target worktree Git status.",
                            path=str(resolved_wt),
                        ))
                    worktree_path = resolved_wt
                    worktree_branch = wt_snap.branch or worktree_branch
                    reuse_existing_worktree = True
        else:
            branch_error = validate_git_branch_name(worktree_branch)
            if branch_error:
                checks.append(_check("branch.invalid", "blocking", f"Invalid Git branch name '{worktree_branch}': {branch_error}", branch=worktree_branch))
                ok, branch_ref = (False, "")
            else:
                ok, branch_ref = _git_snapshot(base_root, "show-ref", "--verify", f"refs/heads/{worktree_branch}", sandbox_policy=main_policy) if base_root.exists() else (False, "")
            if ok and branch_ref:
                reuse_branch = (not clean_custom_branch) and (source_branch == worktree_branch == str(getattr(conversation, "git_branch", "") or ""))
                if reuse_branch:
                    refs_ok, refs = _git_snapshot(
                        base_root,
                        "for-each-ref",
                        "--sort=-committerdate",
                        "--format=%(refname)%00%(worktreepath)%00%(objectname)%00%(symref)",
                        "refs/heads",
                        "refs/remotes",
                        sandbox_policy=main_policy,
                    )
                    if refs_ok:
                        available: dict[str, str] = {}
                        default_branch = ""
                        for row in refs.splitlines():
                            parts = row.split("\0")
                            if len(parts) != 4:
                                continue
                            name, checked_out, head, symref = parts
                            if name.startswith("refs/heads/") and not checked_out:
                                available[name.removeprefix("refs/heads/")] = head
                            elif name == "refs/remotes/origin/HEAD":
                                default_branch = symref.removeprefix("refs/remotes/origin/")
                        local_branches = list(available)
                        preferred = default_branch or next((name for name in ("main", "master") if name in available), "")
                        if preferred in available:
                            local_branches = [preferred, *[name for name in local_branches if name != preferred]]
                        local_checkout_branch = local_branch or next(iter(local_branches), "")
                        local_checkout_head = available.get(local_checkout_branch, "")
                        if not local_checkout_head:
                            checks.append(_check("local.branch_unavailable", "blocking", "Select another available local branch before moving this task.", branch=local_checkout_branch))
                    else:
                        checks.append(_check("local.branches_unavailable", "blocking", "Could not load the available local checkout branches."))
                else:
                    checks.append(_check("branch.collision", "blocking", "The isolated branch already exists.", branch=worktree_branch))
            if worktree_path.exists():
                checks.append(_check("path.collision", "blocking", "The isolated workspace path already exists.", path=str(worktree_path)))
    else:
        if main_status and main_status not in {"<missing>", "<status unavailable>"}:
            checks.append(_check("target.dirty", "blocking", "The local checkout must be clean before switching branches."))
        if main_status == "<status unavailable>":
            checks.append(_check("target.status_unavailable", "blocking", "Could not verify local checkout Git status."))

    if direction == "worktree_to_local" or reuse_branch:
        shared = []
        resolved_base = base_root.resolve()
        resolved_isolated_root = isolated_worktree_root(base_root).resolve()
        for item in conversation_repo.list_conversations(include_attached=True):
            if str(getattr(item, "id", "")) == conversation_id or getattr(item, "archived", False) or getattr(item, "git_isolated", False):
                continue
            candidate = str(getattr(item, "workspace_root", "") or "").strip()
            if not candidate:
                continue
            try:
                candidate_path = Path(candidate).resolve()
            except OSError:
                continue
            if (
                (candidate_path == resolved_base or candidate_path.is_relative_to(resolved_base))
                and not candidate_path.is_relative_to(resolved_isolated_root)
            ):
                shared.append(str(getattr(item, "id", "")))
        if shared:
            checks.append(_check("target.shared", "blocking", "Another active task uses the local checkout; switching its branch would affect that task.", conversation_ids=shared))

    ignored = source_snapshot.ignored
    if ignored:
        checks.append(_check("ignored.files", "warning", "Ignored dependencies and local files are not copied between workspaces.", sample=ignored))

    # Keep fingerprint bound to immutable workspace Git state + default destination so
    # execute() with a validated custom branch_name matches its preflight snapshot while
    # still invalidating on any actual workspace/HEAD/dirty drift.
    fingerprint_payload = {
        "conversation_id": conversation_id,
        "direction": direction,
        "source_path": str(source_path),
        "source_head": source_head,
        "source_branch": source_branch,
        "source_status": source_status,
        "target_path": str((managed_wt_root / conversation_id) if (direction == "local_to_worktree" and not reuse_existing_worktree) else (worktree_path if direction == "local_to_worktree" else base_root)),
        "target_head": existing_wt_head if reuse_existing_worktree else main_head,
        "target_previous_branch": main_branch,
        "target_branch": default_worktree_branch,
        "target_status": existing_wt_status if reuse_existing_worktree else main_status,
        "dirty_action": dirty_action,
        "reuse_branch": reuse_branch,
        "local_checkout_branch": local_checkout_branch,
        "local_checkout_head": local_checkout_head,
    }
    fingerprint = hashlib.sha256(json.dumps(fingerprint_payload, sort_keys=True).encode("utf-8")).hexdigest()
    return {
        "conversation_id": conversation_id,
        "target": target,
        "direction": direction,
        "source": {"path": str(source_path), "branch": fingerprint_payload["source_branch"], "head": fingerprint_payload["source_head"]},
        "destination": {
            "path": str(worktree_path if direction == "local_to_worktree" else base_root),
            "branch": worktree_branch,
        },
        "main_checkout": {
            "path": str(base_root),
            "branch": main_branch,
            "head": main_head,
        },
        "checks": checks,
        "allowed": not any(check["severity"] == "blocking" for check in checks),
        "fingerprint": fingerprint,
        "dirty_action": dirty_action,
        "reuse_branch": reuse_branch,
        "reuse_existing_worktree": reuse_existing_worktree,
        "local_branches": local_branches,
        "local_checkout_branch": local_checkout_branch,
        "supports_custom_branch": True,
        "supports_reuse_worktree": True,
    }


def stash_workspace_changes(root: Path, *, label: str) -> tuple[bool, str]:
    """Move tracked and untracked work aside for a handoff, retaining recovery."""
    marker = f"{label}-{uuid4().hex}"
    ok, output = _git(root, "stash", "push", "--include-untracked", "--message", marker)
    if not ok:
        return False, output or "Failed to stash local changes"
    # ``git stash push`` exits successfully when the checkout is already
    # clean, but reports that no stash was created. Treat that as a no-op so
    # choosing the stash path does not block an otherwise valid handoff.
    if "No local changes" in output:
        return True, ""
    ok, entries = _git(root, "stash", "list", "--format=%H%x00%gs")
    if not ok:
        return False, entries
    for entry in entries.splitlines():
        revision, _, subject = entry.partition("\x00")
        if subject.endswith(f": {marker}"):
            return True, revision
    status_ok, status_out = _git(root, "status", "--porcelain")
    if status_ok and not status_out.strip():
        return True, ""
    return False, "The handoff stash could not be identified."


def restore_workspace_stash(root: Path, stash_ref: str) -> tuple[bool, str]:
    # Try preserving staged index state first; if index/worktree overlap causes
    # ``--index`` to fail, fall back to a standard ``git stash apply`` before
    # reporting a conflict.
    ok, output = _git(root, "stash", "apply", "--index", stash_ref)
    if ok:
        return True, output
    fallback_ok, fallback_output = _git(root, "stash", "apply", stash_ref)
    if fallback_ok:
        return True, fallback_output
    return False, output or fallback_output


def drop_workspace_stash(root: Path, stash_ref: str) -> tuple[bool, str]:
    """Remove only the exact immutable handoff stash object after a clean restore."""
    clean_ref = str(stash_ref or "").strip()
    if not clean_ref:
        return True, ""
    ok, entries = _git(root, "stash", "list", "--format=%gd%x00%H")
    if not ok:
        return False, entries
    matched_selector = ""
    for entry in entries.splitlines():
        selector, _, revision = entry.partition("\x00")
        if revision.strip() == clean_ref:
            matched_selector = selector.strip()
            break
    if not matched_selector:
        return True, ""
    verify_ok, verified_sha = _git(root, "rev-parse", "--verify", matched_selector)
    if not verify_ok or verified_sha.strip() != clean_ref:
        return False, "Handoff stash index moved concurrently; skipping drop."
    return _git(root, "stash", "drop", matched_selector)


def switch_main_checkout(base_root: Path, branch: str) -> tuple[bool, str]:
    return _git(base_root, "switch", "--no-overwrite-ignore", "--end-of-options", branch)


def restore_main_checkout(
    base_root: Path,
    *,
    branch: str = "",
    head: str = "",
) -> tuple[bool, str]:
    clean_branch = str(branch or "").strip()
    if clean_branch:
        return _git(base_root, "switch", "--no-overwrite-ignore", "--end-of-options", clean_branch)
    clean_head = str(head or "").strip()
    if clean_head:
        return _git(base_root, "switch", "--no-overwrite-ignore", "--detach", "--end-of-options", clean_head)
    return False, "The previous local checkout could not be identified"


def delete_local_branch(base_root: Path, branch: str) -> tuple[bool, str]:
    clean_branch = str(branch or "").strip()
    if not clean_branch:
        return True, ""
    return _git(base_root, "branch", "-D", "--", clean_branch)
