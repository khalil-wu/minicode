"""Installed Codex desktop Markdown review request preparation."""
from __future__ import annotations

from pathlib import Path
import asyncio
from concurrent.futures import ThreadPoolExecutor
import difflib
import subprocess
from typing import Any

from backend.services.workspace_api_service import run_ui_git_metadata

_GUIDELINES = Path(__file__).parents[1] / "agent" / "codex_prompt_resources" / "desktop-review-guidelines.md"
_UNCOMMITTED = "Review the current code changes (staged, unstaged, and untracked files) and provide concise, actionable feedback in a normal Markdown response."
_BASE_BRANCH = "Review the code changes against the base branch '{baseBranch}'. The merge base commit for this comparison is {mergeBaseSha}. Run `git diff {mergeBaseSha}` to inspect the changes relative to {baseBranch}. Provide concise, actionable feedback in a normal Markdown response."
_COMMIT = "Review the code changes introduced by commit {commitSha}{titleSuffix}. Run `git show {commitSha}` to inspect the full commit. Provide concise, actionable feedback in a normal Markdown response."
_CUSTOM = "Review the repository according to the custom review instructions below and provide concise, actionable feedback in a normal Markdown response.\n\n## Custom review instructions:\n{instructions}"

_SUPPORTED_MODES = frozenset({"uncommitted", "base-branch", "commit", "custom"})
_MAX_UNTRACKED_FILES = 100
_MAX_UNTRACKED_FILE_BYTES = 512 * 1024
_MAX_REVIEW_DIFF_BYTES = 4 * 1024 * 1024


def resolve_review_model(config: Any = None, *, fallback_model: str | None = None) -> str | None:
    """Resolve dedicated `review_model` override from effective config / active profile."""
    configured = getattr(config, "review_model", None) if config is not None else None
    if configured is None and isinstance(config, dict):
        configured = config.get("review_model")
    if configured is None and config is None:
        try:
            from backend.config import load_config_layer_stack

            effective = load_config_layer_stack(cwd=None).effective_config()
            configured = effective.get("review_model") if isinstance(effective, dict) else None
        except Exception:
            configured = None
    if isinstance(configured, str) and configured.strip():
        return configured.strip()
    return fallback_model


def review_template_prompt() -> str:
    return "\n".join(["## Code review guidelines:", _GUIDELINES.read_text(encoding="utf-8").strip(), _UNCOMMITTED,
                      "## My request:", "Please review my uncommitted changes"])


def _git(cwd: Path, *args: str) -> str:
    result = run_ui_git_metadata(cwd, "-c", "core.quotePath=false", *args)
    result.check_returncode()
    return result.stdout.strip()


def _format_untracked_file_patch(git_root: Path, rel_path: str) -> str:
    """Build a unified diff patch for an untracked file in-process without spawning git per file."""
    target = git_root / rel_path
    try:
        if target.is_symlink() or not target.is_file():
            return ""
        size = target.stat().st_size
        if size > _MAX_UNTRACKED_FILE_BYTES:
            return (
                f"diff --git a/{rel_path} b/{rel_path}\n"
                f"new file mode 100644\n"
                f"--- /dev/null\n"
                f"+++ b/{rel_path}\n"
                f"@@ -0,0 +1 @@\n"
                f"+[Untracked file omitted from inline diff: {size} bytes exceeds limit]\n"
            )
        raw = target.read_bytes()
    except OSError:
        return ""
    if b"\x00" in raw[:8192]:
        return (
            f"diff --git a/{rel_path} b/{rel_path}\n"
            f"new file mode 100644\n"
            f"Binary files /dev/null and b/{rel_path} differ\n"
        )
    text = raw.decode("utf-8", errors="replace")
    lines = text.splitlines(keepends=True)
    if not lines:
        return (
            f"diff --git a/{rel_path} b/{rel_path}\n"
            f"new file mode 100644\n"
            f"--- /dev/null\n"
            f"+++ b/{rel_path}\n"
        )
    diff_lines = list(
        difflib.unified_diff([], lines, fromfile="/dev/null", tofile=f"b/{rel_path}", n=0)
    )
    body = "".join(diff_lines)
    if body and not body.endswith("\n"):
        body += "\n\\ No newline at end of file\n"
    return f"diff --git a/{rel_path} b/{rel_path}\nnew file mode 100644\n{body}"


def _bounded_untracked_patches(git_root: Path, *, current_bytes: int = 0) -> str:
    inventory = run_ui_git_metadata(git_root, "ls-files", "--others", "--exclude-standard", "-z")
    inventory.check_returncode()
    paths = [p for p in inventory.stdout.split("\0") if p]
    patches: list[str] = []
    used_bytes = current_bytes
    for rel_path in paths[:_MAX_UNTRACKED_FILES]:
        if used_bytes >= _MAX_REVIEW_DIFF_BYTES:
            break
        patch = _format_untracked_file_patch(git_root, rel_path)
        if not patch:
            continue
        patch_bytes = len(patch.encode("utf-8"))
        if used_bytes + patch_bytes > _MAX_REVIEW_DIFF_BYTES:
            break
        patches.append(patch)
        used_bytes += patch_bytes
    return "".join(patches)


