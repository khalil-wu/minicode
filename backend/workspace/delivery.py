from __future__ import annotations
import asyncio
from pathlib import Path
import re
import sys
from typing import Any, Literal
from fastapi import HTTPException
from pydantic import BaseModel, Field
from backend.runtime_env import detect_fsmonitor_override_async, sanitized_git_env
from backend.subprocesses import communicate, spawn_exec
from backend.services.github_service import (
    GitHubCommandError, github_cli_command, github_connection_status, github_repository_context,
)
from backend.services.git_settings_service import get_git_preferences


_STASH_REF_PATTERN = re.compile(r"^stash@\{\d+\}$")
_COMMIT_HASH_PATTERN = re.compile(r"^[0-9a-fA-F]{4,40}$")
_TAG_DISALLOWED_CHARS = re.compile(r"[\s~^:?*\[\\\x00-\x1f\x7f]")


def validate_stash_ref(ref: str) -> str:
    candidate = ref.strip()
    if not _STASH_REF_PATTERN.match(candidate):
        raise HTTPException(status_code=422, detail="无效的贮藏引用。")
    return candidate


def validate_git_commit_ref(ref: str) -> str:
    candidate = ref.strip()
    if not _COMMIT_HASH_PATTERN.match(candidate):
        raise HTTPException(status_code=422, detail="无效的提交哈希。")
    return candidate


def validate_git_tag_name(name: str) -> str:
    candidate = name.strip()
    if (
        not candidate
        or candidate.startswith("-")
        or candidate.startswith("/")
        or candidate.endswith("/")
        or candidate.endswith(".")
        or candidate.endswith(".lock")
        or ".." in candidate
        or "//" in candidate
        or "@{" in candidate
        or _TAG_DISALLOWED_CHARS.search(candidate)
    ):
        raise HTTPException(status_code=422, detail="无效的标签名称。")
    return candidate


def validate_git_rebase_target(ref: str) -> str:
    """Validate a target branch/commit ref for non-interactive `git rebase`."""
    candidate = ref.strip()
    if (
        not candidate
        or candidate.startswith("-")
        or candidate.startswith("/")
        or candidate.endswith("/")
        or candidate.endswith(".lock")
        or ".." in candidate
        or "//" in candidate
        or "@{" in candidate
        or _TAG_DISALLOWED_CHARS.search(candidate)
    ):
        raise HTTPException(status_code=422, detail="无效的变基目标分支或提交引用。")
    return candidate


def validate_git_switch_target(branch: str) -> str:
    """Validate a target local or remote-tracking branch name for `git switch`."""
    candidate = branch.strip()
    if (
        not candidate
        or candidate.startswith("-")
        or candidate.startswith("/")
        or candidate.startswith(".")
        or candidate.endswith("/")
        or candidate.endswith(".")
        or candidate.endswith(".lock")
        or ".." in candidate
        or "//" in candidate
        or "@{" in candidate
        or _TAG_DISALLOWED_CHARS.search(candidate)
    ):
        raise HTTPException(status_code=422, detail="无效的分支名称。")
    return candidate


def parse_git_log_graph_output(output: str) -> list[dict[str, Any]]:
    """Parse NUL-terminated records with the full message after the metadata lines."""
    commits: list[dict[str, Any]] = []
    for record in output.split("\0"):
        fields = record.split("\n", 7)
        if len(fields) != 8:
            continue
        full_hash, short_hash, parents, author, relative_date, subject, refs, message = fields
        if not full_hash:
            continue
        commits.append({
            "hash": full_hash,
            "short_hash": short_hash,
            "parents": parents.split(),
            "author": author,
            "relative_date": relative_date,
            "subject": subject,
            "refs": [ref.strip() for ref in refs.split(",") if ref.strip()],
            "message": message.removesuffix("\n"),
        })
    return commits


