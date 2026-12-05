"""GitHub connection and repository capabilities used by the desktop workbench."""
from __future__ import annotations

import asyncio
import json
import os
import re
import shutil
import subprocess
import anyio
from pathlib import Path
from urllib.parse import urlsplit

from backend.async_cleanup import to_thread_cancel_safe
from backend.diff.git_integration import is_not_git_repository
from backend.runtime_env import sanitized_subprocess_env
from backend.subprocesses import communicate, spawn_exec, terminate_process_tree


class GitHubCommandError(Exception):
    """A GitHub CLI request returned a failure rather than a connection result."""


def github_cli_command() -> str | None:
    configured = os.environ.get("MINICODE_GH_COMMAND", "")
    if configured and Path(configured).is_file():
        return configured
    return shutil.which("gh")


def github_host() -> str:
    return os.environ.get("GH_HOST") or "github.com"


LOGIN_FLOW_TIMEOUT_SECONDS = 300.0
_MAX_LOGIN_LINE_BYTES = 16 * 1024


def github_command_env(*, host: str | None = None, safe_git: bool = False) -> dict[str, str]:
    env = {**sanitized_subprocess_env(), "GH_PROMPT_DISABLED": "1", "NO_COLOR": "1", "CLICOLOR": "0"}
    clean_host = str(host or "").strip()
    if clean_host:
        env["GH_HOST"] = clean_host
    if safe_git:
        # Neutralize untrusted repository hooks, fsmonitor, attributes, and
        # recursive submodules when `gh pr checkout` invokes underlying git.
        null_device = os.devnull
        git_configs = [
            ("safe.bareRepository", "explicit"),
            ("core.hooksPath", null_device),
            ("core.fsmonitor", "false"),
            ("core.attributesFile", null_device),
            ("attr.tree", "HEAD"),
            ("submodule.recurse", "false"),
        ]
        env["GIT_CONFIG_COUNT"] = str(len(git_configs))
        for idx, (cfg_key, cfg_val) in enumerate(git_configs):
            env[f"GIT_CONFIG_KEY_{idx}"] = cfg_key
            env[f"GIT_CONFIG_VALUE_{idx}"] = cfg_val
    return env