def _uncommitted_diff(git_root: Path) -> str:
    try:
        baseline = _git(git_root, "rev-parse", "--verify", "--quiet", "HEAD")
    except subprocess.CalledProcessError as exc:
        if exc.returncode != 1:
            raise
        baseline = _git(git_root, "hash-object", "-t", "tree", "--stdin")
    args = ("-c", "core.quotePath=false", "diff", "--no-color", "--no-textconv", "--no-ext-diff")
    result = run_ui_git_metadata(git_root, *args, baseline, "--")
    result.check_returncode()
    base_patch = result.stdout
    base_bytes = len(base_patch.encode("utf-8"))
    if base_bytes > _MAX_REVIEW_DIFF_BYTES:
        base_patch = base_patch.encode("utf-8")[:_MAX_REVIEW_DIFF_BYTES].decode("utf-8", errors="ignore")
        return base_patch
    untracked_patch = _bounded_untracked_patches(git_root, current_bytes=base_bytes)
    return base_patch + untracked_patch


def code_review_options(cwd: Path) -> dict[str, Any]:
    coro = code_review_options_on_executor(str(cwd), None)
    try:
        asyncio.get_running_loop()
    except RuntimeError:
        return asyncio.run(coro)
    with ThreadPoolExecutor(max_workers=1) as pool:
        return pool.submit(asyncio.run, coro).result()


async def _review_location(cwd, service):
    from backend.diff.git_integration import _read_git

    git_root = (await _read_git(cwd, "rev-parse", "--show-toplevel", service=service)).strip()
    if service is None:
        return str(Path(cwd)), str(Path(git_root))
    root = service.resolve(git_root)
    remote = service.context.turn_environment.is_remote
    return (service.cwd.uri, root.uri) if remote else (service.cwd.native, root.native)


async def code_review_options_on_executor(cwd, service) -> dict[str, Any]:
    from backend.diff.comparison import review_options

    directory, git_root = await _review_location(cwd, service)
    options = await review_options(cwd, service)
    default = options["default_base_branch"]
    targets = list(dict.fromkeys([*([default] if default else []), *options["branches"]]))
    return {"cwd": directory, "gitRoot": git_root, "currentBranch": options["current_branch"] or "HEAD",
        "branches": [branch for branch in targets if branch != options["current_branch"]],
        "defaultBaseBranch": default, "comparisonStatus": options["comparison_status"], "reason": options["reason"]}


async def prepare_code_review_on_executor(
    cwd,
    service,
    mode,
    base_branch="",
    merge_base_sha="",
    request_message="",
    *,
    commit_sha="",
    commit_title="",
    custom_instructions="",
    local_instructions="",
):
    directory, git_root = await _review_location(cwd, service)
    if service is None:
        return await _prepare_repository_review(
            directory,
            git_root,
            None,
            mode,
            base_branch,
            merge_base_sha,
            request_message,
            commit_sha=commit_sha,
            commit_title=commit_title,
            custom_instructions=custom_instructions,
            local_instructions=local_instructions,
        )
    from backend.workspace.executor_editor import ExecutorEditorService

    # Source prepares repository-relative review patches. Keep the original
    # captured execution attachment/lease while selecting its real Git root;
    # the caller's cwd remains the public review scope's cwd.
    async with ExecutorEditorService(service.context, editor_root=service.resolve(git_root),
            application_config=service.application_config) as repository:
        return await _prepare_repository_review(
            directory,
            git_root,
            repository,
            mode,
            base_branch,
            merge_base_sha,
            request_message,
            commit_sha=commit_sha,
            commit_title=commit_title,
            custom_instructions=custom_instructions,
            local_instructions=local_instructions,
        )