async def workspace_git_log(
    root: Path,
    *,
    limit: int = 25,
    skip: int = 0,
    service=None,
) -> dict[str, Any]:
    async def run(command, *, allow_failure=False):
        if service is None:
            return await run_delivery_command(root, command, allow_failure=allow_failure)
        from backend.workspace.executor_git import run_executor_git
        result = await run_executor_git(service, command)
        output, error = result.stdout.decode("utf-8", errors="replace").strip(), result.stderr.decode("utf-8", errors="replace").strip()
        if result.returncode and not allow_failure:
            raise HTTPException(409, error or output or "Git 操作失败")
        return output, result.returncode, error

    _, status, _ = await run(["git", "rev-parse", "--show-toplevel"], allow_failure=True)
    if status != 0:
        return {"is_git_repo": False, "commits": [], "has_more": False, "tags": []}

    clamped_limit = max(1, min(100, int(limit)))
    clamped_skip = max(0, int(skip))
    fmt = "%H%n%h%n%P%n%an%n%ar%n%s%n%D%n%B"
    context = await git_graph_context(run)
    graph_refs = [ref["id"] for ref in (context["current"], context["remote"], context["base"]) if ref]
    log_out, log_status, _ = await run(
        [
            "git", "-c", "i18n.logOutputEncoding=UTF-8", "log", "-z", "--date-order",
            f"--skip={clamped_skip}", f"-n{clamped_limit + 1}", f"--format={fmt}",
            *dict.fromkeys(graph_refs),
        ],
        allow_failure=True,
    )
    if log_status != 0:
        return {"is_git_repo": True, "commits": [], "has_more": False, "tags": [], "history_context": context}

    parsed = parse_git_log_graph_output(log_out)
    has_more = len(parsed) > clamped_limit
    for item in parsed:
        item["references"] = [ref for ref in context["refs"] if ref["revision"] == item["hash"]]
    tag_out, tag_status, _ = await run(["git", "tag", "--sort=-creatordate"], allow_failure=True)
    tags = [line.strip() for line in tag_out.splitlines() if line.strip()][:50] if tag_status == 0 else []
    return {
        "is_git_repo": True,
        "commits": parsed[:clamped_limit],
        "has_more": has_more,
        "tags": tags,
        "history_context": context,
    }


async def git_graph_context(run) -> dict[str, Any]:
    """GitHistoryProvider's named current/upstream/base refs, on the same executor."""
    output, _, _ = await run(["git", "for-each-ref", "--format=%(refname)%00%(objectname)%00%(*objectname)%00%(upstream)",
        "refs/heads", "refs/remotes", "refs/tags"])
    refs = []
    upstream = {}
    for line in output.splitlines():
        parts = line.split("\0")
        if len(parts) != 4 or parts[0].endswith("/HEAD"):
            continue
        ref, revision, peeled, tracking = parts
        category = "branches" if ref.startswith("refs/heads/") else "remote branches" if ref.startswith("refs/remotes/") else "tags"
        name = ref.removeprefix("refs/heads/").removeprefix("refs/remotes/").removeprefix("refs/tags/")
        refs.append({"id": ref, "name": name, "revision": peeled or revision, "category": category})
        upstream[ref] = tracking
    refs.sort(key=lambda ref: ({"branches": 0, "remote branches": 1, "tags": 2}[ref["category"]], ref["name"]))
    by_id = {ref["id"]: ref for ref in refs}
    current_id, _, _ = await run(["git", "symbolic-ref", "--quiet", "HEAD"], allow_failure=True)
    head, _, _ = await run(["git", "rev-parse", "--verify", "--quiet", "HEAD^{commit}"], allow_failure=True)
    current = by_id.get(current_id) or ({"id": head, "name": head, "revision": head, "category": "branches"} if head else None)
    remote = by_id.get(upstream.get(current_id, ""))
    base = None
    if current_id.startswith("refs/heads/"):
        branch = current_id.removeprefix("refs/heads/")
        cached, _, _ = await run(["git", "config", "--get", f"branch.{branch}.vscode-merge-base"], allow_failure=True)
        base = by_id.get(cached) or by_id.get(f"refs/remotes/{cached}")
        if base is None:
            created, _, _ = await run(["git", "reflog", "show", "--format=%gs", "--grep-reflog=branch: Created from .", current_id], allow_failure=True)
            records = created.splitlines()
            source = records[0].removeprefix("branch: Created from ") if len(records) == 1 else ""
            if source == "HEAD":
                checkout, _, _ = await run(["git", "reflog", "show", "--format=%gs", "HEAD", f"--grep-reflog=checkout: moving from .* to {re.escape(branch)}$"], allow_failure=True)
                matches = re.findall(r"^checkout: moving from (\S+) to ", checkout, re.MULTILINE)
                source = matches[-1] if matches else ""
            candidate = by_id.get(source) or by_id.get(f"refs/heads/{source}") or by_id.get(f"refs/remotes/{source}")
            base = candidate if candidate and candidate["category"] == "remote branches" else by_id.get(upstream.get(candidate["id"], "")) if candidate else None
        if base is None:
            remotes, _, _ = await run(["git", "remote"])
            names = remotes.splitlines()
            default_remote = "origin" if "origin" in names else names[0] if names else ""
            if default_remote:
                default_ref, _, _ = await run(["git", "symbolic-ref", "--quiet", f"refs/remotes/{default_remote}/HEAD"], allow_failure=True)
                base = by_id.get(default_ref)
    if base and (base["category"] != "remote branches" or remote and base["id"] == remote["id"]):
        base = None
    return {"refs": refs, "current": current, "remote": remote, "base": base}