async def github_connection_status() -> dict:
    command = github_cli_command()
    host = github_host()
    base = {"available": bool(command), "authenticated": False, "login": None, "host": host}
    if command is None:
        return {**base, "message": "GitHub 连接组件尚未就绪。"}
    process = await spawn_exec(command, "auth", "status", "--hostname", host, "--json", "hosts", "--active",
        env=github_command_env(), stdin=asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
    output, error = await communicate(process, timeout=15)
    if not output.strip():
        if process.returncode:
            raise GitHubCommandError(error.decode("utf-8", errors="replace").strip())
        raise GitHubCommandError("GitHub did not return connection status")
    try:
        payload = json.loads(output)
    except json.JSONDecodeError as exc:
        raise GitHubCommandError("GitHub returned an unreadable connection status") from exc
    if not isinstance(payload, dict) or not isinstance(payload.get("hosts"), dict):
        raise GitHubCommandError("GitHub returned an invalid connection status")
    account = next((entry for entry in payload.get("hosts", {}).get(host, [])
        if entry.get("active") and entry.get("state") == "success"), None)
    if account is None:
        return {**base, "message": "连接 GitHub 后可查看 Pull Request 和检查结果。"}
    return {**base, "authenticated": True, "login": account.get("login"), "message": "GitHub 已连接。"}


def _parse_github_remote(remote: str) -> tuple[str, str, str]:
    """Return ``(host, sanitized_https_url, owner_repo)`` for a GitHub remote, or empty strings."""
    cleaned = remote.strip()
    if not cleaned:
        return "", "", ""
    allowed_hosts = {"github.com", github_host().strip().lower()}
    host = ""
    raw_path = ""
    if "://" in cleaned:
        parsed = urlsplit(cleaned)
        host = (parsed.hostname or "").strip().lower()
        raw_path = parsed.path or ""
    elif ":" in cleaned:
        host_part, raw_path = cleaned.split(":", 1)
        host = host_part.rsplit("@", 1)[-1].strip().lower()
    if host not in allowed_hosts:
        return "", "", ""
    repo = raw_path.strip().lstrip("/").rstrip("/")
    if repo.endswith(".git"):
        repo = repo[:-4]
    parts = [segment for segment in repo.split("/") if segment]
    if len(parts) < 2:
        return host, "", ""
    owner_repo = f"{parts[0]}/{parts[1]}"
    return host, f"https://{host}/{owner_repo}", owner_repo


async def github_repository_context(root: Path) -> dict:
    from backend.services.workspace_api_service import run_ui_git_metadata

    # These fixed, read-only queries belong to the authenticated workbench,
    # not model-issued command execution. They need neither tool secrets nor
    # a code-execution sandbox to discover a local repository.
    async def metadata(*args: str):
        try:
            result = await to_thread_cancel_safe(run_ui_git_metadata, root, *args, timeout=5)
        except subprocess.TimeoutExpired as exc:
            raise GitHubCommandError("读取 Git 仓库信息超时。") from exc
        return result.returncode, result.stdout, result.stderr

    code, _output, error = await metadata("rev-parse", "--is-inside-work-tree")
    if code:
        if is_not_git_repository(code, error):
            return {
                "is_git_repo": False,
                "eligible": False,
                "host": "",
                "branch": "",
                "remote_url": "",
                "repository": "",
            }
        raise GitHubCommandError(error)
    code, remotes, error = await metadata("config", "--get-regexp", r"^remote\..*\.url$")
    if code not in {0, 1}:
        raise GitHubCommandError(error)
    host = ""
    remote_url = ""
    repository = ""
    matched_entries: list[tuple[str, str, str, str]] = []
    for line in remotes.splitlines():
        parts = line.split(None, 1)
        if len(parts) < 2:
            continue
        key, remote = parts[0].strip(), parts[1].strip()
        cand_host, cand_url, cand_repo = _parse_github_remote(remote)
        if cand_host:
            matched_entries.append((key, cand_host, cand_url, cand_repo))
    selected = next((entry for entry in matched_entries if entry[0] == "remote.origin.url"), None)
    if selected is None and matched_entries:
        selected = matched_entries[0]
    if selected is not None:
        _, host, remote_url, repository = selected
    code, branch, error = await metadata("symbolic-ref", "--quiet", "--short", "HEAD")
    if code not in {0, 1}:
        raise GitHubCommandError(error)
    return {
        "is_git_repo": True,
        "eligible": bool(host),
        "host": host,
        "branch": branch.strip() if code == 0 else "",
        "remote_url": remote_url,
        "repository": repository,
    }


async def _iter_bounded_stream_lines(
    stream: asyncio.StreamReader,
    *,
    total_timeout: float = LOGIN_FLOW_TIMEOUT_SECONDS,
    max_line_bytes: int = _MAX_LOGIN_LINE_BYTES,
):
    """Yield decoded lines from a subprocess stream with total timeout and line cap."""
    loop = asyncio.get_running_loop()
    deadline = loop.time() + max(1.0, float(total_timeout))
    buffer = bytearray()
    discarding_long_line = False
    while True:
        remaining = deadline - loop.time()
        if remaining <= 0:
            raise asyncio.TimeoutError("GitHub login timed out waiting for CLI output")
        chunk = await asyncio.wait_for(stream.read(4096), timeout=remaining)
        if not chunk:
            break
        start = 0
        while True:
            nl = chunk.find(b"\n", start)
            if nl == -1:
                tail = chunk[start:]
                if not discarding_long_line:
                    if len(buffer) + len(tail) > max_line_bytes:
                        buffer.extend(tail[: max(0, max_line_bytes - len(buffer))])
                        discarding_long_line = True
                    else:
                        buffer.extend(tail)
                break
            piece = chunk[start:nl]
            if not discarding_long_line:
                if len(buffer) + len(piece) > max_line_bytes:
                    buffer.extend(piece[: max(0, max_line_bytes - len(buffer))])
                else:
                    buffer.extend(piece)
            yield bytes(buffer).decode("utf-8", errors="replace").strip()
            buffer.clear()
            discarding_long_line = False
            start = nl + 1
    if buffer:
        yield bytes(buffer).decode("utf-8", errors="replace").strip()


async def github_login_events(command: str):
    """Own the CLI's browser/device flow for the lifetime of the HTTP stream."""
    host = github_host()
    process = await spawn_exec(command, "auth", "login", "--hostname", host, "--git-protocol", "https", "--web", "--clipboard=false",
        env=github_command_env(host=host), stdin=asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT)
    try:
        yield {"phase": "starting", "message": "正在准备 GitHub 授权…"}
        last_line = ""
        try:
            async for line in _iter_bounded_stream_lines(process.stdout):
                if line:
                    last_line = line
                code = re.search(r"one-time code:\s*([A-Z0-9]{4}-[A-Z0-9]{4})", line)
                if code:
                    yield {"phase": "authorizing", "user_code": code.group(1),
                        "message": "请复制验证码，然后打开 GitHub 授权页面。"}
                link = re.search(r"Open this URL to continue in your web browser:\s*(\S+)", line)
                if link:
                    target = link.group(1)
                    try:
                        parsed = urlsplit(target)
                    except ValueError as exc:
                        raise GitHubCommandError("GitHub returned an invalid authorization URL") from exc
                    if parsed.scheme not in {"http", "https"} or not parsed.hostname or parsed.hostname.casefold() != host.casefold():
                        raise GitHubCommandError("GitHub returned an invalid authorization URL")
                    yield {"phase": "authorizing", "verification_uri": target,
                        "message": "请打开 GitHub 授权页面确认连接。"}
            await asyncio.wait_for(process.wait(), timeout=15.0)
        except asyncio.TimeoutError:
            yield {"phase": "error", "message": "GitHub 授权超时，请重新连接。", "detail": last_line or "login flow timed out"}
            return
        if process.returncode:
            yield {"phase": "error", "message": "GitHub 授权未完成，请重新连接。", "detail": last_line}
            return
        try:
            connection = await github_connection_status()
        except (GitHubCommandError, OSError, asyncio.TimeoutError) as exc:
            yield {"phase": "error", "message": "无法确认 GitHub 连接状态，请刷新连接状态。", "detail": str(exc)}
            return
        if connection["authenticated"]:
            yield {"phase": "connected", "connection": connection}
        else:
            yield {"phase": "error", "message": "尚未确认 GitHub 账号连接，请刷新连接状态。"}
    finally:
        if process.returncode is None:
            with anyio.CancelScope(shield=True):
                await terminate_process_tree(process)


async def list_pull_requests(root: Path, *, state: str = "open", limit: int = 30) -> dict:
    """List GitHub pull requests for a local repository via the configured `gh` CLI."""
    normalized_state = str(state or "open").strip().lower()
    if normalized_state not in {"open", "closed", "merged", "all"}:
        raise ValueError("Pull request state must be one of: open, closed, merged, all")
    bounded_limit = max(1, min(100, int(limit)))

    command = github_cli_command()
    if command is None:
        return {
            "available": False,
            "eligible": False,
            "authenticated": False,
            "items": [],
            "message": "GitHub CLI (gh) 尚未安装或未配置。",
        }

    ctx = await github_repository_context(root)
    if not ctx.get("is_git_repo") or not ctx.get("eligible"):
        return {
            "available": True,
            "eligible": False,
            "authenticated": False,
            "items": [],
            "message": "当前工作区未关联 GitHub 远程仓库。",
        }

    fields = (
        "number,title,state,isDraft,url,headRefName,baseRefName,"
        "author,updatedAt,additions,deletions,changedFiles,reviewDecision,mergeable"
    )
    repo_host = str(ctx.get("host") or "") or None
    process = await spawn_exec(
        command,
        "pr",
        "list",
        "--state",
        normalized_state,
        "--limit",
        str(bounded_limit),
        "--json",
        fields,
        cwd=str(root),
        env=github_command_env(host=repo_host),
        stdin=asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    output, error = await communicate(process, timeout=20)
    if process.returncode:
        detail = error.decode("utf-8", errors="replace").strip() or "读取 Pull Request 列表失败。"
        lowered = detail.lower()
        authenticated = not any(tok in lowered for tok in ("auth", "login", "token", "not logged"))
        return {
            "available": True,
            "eligible": True,
            "authenticated": authenticated,
            "items": [],
            "message": detail,
        }
    try:
        items = json.loads(output or b"[]")
    except json.JSONDecodeError as exc:
        raise GitHubCommandError("GitHub returned unreadable pull request list") from exc
    if not isinstance(items, list):
        raise GitHubCommandError("GitHub returned an invalid pull request list")
    return {
        "available": True,
        "eligible": True,
        "authenticated": True,
        "items": items,
        "message": "",
    }


_SHA_RE = re.compile(r"^[0-9a-fA-F]{7,64}$")
_THREAD_ID_RE = re.compile(r"^[A-Za-z0-9_=-]{1,128}$")
_NUMERIC_ID_RE = re.compile(r"^[0-9]{1,20}$")
_REVIEWER_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_./-]{0,99}$")
_PR_URL_NUMBER_RE = re.compile(r"/pull/([0-9]+)(?:/|$)")


def _validate_pr_number(number: int) -> int:
    if isinstance(number, bool) or not isinstance(number, int) or number < 1:
        raise ValueError("Pull request number must be a positive integer")
    return number


def _validate_clean_text(value: str, *, field_name: str, required: bool = False, max_length: int = 200_000) -> str:
    text = str(value if value is not None else "")
    if "\x00" in text:
        raise ValueError(f"{field_name} cannot contain NUL bytes")
    if len(text) > max_length:
        raise ValueError(f"{field_name} exceeds maximum length ({max_length})")
    if required and not text.strip():
        raise ValueError(f"{field_name} cannot be empty")
    return text


def _validate_branch_ref(value: str, *, field_name: str) -> str:
    cleaned = _validate_clean_text(value, field_name=field_name, required=True, max_length=256).strip()
    if cleaned.startswith("-") or any(ch.isspace() for ch in cleaned) or ".." in cleaned:
        raise ValueError(f"Invalid Git ref for {field_name}: {cleaned!r}")
    return cleaned


def _validate_head_sha(head_sha: str | None) -> str | None:
    if head_sha is None:
        return None
    cleaned = str(head_sha).strip()
    if not cleaned:
        return None
    if not _SHA_RE.match(cleaned):
        raise ValueError(f"Invalid commit SHA: {cleaned!r}")
    return cleaned


def _require_github_cli() -> str:
    command = github_cli_command()
    if command is None:
        raise GitHubCommandError("GitHub CLI (gh) 尚未安装或未配置。")
    return command


async def _run_gh(
    root: Path,
    *args: str,
    timeout: float = 25,
    stdin_bytes: bytes | None = None,
    host: str | None = None,
    safe_git: bool = False,
) -> tuple[int, str, str]:
    command = _require_github_cli()
    process = await spawn_exec(
        command,
        *args,
        cwd=str(root),
        env=github_command_env(host=host, safe_git=safe_git),
        stdin=asyncio.subprocess.PIPE if stdin_bytes is not None else asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    output, error = await communicate(process, input_data=stdin_bytes, timeout=timeout)
    return (
        int(process.returncode or 0),
        output.decode("utf-8", errors="replace").strip(),
        error.decode("utf-8", errors="replace").strip(),
    )


def _normalize_pr_author(raw: object) -> str:
    if isinstance(raw, dict):
        return str(raw.get("login") or raw.get("name") or raw.get("username") or "unknown")
    if isinstance(raw, str) and raw.strip():
        return raw.strip()
    return "unknown"


def _normalize_pull_request_detail(payload: dict) -> dict:
    normalized = dict(payload)

    raw_auto = normalized.get("autoMergeRequest")
    if isinstance(raw_auto, dict):
        raw_method = str(raw_auto.get("mergeMethod") or "").strip().lower()
        method = raw_method if raw_method in {"merge", "squash", "rebase"} else "merge"
        normalized["autoMergeRequest"] = {
            **raw_auto,
            "enabled": bool(raw_auto.get("enabled", True)),
            "mergeMethod": method,
        }
    else:
        normalized["autoMergeRequest"] = None

    raw_requests = normalized.get("reviewRequests")
    if isinstance(raw_requests, list):
        clean_requests: list[dict] = []
        for entry in raw_requests:
            if not isinstance(entry, dict):
                continue
            login = str(entry.get("login") or entry.get("slug") or "").strip()
            name = str(entry.get("name") or login).strip()
            if login or name:
                clean_requests.append({"login": login, "name": name})
        normalized["reviewRequests"] = clean_requests

    raw_reviews = normalized.get("reviews")
    if isinstance(raw_reviews, list):
        clean_reviews: list[dict] = []
        for entry in raw_reviews:
            if not isinstance(entry, dict):
                continue
            commit_oid = entry.get("commitOid")
            if not commit_oid and isinstance(entry.get("commit"), dict):
                commit_oid = entry["commit"].get("oid")
            review_item = {
                "id": str(entry.get("id") or ""),
                "author": entry.get("author"),
                "state": str(entry.get("state") or "COMMENTED"),
                "submittedAt": str(entry.get("submittedAt") or ""),
                "body": str(entry.get("body") or ""),
            }
            if commit_oid:
                review_item["commitOid"] = str(commit_oid)
            clean_reviews.append(review_item)
        normalized["reviews"] = clean_reviews

    raw_comments = normalized.get("comments")
    if isinstance(raw_comments, list):
        clean_comments: list[dict] = []
        for idx, entry in enumerate(raw_comments):
            if not isinstance(entry, dict):
                continue
            comment_item: dict = {
                "id": str(entry.get("id") or f"gh-comment-{idx}"),
                "author": _normalize_pr_author(entry.get("author")),
                "body": str(entry.get("body") or ""),
                "createdAt": str(entry.get("createdAt") or ""),
                "source": "github",
            }
            if entry.get("updatedAt"):
                comment_item["updatedAt"] = str(entry["updatedAt"])
            if entry.get("path"):
                comment_item["path"] = str(entry["path"])
            if isinstance(entry.get("line"), int):
                comment_item["line"] = entry["line"]
            if "resolved" in entry:
                comment_item["resolved"] = bool(entry["resolved"])
            clean_comments.append(comment_item)
        normalized["comments"] = clean_comments

    return normalized


async def get_pull_request_detail(root: Path, number: int) -> dict:
    """Fetch full Pull Request details including body, metadata, reviews, comments, files, and check rollup."""
    _validate_pr_number(number)
    command = _require_github_cli()
    ctx = await github_repository_context(root)
    if not ctx.get("is_git_repo") or not ctx.get("eligible"):
        raise GitHubCommandError("当前工作区未关联 GitHub 远程仓库。")
    repo_host = str(ctx.get("host") or "") or None

    fields = (
        "number,title,body,state,isDraft,url,headRefName,baseRefName,headRefOid,"
        "author,createdAt,updatedAt,additions,deletions,changedFiles,"
        "reviewDecision,mergeable,mergeStateStatus,autoMergeRequest,"
        "labels,reviewRequests,reviews,comments,statusCheckRollup,files"
    )
    process = await spawn_exec(
        command,
        "pr",
        "view",
        str(number),
        "--json",
        fields,
        cwd=str(root),
        env=github_command_env(host=repo_host),
        stdin=asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    output, error = await communicate(process, timeout=20)
    if process.returncode:
        detail = error.decode("utf-8", errors="replace").strip() or f"读取 PR #{number} 详情失败。"
        raise GitHubCommandError(detail)
    try:
        payload = json.loads(output or b"{}")
    except json.JSONDecodeError as exc:
        raise GitHubCommandError("GitHub returned unreadable pull request detail") from exc
    if not isinstance(payload, dict):
        raise GitHubCommandError("GitHub returned an invalid pull request detail")

    detail = _normalize_pull_request_detail(payload)

    if not all(k in detail for k in ("allowMergeCommit", "allowSquashMerge", "allowRebaseMerge")):
        try:
            rc, repo_out, _repo_err = await _run_gh(
                root,
                "repo",
                "view",
                "--json",
                "mergeCommitAllowed,squashMergeAllowed,rebaseMergeAllowed",
                timeout=10,
                host=repo_host,
            )
            if rc == 0 and repo_out:
                repo_caps = json.loads(repo_out)
                if isinstance(repo_caps, dict):
                    if "mergeCommitAllowed" in repo_caps and "allowMergeCommit" not in detail:
                        detail["allowMergeCommit"] = bool(repo_caps["mergeCommitAllowed"])
                    if "squashMergeAllowed" in repo_caps and "allowSquashMerge" not in detail:
                        detail["allowSquashMerge"] = bool(repo_caps["squashMergeAllowed"])
                    if "rebaseMergeAllowed" in repo_caps and "allowRebaseMerge" not in detail:
                        detail["allowRebaseMerge"] = bool(repo_caps["rebaseMergeAllowed"])
        except Exception:
            pass
    return detail


async def checkout_pull_request(root: Path, number: int, *, allow_dirty: bool = False) -> dict:
    """Check out a GitHub pull request locally via `gh pr checkout`."""
    from backend.services.workspace_api_service import run_ui_git_metadata

    _validate_pr_number(number)
    ctx = await github_repository_context(root)
    if not ctx.get("is_git_repo") or not ctx.get("eligible"):
        raise GitHubCommandError("当前工作区未关联 GitHub 远程仓库。")
    if not allow_dirty:
        try:
            status_proc = await to_thread_cancel_safe(
                run_ui_git_metadata,
                root,
                "status",
                "--porcelain=v1",
                "--untracked-files=no",
                timeout=5,
            )
        except subprocess.TimeoutExpired as exc:
            raise GitHubCommandError("检查工作区状态超时，已取消检出 Pull Request。") from exc
        if status_proc.returncode == 0 and (status_proc.stdout or "").strip():
            raise GitHubCommandError(
                "Working tree has uncommitted local changes; commit or stash them before checking out a pull request."
            )
    repo_host = str(ctx.get("host") or "") or None
    rc, out_text, err_text = await _run_gh(
        root,
        "pr",
        "checkout",
        str(number),
        timeout=30,
        host=repo_host,
        safe_git=True,
    )
    if rc:
        raise GitHubCommandError(err_text or out_text or f"检出 PR #{number} 失败。")
    return {"ok": True, "number": number, "output": out_text or err_text}


async def create_pull_request(
    root: Path,
    *,
    title: str,
    body: str = "",
    base: str | None = None,
    head: str | None = None,
    draft: bool = False,
    reviewers: list[str] | None = None,
    labels: list[str] | None = None,
) -> dict:
    """Create a GitHub pull request via `gh pr create`."""
    clean_title = _validate_clean_text(title, field_name="title", required=True, max_length=512).strip()
    clean_body = _validate_clean_text(body, field_name="body")
    args = ["pr", "create", f"--title={clean_title}", f"--body={clean_body}"]
    if base:
        args.append(f"--base={_validate_branch_ref(base, field_name='base')}")
    if head:
        args.append(f"--head={_validate_branch_ref(head, field_name='head')}")
    if draft:
        args.append("--draft")
    for reviewer in reviewers or []:
        handle = _validate_clean_text(reviewer, field_name="reviewer", required=True, max_length=100).strip().lstrip("@")
        if not _REVIEWER_RE.match(handle):
            raise ValueError(f"Invalid reviewer handle: {reviewer!r}")
        args.append(f"--reviewer={handle}")
    for label in labels or []:
        clean_label = _validate_clean_text(label, field_name="label", required=True, max_length=100).strip()
        if "\n" in clean_label or "\r" in clean_label:
            raise ValueError(f"Invalid label: {label!r}")
        args.append(f"--label={clean_label}")
    rc, out_text, err_text = await _run_gh(root, *args, timeout=30)
    if rc:
        raise GitHubCommandError(err_text or out_text or "创建 Pull Request 失败。")
    url = next((line.strip() for line in reversed(out_text.splitlines()) if line.strip().startswith("http")), "")
    match = _PR_URL_NUMBER_RE.search(url)
    pr_number = int(match.group(1)) if match else None
    return {"ok": True, "url": url, "number": pr_number, "output": out_text or err_text}


async def merge_pull_request(
    root: Path,
    number: int,
    *,
    method: str = "merge",
    head_sha: str | None = None,
    commit_title: str | None = None,
) -> dict:
    """Merge a GitHub pull request via `gh pr merge`."""
    _validate_pr_number(number)
    normalized_method = str(method or "merge").strip().lower()
    if normalized_method not in {"merge", "squash", "rebase"}:
        raise ValueError("Merge method must be one of: merge, squash, rebase")
    clean_sha = _validate_head_sha(head_sha)
    args = ["pr", "merge", str(number), f"--{normalized_method}"]
    if clean_sha:
        args.append(f"--match-head-commit={clean_sha}")
    if commit_title is not None and str(commit_title).strip():
        clean_subject = _validate_clean_text(commit_title, field_name="commit_title", required=True, max_length=512).strip()
        args.append(f"--subject={clean_subject}")
    rc, out_text, err_text = await _run_gh(root, *args, timeout=30)
    if rc:
        raise GitHubCommandError(err_text or out_text or f"合并 PR #{number} 失败。")
    return {"ok": True, "number": number, "method": normalized_method, "output": out_text or err_text}


async def set_pull_request_auto_merge(
    root: Path,
    number: int,
    *,
    enabled: bool,
    method: str = "merge",
) -> dict:
    """Enable or disable GitHub auto-merge for a pull request."""
    _validate_pr_number(number)
    normalized_method = str(method or "merge").strip().lower()
    if normalized_method not in {"merge", "squash", "rebase"}:
        raise ValueError("Merge method must be one of: merge, squash, rebase")
    if enabled:
        args = ["pr", "merge", str(number), "--auto", f"--{normalized_method}"]
    else:
        args = ["pr", "merge", str(number), "--disable-auto"]
    rc, out_text, err_text = await _run_gh(root, *args, timeout=25)
    if rc:
        raise GitHubCommandError(err_text or out_text or f"更新 PR #{number} 自动合并失败。")
    return {"ok": True, "number": number, "enabled": bool(enabled), "method": normalized_method, "output": out_text or err_text}


async def submit_pull_request_review(
    root: Path,
    number: int,
    *,
    event: str,
    body: str = "",
    head_sha: str | None = None,
    comments: list[dict] | None = None,
) -> dict:
    """Submit a GitHub pull request review, including optional batch inline comments."""
    _validate_pr_number(number)
    normalized_event = str(event or "").strip().upper()
    if normalized_event not in {"APPROVE", "REQUEST_CHANGES", "COMMENT"}:
        raise ValueError("Review event must be one of: APPROVE, REQUEST_CHANGES, COMMENT")
    clean_body = _validate_clean_text(body, field_name="body")
    clean_sha = _validate_head_sha(head_sha)
    inline_comments: list[dict] = []
    for item in comments or []:
        if not isinstance(item, dict):
            raise ValueError("Review comments must be objects")
        c_body = _validate_clean_text(str(item.get("body") or ""), field_name="comment.body", required=True)
        c_path = str(item.get("path") or "").strip()
        c_line = item.get("line")
        if c_path and isinstance(c_line, int) and not isinstance(c_line, bool) and c_line >= 1:
            inline_comments.append({"path": c_path, "line": c_line, "side": "RIGHT", "body": c_body})
        elif c_body.strip():
            clean_body = f"{clean_body}\n\n{c_body}".strip() if clean_body.strip() else c_body

    if normalized_event in {"REQUEST_CHANGES", "COMMENT"} and not clean_body.strip() and not inline_comments:
        raise ValueError(f"Review body or inline comments are required for {normalized_event}")

    if inline_comments:
        ctx = await github_repository_context(root)
        repo = str(ctx.get("repository") or "").strip()
        if not repo:
            raise GitHubCommandError("当前工作区未关联 GitHub 远程仓库。")
        payload: dict = {"event": normalized_event, "body": clean_body, "comments": inline_comments}
        if clean_sha:
            payload["commit_id"] = clean_sha
        rc, out_text, err_text = await _run_gh(
            root,
            "api",
            f"repos/{repo}/pulls/{number}/reviews",
            "--method",
            "POST",
            "--input",
            "-",
            stdin_bytes=json.dumps(payload).encode("utf-8"),
            timeout=30,
        )
        if rc:
            raise GitHubCommandError(err_text or out_text or f"提交 PR #{number} 审查失败。")
        return {"ok": True, "number": number, "event": normalized_event, "output": out_text or err_text}

    flag = {
        "APPROVE": "--approve",
        "REQUEST_CHANGES": "--request-changes",
        "COMMENT": "--comment",
    }[normalized_event]
    args = ["pr", "review", str(number), flag]
    if clean_body.strip():
        args.append(f"--body={clean_body}")
    rc, out_text, err_text = await _run_gh(root, *args, timeout=25)
    if rc:
        raise GitHubCommandError(err_text or out_text or f"提交 PR #{number} 审查失败。")
    return {"ok": True, "number": number, "event": normalized_event, "output": out_text or err_text}


async def update_pull_request_state(root: Path, number: int, *, action: str) -> dict:
    """Transition a GitHub pull request between draft/ready/closed/open states."""
    _validate_pr_number(number)
    normalized = str(action or "").strip().lower()
    command_map = {
        "ready": ["pr", "ready", str(number)],
        "draft": ["pr", "ready", str(number), "--undo"],
        "close": ["pr", "close", str(number)],
        "reopen": ["pr", "reopen", str(number)],
    }
    args = command_map.get(normalized)
    if args is None:
        raise ValueError("Action must be one of: ready, draft, close, reopen")
    rc, out_text, err_text = await _run_gh(root, *args, timeout=25)
    if rc:
        raise GitHubCommandError(err_text or out_text or f"更新 PR #{number} 状态失败。")
    return {"ok": True, "number": number, "action": normalized, "output": out_text or err_text}


async def update_pull_request_description(
    root: Path,
    number: int,
    *,
    body: str,
    title: str | None = None,
) -> dict:
    """Update a GitHub pull request's body (and optionally title)."""
    _validate_pr_number(number)
    clean_body = _validate_clean_text(body, field_name="body")
    args = ["pr", "edit", str(number), f"--body={clean_body}"]
    if title is not None and str(title).strip():
        clean_title = _validate_clean_text(title, field_name="title", required=True, max_length=512).strip()
        args.append(f"--title={clean_title}")
    rc, out_text, err_text = await _run_gh(root, *args, timeout=25)
    if rc:
        raise GitHubCommandError(err_text or out_text or f"更新 PR #{number} 描述失败。")
    return {"ok": True, "number": number, "output": out_text or err_text}


async def update_pull_request_labels(
    root: Path,
    number: int,
    *,
    add: list[str] | None = None,
    remove: list[str] | None = None,
) -> dict:
    """Add or remove labels on a GitHub pull request."""
    _validate_pr_number(number)
    clean_add: list[str] = []
    clean_remove: list[str] = []
    for item in add or []:
        label = _validate_clean_text(item, field_name="label", required=True, max_length=100).strip()
        if "\n" in label or "\r" in label:
            raise ValueError(f"Invalid label: {item!r}")
        clean_add.append(label)
    for item in remove or []:
        label = _validate_clean_text(item, field_name="label", required=True, max_length=100).strip()
        if "\n" in label or "\r" in label:
            raise ValueError(f"Invalid label: {item!r}")
        clean_remove.append(label)
    if not clean_add and not clean_remove:
        raise ValueError("At least one label to add or remove is required")
    args = ["pr", "edit", str(number)]
    for label in clean_add:
        args.append(f"--add-label={label}")
    for label in clean_remove:
        args.append(f"--remove-label={label}")
    rc, out_text, err_text = await _run_gh(root, *args, timeout=25)
    if rc:
        raise GitHubCommandError(err_text or out_text or f"更新 PR #{number} 标签失败。")
    return {"ok": True, "number": number, "added": clean_add, "removed": clean_remove, "output": out_text or err_text}


async def update_pull_request_reviewers(
    root: Path,
    number: int,
    *,
    add: list[str] | None = None,
    remove: list[str] | None = None,
) -> dict:
    """Add or remove requested reviewers on a GitHub pull request."""
    _validate_pr_number(number)
    clean_add: list[str] = []
    clean_remove: list[str] = []
    for item in add or []:
        handle = _validate_clean_text(item, field_name="reviewer", required=True, max_length=100).strip().lstrip("@")
        if not _REVIEWER_RE.match(handle):
            raise ValueError(f"Invalid reviewer handle: {item!r}")
        clean_add.append(handle)
    for item in remove or []:
        handle = _validate_clean_text(item, field_name="reviewer", required=True, max_length=100).strip().lstrip("@")
        if not _REVIEWER_RE.match(handle):
            raise ValueError(f"Invalid reviewer handle: {item!r}")
        clean_remove.append(handle)
    if not clean_add and not clean_remove:
        raise ValueError("At least one reviewer to add or remove is required")
    args = ["pr", "edit", str(number)]
    for handle in clean_add:
        args.append(f"--add-reviewer={handle}")
    for handle in clean_remove:
        args.append(f"--remove-reviewer={handle}")
    rc, out_text, err_text = await _run_gh(root, *args, timeout=25)
    if rc:
        raise GitHubCommandError(err_text or out_text or f"更新 PR #{number} 审阅人失败。")
    return {"ok": True, "number": number, "added": clean_add, "removed": clean_remove, "output": out_text or err_text}


async def post_pull_request_comment(
    root: Path,
    number: int,
    *,
    body: str,
    path: str | None = None,
    line: int | None = None,
    in_reply_to: str | None = None,
) -> dict:
    """Post a conversation comment, inline diff comment, or reply on a GitHub pull request."""
    _validate_pr_number(number)
    clean_body = _validate_clean_text(body, field_name="body", required=True)
    clean_reply = str(in_reply_to or "").strip()
    clean_path = str(path or "").strip()

    if clean_reply:
        if not _NUMERIC_ID_RE.match(clean_reply):
            raise ValueError(f"Invalid reply comment id: {clean_reply!r}")
        ctx = await github_repository_context(root)
        repo = str(ctx.get("repository") or "").strip()
        if not repo:
            raise GitHubCommandError("当前工作区未关联 GitHub 远程仓库。")
        rc, out_text, err_text = await _run_gh(
            root,
            "api",
            f"repos/{repo}/pulls/{number}/comments/{clean_reply}/replies",
            "--method",
            "POST",
            "--input",
            "-",
            stdin_bytes=json.dumps({"body": clean_body}).encode("utf-8"),
            timeout=25,
        )
        if rc:
            raise GitHubCommandError(err_text or out_text or f"回复 PR #{number} 评论失败。")
        return {"ok": True, "number": number, "inReplyTo": clean_reply, "output": out_text or err_text}

    if clean_path and line is not None:
        if isinstance(line, bool) or not isinstance(line, int) or line < 1:
            raise ValueError("Inline comment line must be a positive integer")
        ctx = await github_repository_context(root)
        repo = str(ctx.get("repository") or "").strip()
        if not repo:
            raise GitHubCommandError("当前工作区未关联 GitHub 远程仓库。")
        rc_head, head_out, head_err = await _run_gh(root, "pr", "view", str(number), "--json", "headRefOid", timeout=15)
        if rc_head:
            raise GitHubCommandError(head_err or f"读取 PR #{number} Head SHA 失败。")
        try:
            head_oid = str(json.loads(head_out or "{}").get("headRefOid") or "").strip()
        except json.JSONDecodeError as exc:
            raise GitHubCommandError("GitHub returned unreadable headRefOid") from exc
        if not head_oid:
            raise GitHubCommandError(f"PR #{number} 缺少 headRefOid，无法发表行内评论。")
        payload = {"body": clean_body, "commit_id": head_oid, "path": clean_path, "line": line, "side": "RIGHT"}
        rc, out_text, err_text = await _run_gh(
            root,
            "api",
            f"repos/{repo}/pulls/{number}/comments",
            "--method",
            "POST",
            "--input",
            "-",
            stdin_bytes=json.dumps(payload).encode("utf-8"),
            timeout=25,
        )
        if rc:
            raise GitHubCommandError(err_text or out_text or f"发表 PR #{number} 行内评论失败。")
        return {"ok": True, "number": number, "path": clean_path, "line": line, "output": out_text or err_text}

    rc, out_text, err_text = await _run_gh(root, "pr", "comment", str(number), f"--body={clean_body}", timeout=25)
    if rc:
        raise GitHubCommandError(err_text or out_text or f"发表 PR #{number} 评论失败。")
    return {"ok": True, "number": number, "output": out_text or err_text}


async def resolve_pull_request_thread(
    root: Path,
    number: int,
    comment_id: str,
    *,
    resolved: bool = True,
) -> dict:
    """Resolve or unresolve a GitHub pull request review thread via GraphQL."""
    _validate_pr_number(number)
    clean_id = str(comment_id or "").strip()
    if not _THREAD_ID_RE.match(clean_id):
        raise ValueError(f"Invalid review thread id: {comment_id!r}")
    mutation = (
        "mutation($threadId:ID!){resolveReviewThread(input:{threadId:$threadId}){thread{id isResolved}}}"
        if resolved
        else "mutation($threadId:ID!){unresolveReviewThread(input:{threadId:$threadId}){thread{id isResolved}}}"
    )
    rc, out_text, err_text = await _run_gh(
        root,
        "api",
        "graphql",
        "-f",
        f"threadId={clean_id}",
        "-f",
        f"query={mutation}",
        timeout=25,
    )
    if rc:
        raise GitHubCommandError(err_text or out_text or f"更新 PR #{number} 讨论状态失败。")
    actual_resolved = bool(resolved)
    if out_text:
        try:
            parsed = json.loads(out_text)
        except json.JSONDecodeError as exc:
            raise GitHubCommandError("GitHub GraphQL returned unreadable response") from exc
        if isinstance(parsed, dict) and parsed.get("errors"):
            first = parsed["errors"][0]
            msg = first.get("message") if isinstance(first, dict) else str(first)
            raise GitHubCommandError(msg or "GitHub GraphQL resolve thread failed")
        data = parsed.get("data") if isinstance(parsed, dict) else None
        key = "resolveReviewThread" if resolved else "unresolveReviewThread"
        thread = (data.get(key) or {}).get("thread") if isinstance(data, dict) else None
        if isinstance(thread, dict) and "isResolved" in thread:
            actual_resolved = bool(thread["isResolved"])
    return {"ok": True, "number": number, "comment_id": clean_id, "resolved": actual_resolved}


# ---------------------------------------------------------------------------
# GitLab Merge Request (`glab`) compatibility layer
# ---------------------------------------------------------------------------


def gitlab_cli_command() -> str | None:
    configured = os.environ.get("MINICODE_GLAB_COMMAND", "")
    if configured and Path(configured).is_file():
        return configured
    return shutil.which("glab")


def gitlab_host() -> str:
    return (os.environ.get("GITLAB_HOST") or "gitlab.com").strip().lower()


def gitlab_command_env() -> dict[str, str]:
    return {
        **sanitized_subprocess_env(),
        "GLAB_NO_PROMPT": "1",
        "NO_COLOR": "1",
        "CLICOLOR": "0",
    }


def _parse_gitlab_remote(remote: str) -> tuple[str, str, str]:
    """Return ``(host, sanitized_https_url, namespace_repo)`` for a GitLab remote, or empty strings."""
    cleaned = remote.strip()
    if not cleaned:
        return "", "", ""
    configured_host = gitlab_host()
    host = ""
    raw_path = ""
    if "://" in cleaned:
        parsed = urlsplit(cleaned)
        host = (parsed.hostname or "").strip().lower()
        raw_path = parsed.path or ""
    elif ":" in cleaned:
        host_part, raw_path = cleaned.split(":", 1)
        host = host_part.rsplit("@", 1)[-1].strip().lower()
    if not host or (host not in {"gitlab.com", configured_host} and "gitlab" not in host):
        return "", "", ""
    repo = raw_path.strip().lstrip("/").rstrip("/")
    if repo.endswith(".git"):
        repo = repo[:-4]
    parts = [segment for segment in repo.split("/") if segment]
    if len(parts) < 2:
        return host, "", ""
    namespace_repo = "/".join(parts)
    return host, f"https://{host}/{namespace_repo}", namespace_repo


async def gitlab_repository_context(root: Path) -> dict:
    from backend.services.workspace_api_service import run_ui_git_metadata

    async def metadata(*args: str):
        try:
            result = await to_thread_cancel_safe(run_ui_git_metadata, root, *args, timeout=5)
        except subprocess.TimeoutExpired as exc:
            raise GitHubCommandError("读取 Git 仓库信息超时。") from exc
        return result.returncode, result.stdout, result.stderr

    code, _output, error = await metadata("rev-parse", "--is-inside-work-tree")
    if code:
        if is_not_git_repository(code, error):
            return {
                "is_git_repo": False,
                "eligible": False,
                "provider": "gitlab",
                "host": "",
                "branch": "",
                "remote_url": "",
                "repository": "",
            }
        raise GitHubCommandError(error)
    code, remotes, error = await metadata("config", "--get-regexp", r"^remote\..*\.url$")
    if code not in {0, 1}:
        raise GitHubCommandError(error)
    host = ""
    remote_url = ""
    repository = ""
    matched_entries: list[tuple[str, str, str, str]] = []
    for line in remotes.splitlines():
        parts = line.split(None, 1)
        if len(parts) < 2:
            continue
        key, remote = parts[0].strip(), parts[1].strip()
        cand_host, cand_url, cand_repo = _parse_gitlab_remote(remote)
        if cand_host:
            matched_entries.append((key, cand_host, cand_url, cand_repo))
    selected = next((entry for entry in matched_entries if entry[0] == "remote.origin.url"), None)
    if selected is None and matched_entries:
        selected = matched_entries[0]
    if selected is not None:
        _, host, remote_url, repository = selected
    code, branch, error = await metadata("symbolic-ref", "--quiet", "--short", "HEAD")
    if code not in {0, 1}:
        raise GitHubCommandError(error)
    return {
        "is_git_repo": True,
        "eligible": bool(host),
        "provider": "gitlab",
        "host": host,
        "branch": branch.strip() if code == 0 else "",
        "remote_url": remote_url,
        "repository": repository,
    }


async def _run_glab(root: Path, *args: str, timeout: float = 25) -> tuple[int, str, str]:
    command = gitlab_cli_command()
    if command is None:
        raise GitHubCommandError("GitLab CLI (glab) 尚未安装或未配置。")
    process = await spawn_exec(
        command,
        *args,
        cwd=str(root),
        env=gitlab_command_env(),
        stdin=asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    output, error = await communicate(process, timeout=timeout)
    return (
        int(process.returncode or 0),
        output.decode("utf-8", errors="replace").strip(),
        error.decode("utf-8", errors="replace").strip(),
    )


def _normalize_gitlab_mr(raw: dict, *, include_detail: bool = False) -> dict:
    raw_state = str(raw.get("state") or "opened").strip().lower()
    mapped_state = {"opened": "OPEN", "closed": "CLOSED", "merged": "MERGED"}.get(raw_state, raw_state.upper())
    author = raw.get("author") if isinstance(raw.get("author"), dict) else {}
    author_obj = {
        "login": str(author.get("username") or author.get("login") or ""),
        "name": str(author.get("name") or author.get("username") or ""),
    }
    diff_refs = raw.get("diff_refs") if isinstance(raw.get("diff_refs"), dict) else {}
    head_sha = str(raw.get("sha") or diff_refs.get("head_sha") or "")
    merge_status = str(raw.get("detailed_merge_status") or raw.get("merge_status") or "").upper()
    mergeable = "CONFLICTING" if "CONFLICT" in merge_status or raw.get("has_conflicts") else (
        "MERGEABLE" if merge_status in {"MERGEABLE", "CAN_BE_MERGED"} else "UNKNOWN"
    )
    changes_count = raw.get("changes_count")
    try:
        changed_files = int(str(changes_count).rstrip("+")) if changes_count is not None else 0
    except ValueError:
        changed_files = 0
    item: dict = {
        "provider": "gitlab",
        "number": int(raw.get("iid") or raw.get("number") or 0),
        "title": str(raw.get("title") or ""),
        "state": mapped_state,
        "isDraft": bool(raw.get("draft") or raw.get("work_in_progress")),
        "url": str(raw.get("web_url") or raw.get("url") or ""),
        "headRefName": str(raw.get("source_branch") or ""),
        "baseRefName": str(raw.get("target_branch") or ""),
        "author": author_obj,
        "updatedAt": str(raw.get("updated_at") or ""),
        "changedFiles": changed_files,
        "mergeable": mergeable,
    }
    if not include_detail:
        return item

    raw_labels = raw.get("labels") if isinstance(raw.get("labels"), list) else []
    labels = [
        {"name": str(lb.get("name") if isinstance(lb, dict) else lb)}
        for lb in raw_labels
        if (isinstance(lb, dict) and lb.get("name")) or (isinstance(lb, str) and lb.strip())
    ]
    raw_reviewers = raw.get("reviewers") if isinstance(raw.get("reviewers"), list) else []
    review_requests = [
        {
            "login": str(rv.get("username") or rv.get("login") or ""),
            "name": str(rv.get("name") or rv.get("username") or ""),
        }
        for rv in raw_reviewers
        if isinstance(rv, dict)
    ]
    raw_notes = raw.get("notes") or raw.get("comments") or []
    comments: list[dict] = []
    if isinstance(raw_notes, list):
        for idx, note in enumerate(raw_notes):
            if not isinstance(note, dict) or note.get("system"):
                continue
            comment_entry: dict = {
                "id": str(note.get("id") or f"gl-note-{idx}"),
                "author": _normalize_pr_author(note.get("author")),
                "body": str(note.get("body") or ""),
                "createdAt": str(note.get("created_at") or note.get("createdAt") or ""),
                "source": "gitlab",
            }
            if note.get("updated_at"):
                comment_entry["updatedAt"] = str(note["updated_at"])
            if "resolved" in note:
                comment_entry["resolved"] = bool(note["resolved"])
            comments.append(comment_entry)
    auto_merge = (
        {"enabled": True, "mergeMethod": "squash" if raw.get("squash") else "merge"}
        if raw.get("merge_when_pipeline_succeeds")
        else None
    )
    item.update({
        "body": str(raw.get("description") or ""),
        "createdAt": str(raw.get("created_at") or ""),
        "headRefOid": head_sha,
        "mergeStateStatus": merge_status or "UNKNOWN",
        "autoMergeRequest": auto_merge,
        "labels": labels,
        "reviewRequests": review_requests,
        "reviews": [],
        "comments": comments,
        "files": [],
        "statusCheckRollup": [],
        "allowMergeCommit": True,
        "allowSquashMerge": True,
        "allowRebaseMerge": True,
    })
    return item


async def list_gitlab_merge_requests(root: Path, *, state: str = "open", limit: int = 30) -> dict:
    """List GitLab merge requests via `glab mr list -F json`."""
    normalized_state = str(state or "open").strip().lower()
    if normalized_state not in {"open", "closed", "merged", "all"}:
        raise ValueError("Merge request state must be one of: open, closed, merged, all")
    bounded_limit = max(1, min(100, int(limit)))

    if gitlab_cli_command() is None:
        return {
            "available": False,
            "eligible": False,
            "authenticated": False,
            "provider": "gitlab",
            "items": [],
            "message": "GitLab CLI (glab) 尚未安装或未配置。",
        }

    ctx = await gitlab_repository_context(root)
    if not ctx.get("is_git_repo") or not ctx.get("eligible"):
        return {
            "available": True,
            "eligible": False,
            "authenticated": False,
            "provider": "gitlab",
            "items": [],
            "message": "当前工作区未关联 GitLab 远程仓库。",
        }

    args = ["mr", "list", "-F", "json", "--per-page", str(bounded_limit)]
    if normalized_state == "closed":
        args.append("--closed")
    elif normalized_state == "merged":
        args.append("--merged")
    elif normalized_state == "all":
        args.append("--all")
    rc, out_text, err_text = await _run_glab(root, *args, timeout=20)
    if rc:
        detail = err_text or out_text or "读取 Merge Request 列表失败。"
        lowered = detail.lower()
        authenticated = not any(tok in lowered for tok in ("auth", "login", "token", "401", "unauthorized"))
        return {
            "available": True,
            "eligible": True,
            "authenticated": authenticated,
            "provider": "gitlab",
            "items": [],
            "message": detail,
        }
    try:
        raw_items = json.loads(out_text or "[]")
    except json.JSONDecodeError as exc:
        raise GitHubCommandError("GitLab returned unreadable merge request list") from exc
    if not isinstance(raw_items, list):
        raise GitHubCommandError("GitLab returned an invalid merge request list")
    items = [_normalize_gitlab_mr(item, include_detail=False) for item in raw_items if isinstance(item, dict)]
    return {
        "available": True,
        "eligible": True,
        "authenticated": True,
        "provider": "gitlab",
        "items": items,
        "message": "",
    }


async def get_gitlab_merge_request_detail(root: Path, number: int) -> dict:
    """Fetch full GitLab merge request detail via `glab mr view`."""
    _validate_pr_number(number)
    rc, out_text, err_text = await _run_glab(root, "mr", "view", str(number), "-F", "json", "--comments", timeout=20)
    if rc:
        raise GitHubCommandError(err_text or out_text or f"读取 MR !{number} 详情失败。")
    try:
        payload = json.loads(out_text or "{}")
    except json.JSONDecodeError as exc:
        raise GitHubCommandError("GitLab returned unreadable merge request detail") from exc
    if not isinstance(payload, dict):
        raise GitHubCommandError("GitLab returned an invalid merge request detail")
    return _normalize_gitlab_mr(payload, include_detail=True)


async def checkout_gitlab_merge_request(root: Path, number: int) -> dict:
    """Check out a GitLab merge request locally via `glab mr checkout`."""
    _validate_pr_number(number)
    rc, out_text, err_text = await _run_glab(root, "mr", "checkout", str(number), timeout=30)
    if rc:
        raise GitHubCommandError(err_text or out_text or f"检出 MR !{number} 失败。")
    return {"ok": True, "provider": "gitlab", "number": number, "output": out_text or err_text}


async def post_gitlab_merge_request_comment(root: Path, number: int, *, body: str) -> dict:
    """Post a comment note on a GitLab merge request via `glab mr note`."""
    _validate_pr_number(number)
    clean_body = _validate_clean_text(body, field_name="body", required=True)
    rc, out_text, err_text = await _run_glab(root, "mr", "note", str(number), f"--message={clean_body}", timeout=25)
    if rc:
        raise GitHubCommandError(err_text or out_text or f"发表 MR !{number} 评论失败。")
    return {"ok": True, "provider": "gitlab", "number": number, "output": out_text or err_text}


async def merge_gitlab_merge_request(
    root: Path,
    number: int,
    *,
    method: str = "merge",
    auto_merge: bool = False,
    commit_title: str | None = None,
) -> dict:
    """Merge a GitLab merge request via `glab mr merge`."""
    _validate_pr_number(number)
    normalized_method = str(method or "merge").strip().lower()
    if normalized_method not in {"merge", "squash", "rebase"}:
        raise ValueError("Merge method must be one of: merge, squash, rebase")
    args = ["mr", "merge", str(number), "--yes"]
    if normalized_method == "squash":
        args.append("--squash")
    elif normalized_method == "rebase":
        args.append("--rebase")
    if auto_merge:
        args.append("--auto-merge")
    if commit_title is not None and str(commit_title).strip():
        clean_title = _validate_clean_text(commit_title, field_name="commit_title", required=True, max_length=512).strip()
        args.append(f"--message={clean_title}")
    rc, out_text, err_text = await _run_glab(root, *args, timeout=30)
    if rc:
        raise GitHubCommandError(err_text or out_text or f"合并 MR !{number} 失败。")
    return {"ok": True, "provider": "gitlab", "number": number, "method": normalized_method, "output": out_text or err_text}


async def update_gitlab_merge_request_state(root: Path, number: int, *, action: str) -> dict:
    """Transition a GitLab merge request between draft/ready/closed/open states."""
    _validate_pr_number(number)
    normalized = str(action or "").strip().lower()
    command_map = {
        "ready": ["mr", "update", str(number), "--ready"],
        "draft": ["mr", "update", str(number), "--draft"],
        "close": ["mr", "close", str(number)],
        "reopen": ["mr", "reopen", str(number)],
    }
    args = command_map.get(normalized)
    if args is None:
        raise ValueError("Action must be one of: ready, draft, close, reopen")
    rc, out_text, err_text = await _run_glab(root, *args, timeout=25)
    if rc:
        raise GitHubCommandError(err_text or out_text or f"更新 MR !{number} 状态失败。")
    return {"ok": True, "provider": "gitlab", "number": number, "action": normalized, "output": out_text or err_text}