async def _prepare_repository_review(
    directory,
    git_root,
    service,
    mode,
    base_branch,
    merge_base_sha,
    request_message,
    *,
    commit_sha="",
    commit_title="",
    custom_instructions="",
    local_instructions="",
):
    from backend.diff.comparison import branch_comparison
    from backend.diff.git_integration import (get_comparison_diff, get_uncommitted_diff, get_untracked_files,
        get_untracked_file_diffs, _read_git)

    scope = {"mode": mode, "cwd": directory, "gitRoot": git_root}
    if mode == "uncommitted":
        result = await get_uncommitted_diff(git_root, service=service)
        untracked = (await get_untracked_files(git_root, service=service))[:_MAX_UNTRACKED_FILES]
        additions = await get_untracked_file_diffs(git_root, untracked, service=service)
        paths = set(untracked)
        patch = "".join(file.patch for file in result.files if file.path not in paths or file.status == "U")
        patch += "".join(file.patch for file in additions)
        instructions, request = _UNCOMMITTED, "Please review my uncommitted changes"
    elif mode == "base-branch":
        if not base_branch.strip():
            raise ValueError("Select a base branch for code review.")
        comparison = await branch_comparison(git_root, service, base_branch=base_branch, merge_base_sha=merge_base_sha or None)
        sha = comparison["merge_base_sha"]
        scope.update(baseBranch=base_branch, mergeBaseSha=sha)
        result = await get_comparison_diff(git_root, [sha], service=service, worktree=True)
        untracked = (await get_untracked_files(git_root, service=service))[:_MAX_UNTRACKED_FILES]
        additions = await get_untracked_file_diffs(git_root, untracked, service=service)
        paths = set(untracked)
        patch = "".join(file.patch for file in result.files if file.path not in paths or file.status == "U")
        patch += "".join(file.patch for file in additions)
        instructions = _BASE_BRANCH.format(baseBranch=base_branch, mergeBaseSha=sha)
        source_branch = (await _read_git(git_root, "symbolic-ref", "--quiet", "--short", "HEAD",
            service=service, allowed_exit_codes=(0, 1))).strip() or "HEAD"
        request = f"Please review changes on {source_branch} against {base_branch}"
    elif mode == "commit":
        raw_sha = str(commit_sha or "").strip()
        if not raw_sha:
            raise ValueError("Commit review requires a non-empty commit sha.")
        resolved_sha = (await _read_git(
            git_root, "rev-parse", "--verify", "--end-of-options", f"{raw_sha}^{{commit}}",
            service=service,
        )).strip()
        resolved_title = str(commit_title or "").strip()
        if not resolved_title:
            resolved_title = (await _read_git(
                git_root, "show", "-s", "--format=%s", resolved_sha,
                service=service,
            )).strip()
        patch = await _read_git(
            git_root, "-c", "core.quotePath=false", "show", "--format=",
            "--no-color", "--no-textconv", "--no-ext-diff", resolved_sha, "--",
            service=service,
        )
        scope.update(commitSha=resolved_sha)
        if resolved_title:
            scope["commitTitle"] = resolved_title
        title_suffix = f" ({resolved_title})" if resolved_title else ""
        instructions = _COMMIT.format(commitSha=resolved_sha, titleSuffix=title_suffix)
        request = f"Please review commit {resolved_sha[:12]}{title_suffix}"
    elif mode == "custom":
        clean_instructions = str(custom_instructions or request_message or "").strip()
        if not clean_instructions:
            raise ValueError("Custom code review requires non-empty instructions.")
        scope.update(instructions=clean_instructions)
        result = await get_uncommitted_diff(git_root, service=service)
        untracked = (await get_untracked_files(git_root, service=service))[:_MAX_UNTRACKED_FILES]
        additions = await get_untracked_file_diffs(git_root, untracked, service=service)
        paths = set(untracked)
        patch = "".join(file.patch for file in result.files if file.path not in paths or file.status == "U")
        patch += "".join(file.patch for file in additions)
        instructions = _CUSTOM.format(instructions=clean_instructions)
        request = clean_instructions
    else:
        raise ValueError("Code review target must be uncommitted, base-branch, commit, or custom.")
    if len(patch.encode("utf-8")) > _MAX_REVIEW_DIFF_BYTES:
        patch = patch.encode("utf-8")[:_MAX_REVIEW_DIFF_BYTES].decode("utf-8", errors="ignore")
    request = request_message or request
    prompt = _build_review_prompt(instructions, request, local_instructions)
    return {"scope": scope, "prompt": prompt, "requestMessage": request, "diff": patch}


def normalize_code_review_scope(raw: Any) -> dict[str, Any]:
    if not isinstance(raw, dict) or raw.get("mode") not in _SUPPORTED_MODES:
        raise ValueError("Code review target must be uncommitted, base-branch, commit, or custom.")
    for field in ("cwd", "gitRoot"):
        if not isinstance(raw.get(field), str) or not raw[field].strip():
            raise ValueError(f"Code review {field} is required.")
    if raw["mode"] == "base-branch" and any(not isinstance(raw.get(field), str) or not raw[field].strip() for field in ("baseBranch", "mergeBaseSha")):
        raise ValueError("Base branch review requires a branch and its resolved merge base.")
    if raw["mode"] == "commit" and (not isinstance(raw.get("commitSha"), str) or not raw["commitSha"].strip()):
        raise ValueError("Commit review requires a commitSha.")
    if raw["mode"] == "custom" and (not isinstance(raw.get("instructions"), str) or not raw["instructions"].strip()):
        raise ValueError("Custom code review requires non-empty instructions.")
    return {
        key: raw[key]
        for key in ("mode", "cwd", "gitRoot", "baseBranch", "mergeBaseSha", "commitSha", "commitTitle", "instructions")
        if key in raw
    }