async def git_graph_checkout_command(ref: str, run, *, program="git") -> list[str]:
    if not ref.startswith(("refs/heads/", "refs/remotes/", "refs/tags/")):
        raise HTTPException(422, "Invalid selected Git reference")
    await run(["git", "check-ref-format", ref])
    _, code, _ = await run(["git", "show-ref", "--verify", "--quiet", ref], allow_failure=True)
    if code:
        raise HTTPException(409, "The selected Git reference is unavailable")
    if not ref.startswith("refs/remotes/"):
        name = ref.removeprefix("refs/heads/").removeprefix("refs/tags/")
        return [program, "checkout", "-q", name]
    branches, _, _ = await run(["git", "for-each-ref", "--format=%(refname:short)%00%(upstream)", "refs/heads"])
    for line in branches.splitlines():
        fields = line.split("\0")
        if len(fields) == 2 and fields[1] == ref:
            return [program, "checkout", "-q", fields[0]]
    return [program, "checkout", "-q", "--track", ref.removeprefix("refs/remotes/")]


def parse_stash_list_output(output: str) -> list[dict[str, str]]:
    return [
        {
            "ref": line.split("\t", 1)[0],
            "summary": line.split("\t", 1)[1] if "\t" in line else "",
        }
        for line in output.splitlines()
        if line.strip()
    ]


_BLAME_HEADER_RE = re.compile(r"^([0-9a-f]{40})\s+\d+\s+(\d+)(?:\s+\d+)?$")


def parse_git_blame_porcelain(output: str) -> list[dict[str, Any]]:
    """Parse `git blame --line-porcelain` output into per-line blame metadata."""
    if not output:
        return []
    commits: dict[str, dict[str, Any]] = {}
    entries: list[dict[str, Any]] = []
    current_sha = ""
    current_line = 0

    def _flush_current() -> None:
        nonlocal current_sha, current_line
        if not current_sha or current_line <= 0:
            return
        meta = commits.get(current_sha, {})
        uncommitted = current_sha == ("0" * 40)
        entries.append({
            "line": current_line,
            "sha": current_sha,
            "short_sha": current_sha[:7],
            "author": str(meta.get("author") or ("Not Committed Yet" if uncommitted else "")),
            "author_time": int(meta.get("author_time") or 0),
            "summary": str(meta.get("summary") or ("Not Committed Yet" if uncommitted else "")),
            "uncommitted": uncommitted,
        })
        current_sha = ""
        current_line = 0

    for raw_line in output.splitlines():
        if raw_line.startswith("\t"):
            _flush_current()
            continue
        match = _BLAME_HEADER_RE.match(raw_line)
        if match:
            if current_sha and current_line > 0:
                _flush_current()
            current_sha = match.group(1)
            current_line = int(match.group(2))
            commits.setdefault(current_sha, {})
            continue
        if not current_sha:
            continue
        meta = commits[current_sha]
        if raw_line.startswith("author "):
            meta["author"] = raw_line[len("author "):].strip()
        elif raw_line.startswith("author-time "):
            try:
                meta["author_time"] = int(raw_line[len("author-time "):].strip())
            except ValueError:
                meta["author_time"] = 0
        elif raw_line.startswith("summary "):
            meta["summary"] = raw_line[len("summary "):].strip()

    _flush_current()
    return entries


async def workspace_git_blame(root: Path, file_path: str) -> dict[str, Any]:
    """Return line-by-line Git blame metadata, or available=False if not tracked."""
    _, repo_status, _ = await run_delivery_command(
        root, ["git", "rev-parse", "--show-toplevel"], allow_failure=True
    )
    if repo_status != 0:
        return {"available": False, "lines": []}
    output, blame_status, _ = await run_delivery_command(
        root,
        [
            "git",
            "-c",
            "attr.tree=",
            "-c",
            "core.attributesFile=",
            "blame",
            "--no-textconv",
            "--line-porcelain",
            "--",
            file_path,
        ],
        allow_failure=True,
    )
    if blame_status != 0:
        return {"available": False, "lines": []}
    return {"available": True, "lines": parse_git_blame_porcelain(output)}


class GitDeliveryRequest(BaseModel):
    action: Literal[
        "commit",
        "push",
        "publish",
        "pull",
        "sync",
        "merge_continue",
        "draft_pr",
        "create_pr",
        "branch",
        "switch",
        "checkout_detached",
        "checkout_ref",
        "branch_delete",
        "tag_delete",
        "init",
        "stash_push",
        "stash_pop",
        "stash_apply",
        "stash_drop",
        "tag_create",
        "cherry_pick",
        "cherry_pick_continue",
        "cherry_pick_abort",
        "reset",
        "rebase_start",
        "rebase_continue",
        "rebase_abort",
        "rebase_skip",
    ]
    message: str = Field(default="", max_length=20000)
    remote: str = ""
    branch: str = ""
    base: str = ""
    title: str = Field(default="", max_length=200)
    body: str = Field(default="", max_length=50000)
    expected_branch: str = ""
    expected_registration_id: str = ""
    force_with_lease: bool = False
    force_branch: bool = False
    amend: bool = False
    stage_all: bool = False
    stash_ref: str = ""
    include_untracked: bool = False
    tag_name: str = ""
    commit_hash: str = ""
    reset_mode: Literal["soft", "mixed"] = "soft"
    rebase_onto: str = ""