def _build_review_prompt(instructions: str, request: str, local_instructions: str = "") -> str:
    """Same installed prompt, with the user's Code Review › Review instructions appended."""
    guidelines = _GUIDELINES.read_text(encoding="utf-8").strip()
    local = str(local_instructions or "").strip()
    parts = ["## Code review guidelines:", guidelines, instructions]
    if local:
        parts.extend(["## Review instructions:", local])
    parts.extend(["## My request:", request])
    return "\n".join(parts)


def prepare_code_review(
    cwd: Path,
    mode: str,
    base_branch: str = "",
    merge_base_sha: str = "",
    request_message: str = "",
    *,
    commit_sha: str = "",
    commit_title: str = "",
    custom_instructions: str = "",
    local_instructions: str = "",
) -> dict[str, Any]:
    git_root = Path(_git(cwd, "rev-parse", "--show-toplevel"))
    scope: dict[str, Any] = {"mode": mode, "cwd": str(cwd), "gitRoot": str(git_root)}
    if mode == "uncommitted":
        instructions = _UNCOMMITTED
        request = "Please review my uncommitted changes"
        patch = _uncommitted_diff(git_root)
    elif mode == "base-branch":
        if not base_branch.strip():
            raise ValueError("Select a base branch for code review.")
        # A cold review keeps the merge-base pinned by its accepted input.
        if merge_base_sha:
            sha = _git(git_root, "rev-parse", "--verify", "--end-of-options", f"{merge_base_sha}^{{commit}}")
        else:
            base_sha = _git(git_root, "rev-parse", "--verify", "--end-of-options", f"{base_branch}^{{commit}}")
            sha = _git(git_root, "merge-base", "HEAD", base_sha)
        scope.update(baseBranch=base_branch, mergeBaseSha=sha)
        instructions = _BASE_BRANCH.format(baseBranch=base_branch, mergeBaseSha=sha)
        source_branch = _git(git_root, "branch", "--show-current") or "HEAD"
        request = f"Please review changes on {source_branch} against {base_branch}"
        result = run_ui_git_metadata(git_root, "-c", "core.quotePath=false", "diff", "--no-color", "--no-textconv", "--no-ext-diff", sha, "--")
        result.check_returncode()
        base_patch = result.stdout
        base_bytes = len(base_patch.encode("utf-8"))
        if base_bytes > _MAX_REVIEW_DIFF_BYTES:
            patch = base_patch.encode("utf-8")[:_MAX_REVIEW_DIFF_BYTES].decode("utf-8", errors="ignore")
        else:
            patch = base_patch + _bounded_untracked_patches(git_root, current_bytes=base_bytes)
    elif mode == "commit":
        raw_sha = str(commit_sha or "").strip()
        if not raw_sha:
            raise ValueError("Commit review requires a non-empty commit sha.")
        resolved_sha = _git(git_root, "rev-parse", "--verify", "--end-of-options", f"{raw_sha}^{{commit}}")
        resolved_title = str(commit_title or "").strip() or _git(git_root, "show", "-s", "--format=%s", resolved_sha)
        scope["commitSha"] = resolved_sha
        if resolved_title:
            scope["commitTitle"] = resolved_title
        title_suffix = f" ({resolved_title})" if resolved_title else ""
        instructions = _COMMIT.format(commitSha=resolved_sha, titleSuffix=title_suffix)
        request = f"Please review commit {resolved_sha[:12]}{title_suffix}"
        result = run_ui_git_metadata(
            git_root, "-c", "core.quotePath=false", "show", "--format=",
            "--no-color", "--no-textconv", "--no-ext-diff", resolved_sha, "--",
        )
        result.check_returncode()
        patch = result.stdout
    elif mode == "custom":
        clean_instructions = str(custom_instructions or request_message or "").strip()
        if not clean_instructions:
            raise ValueError("Custom code review requires non-empty instructions.")
        scope["instructions"] = clean_instructions
        instructions = _CUSTOM.format(instructions=clean_instructions)
        request = clean_instructions
        patch = _uncommitted_diff(git_root)
    else:
        raise ValueError("Code review target must be uncommitted, base-branch, commit, or custom.")
    if len(patch.encode("utf-8")) > _MAX_REVIEW_DIFF_BYTES:
        patch = patch.encode("utf-8")[:_MAX_REVIEW_DIFF_BYTES].decode("utf-8", errors="ignore")
    request = request_message or request
    prompt = _build_review_prompt(instructions, request, local_instructions)
    return {"scope": scope, "prompt": prompt, "requestMessage": request, "diff": patch}