async def run_delivery_command(
    root: Path,
    command: list[str],
    *,
    input_data: bytes | None = None,
    allow_failure=False,
):
    git_env = {
        **sanitized_git_env(root),
        "GIT_TERMINAL_PROMPT": "0",
        "GIT_OPTIONAL_LOCKS": "0",
        "GIT_EDITOR": "true",
        "GH_PROMPT_DISABLED": "1",
    }
    effective_command = list(command)
    if effective_command and Path(effective_command[0]).name.lower() in {"git", "git.exe"}:
        hooks_path = "NUL" if sys.platform == "win32" else "/dev/null"
        fsmonitor_cfg = await detect_fsmonitor_override_async(root, env=git_env)
        effective_command = [
            effective_command[0],
            "--no-optional-locks",
            "-c",
            "safe.bareRepository=explicit",
            "-c",
            f"core.hooksPath={hooks_path}",
            "-c",
            fsmonitor_cfg,
            *effective_command[1:],
        ]
    try:
        process = await spawn_exec(
            *effective_command,
            cwd=root,
            env=git_env,
            stdin=asyncio.subprocess.PIPE if input_data is not None else asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
    except FileNotFoundError as exc:
        raise HTTPException(status_code=503, detail=f"未找到 {command[0]}，请安装后重试。") from exc
    stdout, stderr = await communicate(process, input_data=input_data, timeout=120)
    output = stdout.decode("utf-8", errors="replace").strip()
    error = stderr.decode("utf-8", errors="replace").strip()
    if process.returncode and not allow_failure:
        raise HTTPException(status_code=409, detail=error or output or "Git 操作失败")
    return output, process.returncode, error


async def _is_rebase_in_progress(root: Path) -> bool:
    merge_path, apply_path = await asyncio.gather(
        run_delivery_command(root, ["git", "rev-parse", "--git-path", "rebase-merge"], allow_failure=True),
        run_delivery_command(root, ["git", "rev-parse", "--git-path", "rebase-apply"], allow_failure=True),
    )
    for raw_path, code, _ in (merge_path, apply_path):
        if code != 0 or not raw_path.strip():
            continue
        candidate = Path(raw_path.strip())
        resolved = candidate if candidate.is_absolute() else (root / candidate)
        if resolved.exists():
            return True
    return False


async def _is_cherry_pick_in_progress(root: Path) -> bool:
    raw_path, code, _ = await run_delivery_command(
        root, ["git", "rev-parse", "--git-path", "CHERRY_PICK_HEAD"], allow_failure=True
    )
    if code != 0 or not raw_path.strip():
        return False
    candidate = Path(raw_path.strip())
    resolved = candidate if candidate.is_absolute() else (root / candidate)
    return resolved.exists()


def parse_delivery_worktree_status(output: str) -> dict[str, Any]:
    """Read Git's NUL-delimited porcelain-v2 records, including rename pairs."""
    result: dict[str, Any] = {
        "ahead": 0, "behind": 0, "staged_count": 0, "modified_count": 0,
        "untracked_count": 0, "conflicts": [], "has_changes": False,
    }
    records = iter(output.split("\0"))
    for record in records:
        if record.startswith("# branch.ab "):
            ahead, behind = record[len("# branch.ab "):].split()
            result.update(ahead=int(ahead.removeprefix("+")), behind=int(behind.removeprefix("-")))
        elif record.startswith("? "):
            result["untracked_count"] += 1
        elif record.startswith("u "):
            result["conflicts"].append(record.split(" ", 10)[10])
        elif record.startswith(("1 ", "2 ")):
            xy = record.split(" ", 2)[1]
            result["staged_count"] += int(xy[0] != ".")
            result["modified_count"] += int(xy[1] != ".")
            if record.startswith("2 "):
                next(records, None)  # Original path is a separate NUL record, not a change.
    result["has_changes"] = bool(result["staged_count"] or result["modified_count"]
                                  or result["untracked_count"] or result["conflicts"])
    return result


def delivery_sync_target(status: dict[str, Any]) -> tuple[str, str]:
    """Resolve the tracked upstream, without treating a selected push remote as it."""
    if not status.get("branch") or not status.get("upstream"):
        raise HTTPException(409, "当前分支没有上游分支，请先发布分支。")
    if status.get("conflicts") or any(status.get(key) for key in (
        "merge_in_progress", "rebase_in_progress", "cherry_pick_in_progress",
    )):
        raise HTTPException(409, "请先解决冲突并完成当前 Git 操作。")
    remote = str(status.get("upstream_remote") or "")
    branch = str(status.get("upstream_branch") or "")
    if remote not in {*status.get("remotes", []), "."} or not branch:
        raise HTTPException(409, "上游分支配置已变化，请刷新后再操作。")
    return remote, validate_git_switch_target(branch)


async def git_delivery_status(root: Path, *, include_github: bool = True):
    repo, status, error = await run_delivery_command(
        root, ["git", "rev-parse", "--show-toplevel"], allow_failure=True
    )
    if status:
        return {"is_git_repo": False, "error": error, "preferences": get_git_preferences().model_dump()}
    branch, remotes, upstream, log, stashes, rebase_in_progress, cherry_pick_in_progress, worktree, merge = await asyncio.gather(
        run_delivery_command(root, ["git", "branch", "--show-current"]),
        run_delivery_command(root, ["git", "remote"]),
        run_delivery_command(
            root,
            ["git", "rev-parse", "--abbrev-ref", "@{upstream}"],
            allow_failure=True,
        ),
        run_delivery_command(
            root, ["git", "log", "-8", "--format=%h%x09%s"], allow_failure=True
        ),
        run_delivery_command(
            root, ["git", "stash", "list", "--format=%gd%x09%gs"], allow_failure=True
        ),
        _is_rebase_in_progress(root),
        _is_cherry_pick_in_progress(root),
        run_delivery_command(root, ["git", "status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all"]),
        run_delivery_command(root, ["git", "rev-parse", "--verify", "-q", "MERGE_HEAD"], allow_failure=True),
    )
    tracking_remote, tracking_branch = await asyncio.gather(
        run_delivery_command(root, ["git", "config", "--get", f"branch.{branch[0]}.remote"], allow_failure=True),
        run_delivery_command(root, ["git", "config", "--get", f"branch.{branch[0]}.merge"], allow_failure=True),
    ) if branch[0] else (("", 1, ""), ("", 1, ""))
    result = {
        "is_git_repo": True,
        "repo_root": repo,
        "branch": branch[0],
        "remotes": remotes[0].splitlines(),
        "upstream": upstream[0] if upstream[1] == 0 else "",
        "upstream_remote": tracking_remote[0] if tracking_remote[1] == 0 else "",
        "upstream_branch": tracking_branch[0].removeprefix("refs/heads/") if tracking_branch[1] == 0 else "",
        **parse_delivery_worktree_status(worktree[0]),
        "commits": [
            {"hash": line.split("\t", 1)[0], "subject": line.split("\t", 1)[1]}
            for line in log[0].splitlines()
        ],
        "stashes": parse_stash_list_output(stashes[0]) if stashes[1] == 0 else [],
        "detached": not branch[0],
        "rebase_in_progress": rebase_in_progress,
        "cherry_pick_in_progress": cherry_pick_in_progress,
        "merge_in_progress": merge[1] == 0,
        "preferences": get_git_preferences().model_dump(),
    }
    if include_github:
        repository = await github_repository_context(root)
        connection = {"available": bool(github_cli_command()), "authenticated": False,
            "message": "当前仓库未关联 GitHub。"}
        if repository["eligible"]:
            try:
                connection = await github_connection_status()
            except (GitHubCommandError, OSError, asyncio.TimeoutError):
                connection = {"available": bool(github_cli_command()), "authenticated": None,
                    "message": "无法确认 GitHub 连接，请刷新 Git 状态。"}
        result["github"] = {**repository, **connection}
    return result


async def git_delivery_action(root: Path, request: GitDeliveryRequest):
    if request.action == "init":
        output, _, _ = await run_delivery_command(root, ["git", "init", "-b", "main"])
        return {"message": output}
    status = await git_delivery_status(root, include_github=False)
    if not status["is_git_repo"]:
        raise HTTPException(status_code=409, detail="当前文件夹没有 Git 仓库。")
    if request.expected_branch != status["branch"]:
        raise HTTPException(
            status_code=409, detail="当前分支已经变化，请刷新后再操作。"
        )
    if request.action == "branch":
        target = validate_git_switch_target(request.branch)
        await run_delivery_command(
            root, ["git", "check-ref-format", "--branch", target]
        )
        commit = validate_git_commit_ref(request.commit_hash) if request.commit_hash.strip() else ""
        output, _, _ = await run_delivery_command(root,
            ["git", "checkout", "-q", "-b", target, "--no-track", commit] if commit else ["git", "switch", "-c", target])
    elif request.action == "checkout_detached":
        commit = validate_git_commit_ref(request.commit_hash)
        output, _, _ = await run_delivery_command(root, ["git", "checkout", "-q", "--detach", commit])
    elif request.action == "checkout_ref":
        async def run(command, *, allow_failure=False):
            return await run_delivery_command(root, command, allow_failure=allow_failure)
        output, _, _ = await run_delivery_command(root, await git_graph_checkout_command(request.branch, run))
    elif request.action == "branch_delete":
        target = validate_git_switch_target(request.branch)
        await run_delivery_command(root, ["git", "check-ref-format", "--branch", target])
        if request.remote:
            if request.remote not in status["remotes"]:
                raise HTTPException(422, "所选远程已经变化，请刷新后再操作。")
            if request.remote == status["upstream_remote"] and target == status["upstream_branch"]:
                raise HTTPException(409, "The remote branch of the active branch cannot be deleted.")
            output, _, _ = await run_delivery_command(root, ["git", "push", request.remote, "--delete", target])
        else:
            if target == status["branch"]:
                raise HTTPException(409, "The active branch cannot be deleted.")
            output, code, error = await run_delivery_command(root, ["git", "branch", "-D" if request.force_branch else "-d", target], allow_failure=True)
            if code:
                if not request.force_branch and "not fully merged" in error:
                    raise HTTPException(409, {"code": "branch_not_fully_merged", "message": error})
                raise HTTPException(409, error or output)
    elif request.action == "switch":
        target = validate_git_switch_target(request.branch)
        await run_delivery_command(
            root, ["git", "check-ref-format", "--branch", target]
        )
        _, local_code, _ = await run_delivery_command(
            root, ["git", "show-ref", "--verify", "--quiet", f"refs/heads/{target}"], allow_failure=True
        )
        switch_cmd = ["git", "switch", "--", target]
        if local_code != 0:
            known_remotes = sorted(
                (r for r in status.get("remotes", []) if isinstance(r, str) and r),
                key=len,
                reverse=True,
            )
            for remote_name in known_remotes:
                prefix = f"{remote_name}/"
                if not target.startswith(prefix):
                    continue
                local_branch = target[len(prefix):]
                if not local_branch:
                    continue
                _, remote_code, _ = await run_delivery_command(
                    root, ["git", "show-ref", "--verify", "--quiet", f"refs/remotes/{target}"], allow_failure=True
                )
                if remote_code == 0:
                    _, tracked_local_code, _ = await run_delivery_command(
                        root, ["git", "show-ref", "--verify", "--quiet", f"refs/heads/{local_branch}"], allow_failure=True
                    )
                    if tracked_local_code == 0:
                        switch_cmd = ["git", "switch", "--", local_branch]
                    else:
                        switch_cmd = ["git", "switch", "--track", "--", target]
                    break
        output, _, _ = await run_delivery_command(root, switch_cmd)
    elif request.action == "commit":
        if request.stage_all:
            if not request.message.strip() and not request.amend:
                raise HTTPException(status_code=422, detail="请填写提交说明。")
            if status.get("conflicts"):
                raise HTTPException(status_code=409, detail="请先解决冲突再暂存并提交。")
            await run_delivery_command(root, ["git", "add", "--all"])
        if request.amend:
            if request.message.strip():
                output, _, _ = await run_delivery_command(
                    root,
                    ["git", "commit", "--amend", "--file=-"],
                    input_data=request.message.encode("utf-8"),
                )
            else:
                output, _, _ = await run_delivery_command(
                    root,
                    ["git", "commit", "--amend", "--no-edit"],
                )
        else:
            if not request.message.strip():
                raise HTTPException(status_code=422, detail="请填写提交说明。")
            output, _, _ = await run_delivery_command(
                root,
                ["git", "commit", "--file=-"],
                input_data=request.message.encode("utf-8"),
            )
    elif request.action == "stash_push":
        msg = request.message.strip()
        output, _, _ = await run_delivery_command(
            root,
            [
                "git",
                "stash",
                "push",
                *(["-u"] if request.include_untracked else []),
                *(["-m", msg] if msg else []),
            ],
        )
    elif request.action == "stash_apply":
        ref = validate_stash_ref(request.stash_ref)
        output, _, _ = await run_delivery_command(root, ["git", "stash", "apply", ref])
    elif request.action == "stash_pop":
        ref = validate_stash_ref(request.stash_ref)
        output, _, _ = await run_delivery_command(root, ["git", "stash", "pop", ref])
    elif request.action == "stash_drop":
        ref = validate_stash_ref(request.stash_ref)
        output, _, _ = await run_delivery_command(root, ["git", "stash", "drop", ref])
    elif request.action == "tag_create":
        tag_name = validate_git_tag_name(request.tag_name)
        await run_delivery_command(root, ["git", "check-ref-format", f"refs/tags/{tag_name}"])
        target_commit = validate_git_commit_ref(request.commit_hash) if request.commit_hash.strip() else ""
        msg = request.message.strip()
        cmd = ["git", "tag", *(["-a", "-m", msg] if msg else []), "--", tag_name]
        if target_commit:
            cmd.append(target_commit)
        output, _, _ = await run_delivery_command(root, cmd)
    elif request.action == "tag_delete":
        tag_name = validate_git_tag_name(request.tag_name)
        output, _, _ = await run_delivery_command(root, ["git", "tag", "-d", tag_name])
    elif request.action == "cherry_pick":
        commit_hash = validate_git_commit_ref(request.commit_hash)
        output, _, _ = await run_delivery_command(root, ["git", "cherry-pick", commit_hash])
    elif request.action in {"cherry_pick_continue", "cherry_pick_abort"}:
        if not status.get("cherry_pick_in_progress"):
            raise HTTPException(status_code=409, detail="当前没有正在进行的 Cherry-pick 操作。")
        flag = "--continue" if request.action == "cherry_pick_continue" else "--abort"
        output, _, _ = await run_delivery_command(
            root, ["git", "-c", "core.editor=true", "cherry-pick", flag]
        )
    elif request.action == "reset":
        commit_hash = validate_git_commit_ref(request.commit_hash)
        mode = "mixed" if request.reset_mode == "mixed" else "soft"
        output, _, _ = await run_delivery_command(root, ["git", "reset", f"--{mode}", commit_hash])
    elif request.action == "rebase_start":
        if status.get("rebase_in_progress"):
            raise HTTPException(status_code=409, detail="当前已有正在进行的变基操作。")
        target = validate_git_rebase_target(request.rebase_onto or request.base)
        output, _, _ = await run_delivery_command(
            root, ["git", "-c", "core.editor=true", "rebase", "--", target]
        )
    elif request.action in {"rebase_continue", "rebase_abort", "rebase_skip"}:
        if not status.get("rebase_in_progress"):
            raise HTTPException(status_code=409, detail="当前没有正在进行的变基操作。")
        flag = {
            "rebase_continue": "--continue",
            "rebase_abort": "--abort",
            "rebase_skip": "--skip",
        }[request.action]
        output, _, _ = await run_delivery_command(
            root, ["git", "-c", "core.editor=true", "rebase", flag]
        )
    elif request.action in {"pull", "sync"}:
        remote, branch = delivery_sync_target(status)
        output, _, _ = await run_delivery_command(root, ["git", "pull", "--no-edit", "--", remote, branch])
        if request.action == "sync":
            current = await git_delivery_status(root, include_github=False)
            if current.get("branch") != request.expected_branch or delivery_sync_target(current) != (remote, branch):
                raise HTTPException(409, "同步期间当前分支或上游已变化，请刷新后再操作。")
            pushed, _, _ = await run_delivery_command(root, ["git", "push", "--", remote, f"HEAD:refs/heads/{branch}"])
            output = "\n".join(value for value in (output, pushed) if value)
    elif request.action == "merge_continue":
        if not status.get("merge_in_progress") or status.get("conflicts"):
            raise HTTPException(409, "当前没有可继续的合并，请先解决冲突。")
        output, _, _ = await run_delivery_command(root, ["git", "-c", "core.editor=true", "merge", "--continue"])
    elif request.action in {"push", "publish"}:
        if not status["branch"] or request.remote not in status["remotes"]:
            raise HTTPException(
                status_code=422, detail="请选择当前仓库的远端，并切换到一个分支。"
            )
        output, _, _ = await run_delivery_command(
            root, ["git", "push", *(["--force-with-lease"] if request.force_with_lease else []),
                   "--set-upstream", "--", request.remote, "HEAD"]
        )
    else:
        repository = await github_repository_context(root)
        if not repository["eligible"]:
            raise HTTPException(status_code=409, detail="当前仓库未关联 GitHub，暂不能创建 PR。")
        command = github_cli_command()
        if command is None:
            raise HTTPException(status_code=503, detail="GitHub 连接组件尚未就绪，请查看连接设置。")
        try:
            connection = await github_connection_status()
        except (GitHubCommandError, OSError, asyncio.TimeoutError) as exc:
            raise HTTPException(status_code=502, detail="暂时无法确认 GitHub 连接，请重试。") from exc
        if not connection["authenticated"]:
            raise HTTPException(status_code=401, detail="GitHub 尚未连接，请先在设置中连接账号。")
        if (
            not request.title.strip()
            or not request.base.strip()
            or not status["branch"]
        ):
            raise HTTPException(
                status_code=422, detail="请填写 PR 标题、目标分支，并切换到一个分支。"
            )
        output, _, _ = await run_delivery_command(
            root,
            [
                command,
                "pr",
                "create",
                *(["--draft"] if request.action == "draft_pr" else []),
                "--head",
                status["branch"],
                "--base",
                request.base,
                "--title",
                request.title,
                "--body-file",
                "-",
            ],
            input_data=request.body.encode("utf-8"),
        )
    return {"message": output, "url": output if request.action in {"draft_pr", "create_pr"} else ""}
