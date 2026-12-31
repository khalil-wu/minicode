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
from urllib.parse import quote, urlsplit

from backend.async_cleanup import to_thread_cancel_safe
from backend.diff.git_integration import is_not_git_repository
from backend.runtime_env import sanitized_subprocess_env
from backend.subprocesses import communicate, spawn_exec, terminate_process_tree


class GitHubCommandError(Exception):
    """A GitHub/GitLab CLI request returned a failure rather than a connection result."""

    def __init__(
        self,
        message: str,
        *,
        code: str | None = None,
        status_code: int = 409,
        extra: dict | None = None,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.status_code = status_code
        self.extra = dict(extra) if isinstance(extra, dict) else {}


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


async def github_connected_instances() -> list[dict]:
    """Connected GitHub hosts (gh auth status) with a safe fallback to the configured host."""
    host = github_host()
    instances: dict[str, str] = {}
    command = github_cli_command()
    if command is not None:
        try:
            process = await spawn_exec(command, "auth", "status", "--json", "hosts", "--active",
                env=github_command_env(), stdin=asyncio.subprocess.DEVNULL,
                stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
            output, _error = await communicate(process, timeout=10)
            payload = json.loads(output.decode("utf-8", errors="replace")) if output.strip() else {}
            hosts = payload.get("hosts") if isinstance(payload, dict) else None
            if isinstance(hosts, dict):
                for hostname, entries in hosts.items():
                    if not isinstance(hostname, str) or not hostname.strip() or not isinstance(entries, list):
                        continue
                    account = next((entry for entry in entries if isinstance(entry, dict)
                        and entry.get("active") and entry.get("state") == "success"), None)
                    if account is not None:
                        clean_host = hostname.strip().lower()
                        login = str(account.get("login") or "").strip()
                        instances[clean_host] = login or clean_host
        except (GitHubCommandError, OSError, asyncio.TimeoutError, ValueError, RuntimeError):
            pass
    instances.setdefault(host, host)
    return [{"hostname": hostname, "name": name} for hostname, name in sorted(instances.items())]


async def gitlab_connected_instances() -> list[dict]:
    """Connected GitLab hosts (glab auth status) with a safe fallback to the configured host."""
    host = gitlab_host()
    instances: dict[str, str] = {}
    command = gitlab_cli_command()
    if command is not None:
        try:
            process = await spawn_exec(command, "auth", "status",
                env=gitlab_command_env(), stdin=asyncio.subprocess.DEVNULL,
                stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
            output, error = await communicate(process, timeout=10)
            text = (output + b"\n" + error).decode("utf-8", errors="replace")
            for line in text.splitlines():
                match = re.search(r"Logged in to (\S+?)(?:\s+account|\s+as)\s+([^\s(]+)", line)
                if not match:
                    continue
                clean_host = match.group(1).strip().lower()
                name = match.group(2).strip()
                if clean_host and name:
                    instances[clean_host] = name
        except (GitHubCommandError, OSError, asyncio.TimeoutError, ValueError, RuntimeError):
            pass
    instances.setdefault(host, host)
    return [{"hostname": hostname, "name": name} for hostname, name in sorted(instances.items())]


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


def _normalize_reviewer_state(raw_state: object, *, default: str = "") -> str:
    state = str(raw_state or "").strip().upper()
    if state == "APPROVED":
        return "approved"
    if state in {"CHANGES_REQUESTED", "REQUEST_CHANGES"}:
        return "changes_requested"
    if state == "COMMENTED":
        return "commented"
    if state == "DISMISSED":
        return "dismissed"
    if state in {"PENDING", "WAITING", "REVIEW_REQUIRED"}:
        return "waiting"
    if state == "UNREVIEWED":
        return "waiting"
    return default


def _build_reviewer_entry(
    raw: dict,
    *,
    default_state: str = "",
) -> dict | None:
    login = str(raw.get("login") or raw.get("username") or raw.get("slug") or "").strip()
    name = str(raw.get("name") or "").strip()
    if not login and not name:
        return None
    entry: dict = {"login": login or name}
    if name:
        entry["name"] = name
    avatar_url = str(raw.get("avatar_url") or raw.get("avatarUrl") or "").strip()
    if avatar_url:
        entry["avatar_url"] = avatar_url
    state = _normalize_reviewer_state(raw.get("state"), default=default_state)
    if state:
        entry["state"] = state
    return entry


def _normalize_github_requested_reviewers(raw: dict) -> list[dict]:
    requests = raw.get("reviewRequests")
    if not isinstance(requests, list):
        return []
    out: list[dict] = []
    seen: set[str] = set()
    for req in requests:
        if not isinstance(req, dict):
            continue
        entry = _build_reviewer_entry(req, default_state="waiting")
        if entry is None:
            continue
        key = entry["login"].lower()
        if key in seen:
            continue
        seen.add(key)
        out.append(entry)
    return out


def _normalize_github_reviewer_entries(raw: dict) -> list[dict]:
    by_login: dict[str, dict] = {}
    reviews = raw.get("reviews")
    if isinstance(reviews, list):
        for review in reviews:
            if not isinstance(review, dict):
                continue
            author = review.get("author")
            if not isinstance(author, dict):
                continue
            entry = _build_reviewer_entry(
                {**author, "state": review.get("state")},
                default_state="",
            )
            if entry is None:
                continue
            key = entry["login"].lower()
            prev = by_login.get(key)
            if prev is None:
                by_login[key] = entry
            else:
                # Latest substantive review wins; preserve avatar/name if missing.
                if entry.get("state"):
                    prev["state"] = entry["state"]
                if entry.get("name") and not prev.get("name"):
                    prev["name"] = entry["name"]
                if entry.get("avatar_url") and not prev.get("avatar_url"):
                    prev["avatar_url"] = entry["avatar_url"]
    for req in _normalize_github_requested_reviewers(raw):
        key = req["login"].lower()
        prev = by_login.get(key)
        if prev is None:
            by_login[key] = dict(req)
        else:
            prev["state"] = "waiting"
            if req.get("name") and not prev.get("name"):
                prev["name"] = req["name"]
            if req.get("avatar_url") and not prev.get("avatar_url"):
                prev["avatar_url"] = req["avatar_url"]
    return list(by_login.values())


def _normalize_gitlab_reviewer_entries(raw: dict) -> list[dict]:
    raw_reviewers = raw.get("reviewers")
    if not isinstance(raw_reviewers, list):
        return []
    out: list[dict] = []
    seen: set[str] = set()
    for rv in raw_reviewers:
        if not isinstance(rv, dict):
            continue
        entry = _build_reviewer_entry(rv, default_state="waiting")
        if entry is None:
            continue
        key = entry["login"].lower()
        if key in seen:
            continue
        seen.add(key)
        out.append(entry)
    return out


_CI_FAILURE_STATES = frozenset({
    "FAILURE",
    "FAILED",
    "ERROR",
    "TIMED_OUT",
    "ACTION_REQUIRED",
    "STARTUP_FAILURE",
    "STALE",
    "CANCELLED",
    "CANCELED",
})
_CI_PENDING_STATES = frozenset({
    "IN_PROGRESS",
    "QUEUED",
    "WAITING",
    "PENDING",
    "REQUESTED",
    "EXPECTED",
    "RUNNING",
    "CREATED",
    "PREPARING",
    "WAITING_FOR_RESOURCE",
    "MANUAL",
    "SCHEDULED",
})
_CI_NEUTRAL_STATES = frozenset({"NEUTRAL", "SKIPPED"})


def _normalize_status_rollup(raw_checks: object) -> tuple[str, dict | None]:
    if not isinstance(raw_checks, list) or not raw_checks:
        return "unknown", None
    success = 0
    failure = 0
    pending = 0
    neutral = 0
    for chk in raw_checks:
        if not isinstance(chk, dict):
            continue
        conclusion = str(chk.get("conclusion") or "").strip().upper()
        state = str(chk.get("state") or "").strip().upper()
        status = str(chk.get("status") or "").strip().upper()
        token = conclusion or state
        if token in _CI_FAILURE_STATES:
            failure += 1
        elif token == "SUCCESS":
            success += 1
        elif token in _CI_NEUTRAL_STATES:
            neutral += 1
        elif token in _CI_PENDING_STATES or status in _CI_PENDING_STATES:
            pending += 1
        elif status == "COMPLETED" and not token:
            neutral += 1
        elif token or status:
            pending += 1
    total = success + failure + pending + neutral
    if total == 0:
        return "unknown", None
    if failure > 0:
        overall = "failure"
    elif pending > 0:
        overall = "pending"
    elif success > 0:
        overall = "success"
    elif neutral > 0:
        overall = "neutral"
    else:
        overall = "unknown"
    return overall, {
        "state": overall,
        "total": total,
        "success": success,
        "failure": failure,
        "pending": pending,
        "neutral": neutral,
    }


def _normalize_gitlab_ci_status(head_pipeline: object) -> tuple[str, dict | None]:
    if not isinstance(head_pipeline, dict):
        return "unknown", None
    pipe_status = str(head_pipeline.get("status") or "").strip().upper()
    if not pipe_status:
        return "unknown", None
    if pipe_status in _CI_FAILURE_STATES:
        overall = "failure"
        counts = (0, 1, 0, 0)
    elif pipe_status == "SUCCESS":
        overall = "success"
        counts = (1, 0, 0, 0)
    elif pipe_status in _CI_NEUTRAL_STATES:
        overall = "neutral"
        counts = (0, 0, 0, 1)
    elif pipe_status in _CI_PENDING_STATES:
        overall = "pending"
        counts = (0, 0, 1, 0)
    else:
        return "unknown", None
    s, f, p, n = counts
    return overall, {
        "state": overall,
        "total": 1,
        "success": s,
        "failure": f,
        "pending": p,
        "neutral": n,
    }


def _normalize_github_pr_list_item(raw: dict) -> dict:
    item = dict(raw)
    requested = _normalize_github_requested_reviewers(raw)
    reviewers = _normalize_github_reviewer_entries(raw)
    ci_status, status_rollup = _normalize_status_rollup(raw.get("statusCheckRollup"))
    item["requested_reviewers"] = requested
    item["reviewers"] = reviewers
    item["ci_status"] = ci_status
    item["status_rollup"] = status_rollup
    return item


async def _resolve_github_viewer_login(root: Path | None, *, host: str | None = None) -> str | None:
    try:
        rc, out_text, _ = await _run_gh(root, "api", "user", "--jq", ".login", timeout=5, host=host)
        if rc == 0:
            login = out_text.strip()
            if login and "\n" not in login and login.lower() != "null":
                return login
    except (GitHubCommandError, OSError, asyncio.TimeoutError):
        pass
    return None


async def _resolve_gitlab_viewer_login(root: Path | None, *, host: str | None = None) -> str | None:
    try:
        rc, out_text, _ = await _run_glab(root, "api", "user", timeout=5, host=host)
        if rc == 0 and out_text.strip():
            payload = json.loads(out_text)
            if isinstance(payload, dict):
                username = str(payload.get("username") or payload.get("login") or "").strip()
                if username:
                    return username
    except (GitHubCommandError, OSError, asyncio.TimeoutError, json.JSONDecodeError):
        pass
    return None


async def list_pull_requests(
    root: Path | None,
    *,
    state: str = "open",
    limit: int = 30,
    target_host: str | None = None,
    target_owner: str | None = None,
    target_repo: str | None = None,
) -> dict:
    """List GitHub pull requests for a local or explicit target repository via the configured `gh` CLI."""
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
            "provider": "github",
            "viewer_login": None,
            "items": [],
            "message": "GitHub CLI (gh) 尚未安装或未配置。",
        }

    clean_host, clean_owner, clean_repo = _validate_target_identity(
        provider="github",
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
    )
    repo_host: str | None = None
    repo_ref: str | None = None
    if clean_owner and clean_repo:
        repo_host = clean_host or github_host().strip().lower()
        repo_ref = f"{repo_host}/{clean_owner}/{clean_repo}"
    else:
        if root is None:
            return {
                "available": True,
                "eligible": False,
                "authenticated": False,
                "provider": "github",
                "viewer_login": None,
                "items": [],
                "message": "当前工作区未关联 GitHub 远程仓库。",
            }
        ctx = await github_repository_context(root)
        if not ctx.get("is_git_repo") or not ctx.get("eligible"):
            return {
                "available": True,
                "eligible": False,
                "authenticated": False,
                "provider": "github",
                "viewer_login": None,
                "items": [],
                "message": "当前工作区未关联 GitHub 远程仓库。",
            }
        repo_host = str(ctx.get("host") or "") or None
        if clean_host and repo_host and clean_host != repo_host.lower():
            return {
                "available": True,
                "eligible": False,
                "authenticated": False,
                "provider": "github",
                "viewer_login": None,
                "items": [],
                "message": f"当前工作区 GitHub 主机（{repo_host}）与目标主机（{clean_host}）不匹配。",
            }

    fields = (
        "number,title,state,isDraft,url,headRefName,baseRefName,"
        "author,updatedAt,additions,deletions,changedFiles,reviewDecision,mergeable,"
        "reviewRequests,reviews,statusCheckRollup"
    )
    args = [
        "pr",
        "list",
        "--state",
        normalized_state,
        "--limit",
        str(bounded_limit),
        "--json",
        fields,
    ]
    if repo_ref:
        args.extend(["-R", repo_ref])

    async def _fetch_pr_list() -> tuple[int, bytes, bytes]:
        process = await spawn_exec(
            command,
            *args,
            cwd=str(root) if root is not None else None,
            env=github_command_env(host=repo_host),
            stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        output, error = await communicate(process, timeout=20)
        return int(process.returncode or 0), output, error

    (returncode, output, error), viewer_login = await asyncio.gather(
        _fetch_pr_list(),
        _resolve_github_viewer_login(root, host=repo_host),
    )
    if returncode:
        detail = error.decode("utf-8", errors="replace").strip() or "读取 Pull Request 列表失败。"
        lowered = detail.lower()
        authenticated = not any(tok in lowered for tok in ("auth", "login", "token", "not logged"))
        return {
            "available": True,
            "eligible": True,
            "authenticated": authenticated,
            "provider": "github",
            "viewer_login": viewer_login if authenticated else None,
            "items": [],
            "message": detail,
        }
    try:
        raw_items = json.loads(output or b"[]")
    except json.JSONDecodeError as exc:
        raise GitHubCommandError("GitHub returned unreadable pull request list") from exc
    if not isinstance(raw_items, list):
        raise GitHubCommandError("GitHub returned an invalid pull request list")
    items = [_normalize_github_pr_list_item(item) for item in raw_items if isinstance(item, dict)]
    return {
        "available": True,
        "eligible": True,
        "authenticated": True,
        "provider": "github",
        "viewer_login": viewer_login,
        "items": items,
        "message": "",
    }


_SHA_RE = re.compile(r"^[0-9a-fA-F]{7,64}$")
_THREAD_ID_RE = re.compile(r"^[A-Za-z0-9_=-]{1,128}$")
_COMMENT_ID_RE = re.compile(r"^[A-Za-z0-9_=-]{1,128}$")
_NUMERIC_ID_RE = re.compile(r"^[0-9]{1,20}$")
_REVIEWER_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_./-]{0,99}$")
_PR_URL_NUMBER_RE = re.compile(r"/pull/([0-9]+)(?:/|$)")
_HOST_RE = re.compile(r"^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?(?::[0-9]{1,5})?$")
_SEGMENT_RE = re.compile(r"^[A-Za-z0-9._-]{1,128}$")
_ISSUE_COMMENT_URL_ID_RE = re.compile(r"#issuecomment-([0-9]+)\b")
_REVIEW_COMMENT_URL_ID_RE = re.compile(r"#discussion_r([0-9]+)\b")


def _validate_target_identity(
    *,
    provider: str,
    target_host: str | None = None,
    target_owner: str | None = None,
    target_repo: str | None = None,
) -> tuple[str | None, str | None, str | None]:
    """Validate optional explicit remote repository identity to prevent cross-repo/provider writes."""
    clean_host = str(target_host or "").strip().lower() or None
    clean_owner = str(target_owner or "").strip().strip("/") or None
    clean_repo = str(target_repo or "").strip().strip("/") or None

    if clean_host is not None:
        if not _HOST_RE.match(clean_host) or clean_host.startswith("-"):
            raise ValueError(f"Invalid target host: {target_host!r}")

    if (clean_owner is None) != (clean_repo is None):
        raise ValueError("target_owner and target_repo must be provided together")

    if clean_owner is not None and clean_repo is not None:
        owner_parts = [part for part in clean_owner.split("/") if part]
        if not owner_parts:
            raise ValueError(f"Invalid target owner: {target_owner!r}")
        if provider == "github" and len(owner_parts) != 1:
            raise ValueError(f"Invalid GitHub target owner: {target_owner!r}")
        for part in owner_parts:
            if part in {".", ".."} or part.startswith("-") or not _SEGMENT_RE.match(part):
                raise ValueError(f"Invalid target owner segment: {part!r}")
        if clean_repo in {".", ".."} or clean_repo.startswith("-") or "/" in clean_repo or not _SEGMENT_RE.match(clean_repo):
            raise ValueError(f"Invalid target repository: {target_repo!r}")
        clean_owner = "/".join(owner_parts)

    return clean_host, clean_owner, clean_repo


async def _resolve_github_target(
    root: Path | None,
    *,
    target_host: str | None = None,
    target_owner: str | None = None,
    target_repo: str | None = None,
    require_matching_workspace: bool = False,
) -> dict[str, object]:
    """Resolve the authoritative GitHub target repository and guard against workspace mismatches."""
    clean_host, clean_owner, clean_repo = _validate_target_identity(
        provider="github",
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
    )
    if clean_owner and clean_repo:
        resolved_host = clean_host or github_host().strip().lower()
        repo_slug = f"{clean_owner}/{clean_repo}"
        if require_matching_workspace:
            if root is None:
                raise GitHubCommandError("检出 Pull Request 需要有效的本地 GitHub 工作区。")
            ctx = await github_repository_context(root)
            if not ctx.get("is_git_repo") or not ctx.get("eligible"):
                raise GitHubCommandError("当前工作区未关联 GitHub 远程仓库，无法检出该 PR。")
            ws_host = str(ctx.get("host") or "").strip().lower()
            ws_repo = str(ctx.get("repository") or "").strip().lower()
            if ws_host != resolved_host.lower() or ws_repo != repo_slug.lower():
                raise GitHubCommandError(
                    f"Target repository ({resolved_host}/{repo_slug}) does not match current workspace ({ws_host}/{ws_repo}).",
                    code="target_mismatch",
                )
        return {
            "host": resolved_host,
            "owner": clean_owner,
            "repo": clean_repo,
            "repository": repo_slug,
            "repo_ref": f"{resolved_host}/{repo_slug}",
            "explicit": True,
        }

    if root is None:
        raise GitHubCommandError("当前工作区未关联 GitHub 远程仓库。")
    ctx = await github_repository_context(root)
    if not ctx.get("is_git_repo") or not ctx.get("eligible") or not ctx.get("repository"):
        raise GitHubCommandError("当前工作区未关联 GitHub 远程仓库。")
    resolved_host = str(ctx.get("host") or github_host()).strip().lower()
    repo_slug = str(ctx.get("repository") or "").strip()
    if clean_host and clean_host != resolved_host:
        raise GitHubCommandError(
            f"Target host ({clean_host}) does not match current workspace GitHub host ({resolved_host}).",
            code="target_mismatch",
        )
    parts = repo_slug.split("/", 1)
    owner = parts[0] if len(parts) == 2 else ""
    repo_name = parts[1] if len(parts) == 2 else repo_slug
    return {
        "host": resolved_host,
        "owner": owner,
        "repo": repo_name,
        "repository": repo_slug,
        "repo_ref": f"{resolved_host}/{repo_slug}",
        "explicit": False,
    }


def _validate_comment_id(comment_id: str) -> str:
    clean_id = str(comment_id or "").strip()
    if not _COMMENT_ID_RE.match(clean_id):
        raise ValueError(f"Invalid comment id: {comment_id!r}")
    return clean_id


def _validate_diff_side(side: str | None) -> str:
    normalized = str(side or "RIGHT").strip().upper()
    if normalized not in {"LEFT", "RIGHT"}:
        raise ValueError("Diff side must be LEFT or RIGHT")
    return normalized


def _validate_subject_type(subject_type: str | None) -> str | None:
    if subject_type is None or not str(subject_type).strip():
        return None
    normalized = str(subject_type).strip().lower()
    if normalized not in {"line", "file"}:
        raise ValueError("subject_type must be 'line' or 'file'")
    return normalized


def _parse_json_output(raw: str, *, fallback: object = None) -> object:
    if not raw or not raw.strip():
        return fallback
    try:
        return json.loads(raw)
    except json.JSONDecodeError:
        return fallback


def _extract_head_sha_from_output(raw: str) -> str:
    cleaned = str(raw or "").strip()
    if not cleaned:
        return ""
    if _SHA_RE.match(cleaned):
        return cleaned
    parsed = _parse_json_output(cleaned)
    if isinstance(parsed, dict):
        if isinstance(parsed.get("headRefOid"), str) and parsed["headRefOid"].strip():
            return parsed["headRefOid"].strip()
        head = parsed.get("head")
        if isinstance(head, dict) and isinstance(head.get("sha"), str) and head["sha"].strip():
            return head["sha"].strip()
        if isinstance(parsed.get("sha"), str) and parsed["sha"].strip():
            return parsed["sha"].strip()
        diff_refs = parsed.get("diff_refs")
        if isinstance(diff_refs, dict) and isinstance(diff_refs.get("head_sha"), str) and diff_refs["head_sha"].strip():
            return diff_refs["head_sha"].strip()
    return ""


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
    root: Path | None,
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
        cwd=str(root) if root is not None else None,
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


def _extract_github_database_id(entry: dict) -> str | None:
    db_id = entry.get("databaseId") or entry.get("database_id")
    if isinstance(db_id, int) and not isinstance(db_id, bool) and db_id > 0:
        return str(db_id)
    if isinstance(db_id, str) and _NUMERIC_ID_RE.match(db_id.strip()):
        return db_id.strip()
    raw_id = entry.get("id")
    if isinstance(raw_id, int) and not isinstance(raw_id, bool) and raw_id > 0:
        return str(raw_id)
    if isinstance(raw_id, str) and _NUMERIC_ID_RE.match(raw_id.strip()):
        return raw_id.strip()
    url = str(entry.get("url") or entry.get("html_url") or "")
    for pattern in (_REVIEW_COMMENT_URL_ID_RE, _ISSUE_COMMENT_URL_ID_RE):
        match = pattern.search(url)
        if match:
            return match.group(1)
    return None


def _normalize_github_rest_review_comments(
    raw_review_comments: list[dict],
    thread_meta_by_comment_id: dict[str, dict[str, object]] | None = None,
) -> list[dict]:
    """Group GitHub REST pull review comments into threaded items with replies."""
    roots: list[dict] = []
    roots_by_db_id: dict[str, dict] = {}
    orphaned_replies: list[tuple[str, dict]] = []
    meta_map = thread_meta_by_comment_id or {}

    for idx, raw in enumerate(raw_review_comments):
        if not isinstance(raw, dict):
            continue
        db_id = _extract_github_database_id(raw)
        node_id = str(raw.get("node_id") or "").strip() or None
        comment_id = db_id or node_id or f"gh-review-comment-{idx}"
        in_reply_to_raw = raw.get("in_reply_to_id")
        in_reply_to = str(in_reply_to_raw).strip() if in_reply_to_raw is not None else ""
        meta = meta_map.get(db_id or "") or meta_map.get(node_id or "") or {}
        line_val = raw.get("line") if isinstance(raw.get("line"), int) else raw.get("original_line")
        start_line_val = raw.get("start_line") if isinstance(raw.get("start_line"), int) else raw.get("original_start_line")
        side_raw = str(raw.get("side") or "").strip().upper()
        start_side_raw = str(raw.get("start_side") or "").strip().upper()
        subject_type = str(raw.get("subject_type") or "").strip().lower() or None

        item: dict = {
            "id": comment_id,
            "author": _normalize_pr_author(raw.get("user") or raw.get("author")),
            "body": str(raw.get("body") or ""),
            "createdAt": str(raw.get("created_at") or raw.get("createdAt") or ""),
            "source": "github",
            "commentType": "review",
            "replies": [],
        }
        if db_id:
            item["databaseId"] = db_id
        if node_id:
            item["nodeId"] = node_id
        if raw.get("updated_at") or raw.get("updatedAt"):
            item["updatedAt"] = str(raw.get("updated_at") or raw.get("updatedAt"))
        if raw.get("path"):
            item["path"] = str(raw["path"])
        if isinstance(line_val, int) and not isinstance(line_val, bool) and line_val >= 1:
            item["line"] = line_val
        if side_raw in {"LEFT", "RIGHT"}:
            item["side"] = side_raw
        if isinstance(start_line_val, int) and not isinstance(start_line_val, bool) and start_line_val >= 1:
            item["startLine"] = start_line_val
        if start_side_raw in {"LEFT", "RIGHT"}:
            item["startSide"] = start_side_raw
        if subject_type in {"line", "file"}:
            item["subjectType"] = subject_type
        if raw.get("commit_id") or raw.get("original_commit_id"):
            item["commitOid"] = str(raw.get("commit_id") or raw.get("original_commit_id"))
        if meta.get("threadId"):
            item["threadId"] = str(meta["threadId"])
        if "resolved" in meta:
            item["resolved"] = bool(meta["resolved"])

        if in_reply_to:
            reply_entry = {
                "id": comment_id,
                "author": item["author"],
                "body": item["body"],
                "createdAt": item["createdAt"],
                "source": "github",
                **({"databaseId": db_id} if db_id else {}),
                **({"nodeId": node_id} if node_id else {}),
            }
            parent = roots_by_db_id.get(in_reply_to)
            if parent is not None:
                parent["replies"].append(reply_entry)
            else:
                orphaned_replies.append((in_reply_to, reply_entry))
        else:
            roots.append(item)
            if db_id:
                roots_by_db_id[db_id] = item

    for parent_id, reply_entry in orphaned_replies:
        parent = roots_by_db_id.get(parent_id)
        if parent is not None:
            parent["replies"].append(reply_entry)
        else:
            roots.append({**reply_entry, "commentType": "review", "replies": []})

    return roots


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
            raw_id = str(entry.get("id") or f"gh-comment-{idx}")
            db_id = _extract_github_database_id(entry)
            is_review = bool(entry.get("path") or entry.get("commentType") == "review")
            comment_item: dict = {
                "id": raw_id,
                "author": _normalize_pr_author(entry.get("author")),
                "body": str(entry.get("body") or ""),
                "createdAt": str(entry.get("createdAt") or ""),
                "source": "github",
                "commentType": str(entry.get("commentType") or ("review" if is_review else "issue")),
            }
            if db_id:
                comment_item["databaseId"] = db_id
            if raw_id and not _NUMERIC_ID_RE.match(raw_id):
                comment_item["nodeId"] = raw_id
            if entry.get("updatedAt"):
                comment_item["updatedAt"] = str(entry["updatedAt"])
            if entry.get("path"):
                comment_item["path"] = str(entry["path"])
            if isinstance(entry.get("line"), int):
                comment_item["line"] = entry["line"]
            if entry.get("side") in {"LEFT", "RIGHT"}:
                comment_item["side"] = entry["side"]
            if entry.get("threadId"):
                comment_item["threadId"] = str(entry["threadId"])
            if "resolved" in entry:
                comment_item["resolved"] = bool(entry["resolved"])
            if isinstance(entry.get("replies"), list):
                comment_item["replies"] = entry["replies"]
            clean_comments.append(comment_item)
        normalized["comments"] = clean_comments

    return normalized


async def _fetch_github_pr_head_sha(
    root: Path | None,
    number: int,
    *,
    repo_slug: str,
    host: str | None = None,
) -> str:
    """Fetch the authoritative current remote head commit SHA for a GitHub PR."""
    rc, out_text, err_text = await _run_gh(
        root,
        "api",
        f"repos/{repo_slug}/pulls/{number}",
        timeout=15,
        host=host,
    )
    if rc:
        raise GitHubCommandError(err_text or out_text or f"读取 PR #{number} Head SHA 失败。")
    sha = _extract_head_sha_from_output(out_text)
    if not sha:
        raise GitHubCommandError(f"PR #{number} 缺少 head commit SHA，无法完成版本校验。")
    return sha


def _assert_head_sha_matches(
    expected_sha: str | None,
    current_sha: str,
    *,
    entity_label: str = "Pull request",
) -> str:
    if expected_sha and current_sha and expected_sha.lower() != current_sha.lower():
        raise GitHubCommandError(
            f"{entity_label} head changed; refresh before submitting a review "
            f"(expected {expected_sha[:7]}, current {current_sha[:7]}).",
            code="head_changed",
            extra={
                "expected_head_sha": expected_sha,
                "current_head_sha": current_sha,
            },
        )
    return expected_sha or current_sha


async def _fetch_github_review_threads_meta(
    root: Path | None,
    number: int,
    *,
    owner: str,
    repo: str,
    host: str | None = None,
) -> dict[str, dict[str, object]]:
    """Map review comment databaseId/nodeId -> {threadId, resolved} via GraphQL."""
    if not owner or not repo:
        return {}
    query = (
        "query($owner:String!,$name:String!,$number:Int!){"
        "repository(owner:$owner,name:$name){"
        "pullRequest(number:$number){"
        "reviewThreads(first:100){nodes{id isResolved comments(first:50){nodes{id databaseId}}}}"
        "}}}"
    )
    rc, out_text, _err = await _run_gh(
        root,
        "api",
        "graphql",
        "-f",
        f"owner={owner}",
        "-f",
        f"name={repo}",
        "-F",
        f"number={number}",
        "-f",
        f"query={query}",
        timeout=15,
        host=host,
    )
    if rc or not out_text:
        return {}
    parsed = _parse_json_output(out_text)
    if not isinstance(parsed, dict):
        return {}
    threads = (
        (((parsed.get("data") or {}).get("repository") or {}).get("pullRequest") or {})
        .get("reviewThreads", {})
        .get("nodes", [])
    )
    result: dict[str, dict[str, object]] = {}
    if isinstance(threads, list):
        for thread in threads:
            if not isinstance(thread, dict):
                continue
            thread_id = str(thread.get("id") or "").strip()
            if not thread_id:
                continue
            meta = {"threadId": thread_id, "resolved": bool(thread.get("isResolved", False))}
            nodes = (thread.get("comments") or {}).get("nodes") or []
            if isinstance(nodes, list):
                for node in nodes:
                    if not isinstance(node, dict):
                        continue
                    if node.get("databaseId") is not None:
                        result[str(node["databaseId"])] = meta
                    if node.get("id"):
                        result[str(node["id"])] = meta
    return result


async def get_pull_request_detail(
    root: Path | None,
    number: int,
    *,
    target_host: str | None = None,
    target_owner: str | None = None,
    target_repo: str | None = None,
) -> dict:
    """Fetch full Pull Request details including body, metadata, reviews, threaded comments, diff patches, and checks."""
    _validate_pr_number(number)
    command = _require_github_cli()
    target = await _resolve_github_target(
        root,
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
    )
    repo_host = str(target["host"])
    repo_slug = str(target["repository"])
    repo_ref = str(target["repo_ref"])
    owner = str(target["owner"])
    repo_name = str(target["repo"])

    fields = (
        "number,title,body,state,isDraft,url,headRefName,baseRefName,headRefOid,"
        "author,createdAt,updatedAt,additions,deletions,changedFiles,"
        "reviewDecision,mergeable,mergeStateStatus,autoMergeRequest,"
        "labels,reviewRequests,reviews,comments,statusCheckRollup,files"
    )
    view_args = ["pr", "view", str(number), "--json", fields]
    if target["explicit"]:
        view_args.extend(["-R", repo_ref])
    process = await spawn_exec(
        command,
        *view_args,
        cwd=str(root) if root is not None else None,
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
    detail["provider"] = "github"
    detail["host"] = repo_host
    if owner:
        detail["owner"] = owner
    if repo_name:
        detail["repo"] = repo_name
    detail["verifiedRemote"] = True

    if not all(k in detail for k in ("allowMergeCommit", "allowSquashMerge", "allowRebaseMerge")):
        try:
            repo_args = ["repo", "view"]
            if target["explicit"]:
                repo_args.append(repo_ref)
            repo_args.extend(["--json", "mergeCommitAllowed,squashMergeAllowed,rebaseMergeAllowed"])
            rc, repo_out, _repo_err = await _run_gh(
                root,
                *repo_args,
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

    # Enrich changed files with unified diff patches so UI inline comments anchor to real diff lines.
    try:
        rc_files, files_out, _files_err = await _run_gh(
            root,
            "api",
            f"repos/{repo_slug}/pulls/{number}/files?per_page=100",
            timeout=15,
            host=repo_host,
        )
        if rc_files == 0 and files_out:
            rest_files = _parse_json_output(files_out)
            if isinstance(rest_files, list) and rest_files:
                patch_by_path: dict[str, dict] = {}
                for rf in rest_files:
                    if isinstance(rf, dict) and rf.get("filename"):
                        patch_by_path[str(rf["filename"])] = rf
                existing_files = detail.get("files") if isinstance(detail.get("files"), list) else []
                if existing_files:
                    enriched_files: list[dict] = []
                    seen_paths: set[str] = set()
                    for ef in existing_files:
                        if not isinstance(ef, dict) or not ef.get("path"):
                            continue
                        p = str(ef["path"])
                        seen_paths.add(p)
                        rf = patch_by_path.get(p)
                        merged = dict(ef)
                        if rf:
                            if rf.get("patch"):
                                merged["patch"] = str(rf["patch"])
                            if rf.get("status"):
                                merged["status"] = str(rf["status"])
                            if rf.get("previous_filename"):
                                merged["previousPath"] = str(rf["previous_filename"])
                        enriched_files.append(merged)
                    for p, rf in patch_by_path.items():
                        if p not in seen_paths:
                            enriched_files.append({
                                "path": p,
                                "additions": int(rf.get("additions") or 0),
                                "deletions": int(rf.get("deletions") or 0),
                                **({"patch": str(rf["patch"])} if rf.get("patch") else {}),
                                **({"status": str(rf["status"])} if rf.get("status") else {}),
                                **({"previousPath": str(rf["previous_filename"])} if rf.get("previous_filename") else {}),
                            })
                    detail["files"] = enriched_files
                else:
                    detail["files"] = [
                        {
                            "path": str(rf["filename"]),
                            "additions": int(rf.get("additions") or 0),
                            "deletions": int(rf.get("deletions") or 0),
                            **({"patch": str(rf["patch"])} if rf.get("patch") else {}),
                            **({"status": str(rf["status"])} if rf.get("status") else {}),
                            **({"previousPath": str(rf["previous_filename"])} if rf.get("previous_filename") else {}),
                        }
                        for rf in rest_files
                        if isinstance(rf, dict) and rf.get("filename")
                    ]
    except Exception:
        pass

    # Enrich with inline pull request review comments & thread resolution metadata.
    try:
        rc_rc, rc_out, _rc_err = await _run_gh(
            root,
            "api",
            f"repos/{repo_slug}/pulls/{number}/comments?per_page=100",
            timeout=15,
            host=repo_host,
        )
        if rc_rc == 0 and rc_out:
            raw_review_comments = _parse_json_output(rc_out)
            if isinstance(raw_review_comments, list) and raw_review_comments:
                thread_meta = await _fetch_github_review_threads_meta(
                    root,
                    number,
                    owner=owner,
                    repo=repo_name,
                    host=repo_host,
                )
                review_items = _normalize_github_rest_review_comments(raw_review_comments, thread_meta)
                base_comments = detail.get("comments") if isinstance(detail.get("comments"), list) else []
                existing_ids = {
                    str(c.get("id")) for c in base_comments if isinstance(c, dict) and c.get("id")
                } | {
                    str(c.get("databaseId")) for c in base_comments if isinstance(c, dict) and c.get("databaseId")
                } | {
                    str(c.get("nodeId")) for c in base_comments if isinstance(c, dict) and c.get("nodeId")
                }
                merged_comments = list(base_comments)
                for item in review_items:
                    if (
                        str(item.get("id") or "") not in existing_ids
                        and str(item.get("databaseId") or "") not in existing_ids
                        and str(item.get("nodeId") or "") not in existing_ids
                    ):
                        merged_comments.append(item)
                detail["comments"] = merged_comments
    except Exception:
        pass

    # Enrich comments with aggregate reaction counts and the viewer's reaction state.
    try:
        comments = detail.get("comments") if isinstance(detail.get("comments"), list) else []
        node_ids = [_github_comment_node_id(c) for c in comments if isinstance(c, dict)]
        node_ids = [nid for nid in node_ids if nid]
        if node_ids:
            reactions_by_node = await _fetch_github_comment_reactions(root, node_ids, host=repo_host)
            for comment in comments:
                if not isinstance(comment, dict):
                    continue
                state = reactions_by_node.get(_github_comment_node_id(comment))
                if state is not None:
                    comment["reactions"] = state["reactions"]
                    comment["viewerReactions"] = state["viewerReactions"]
    except Exception:
        pass

    return detail


async def checkout_pull_request(
    root: Path,
    number: int,
    *,
    allow_dirty: bool = False,
    target_host: str | None = None,
    target_owner: str | None = None,
    target_repo: str | None = None,
) -> dict:
    """Check out a GitHub pull request locally via `gh pr checkout`."""
    from backend.services.workspace_api_service import run_ui_git_metadata

    _validate_pr_number(number)
    target = await _resolve_github_target(
        root,
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
        require_matching_workspace=True,
    )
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
    repo_host = str(target["host"])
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
    root: Path | None,
    number: int,
    *,
    method: str = "merge",
    head_sha: str | None = None,
    commit_title: str | None = None,
    target_host: str | None = None,
    target_owner: str | None = None,
    target_repo: str | None = None,
) -> dict:
    """Merge a GitHub pull request via `gh pr merge` bound to the verified target repository."""
    _validate_pr_number(number)
    normalized_method = str(method or "merge").strip().lower()
    if normalized_method not in {"merge", "squash", "rebase"}:
        raise ValueError("Merge method must be one of: merge, squash, rebase")
    clean_sha = _validate_head_sha(head_sha)
    target = await _resolve_github_target(
        root,
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
    )
    args = ["pr", "merge", str(number), f"--{normalized_method}"]
    if target["explicit"]:
        args.extend(["-R", str(target["repo_ref"])])
    if clean_sha:
        args.append(f"--match-head-commit={clean_sha}")
    if commit_title is not None and str(commit_title).strip():
        clean_subject = _validate_clean_text(commit_title, field_name="commit_title", required=True, max_length=512).strip()
        args.append(f"--subject={clean_subject}")
    rc, out_text, err_text = await _run_gh(root, *args, timeout=30, host=str(target["host"]))
    if rc:
        raise GitHubCommandError(err_text or out_text or f"合并 PR #{number} 失败。")
    return {"ok": True, "number": number, "method": normalized_method, "output": out_text or err_text}


async def set_pull_request_auto_merge(
    root: Path | None,
    number: int,
    *,
    enabled: bool,
    method: str = "merge",
    target_host: str | None = None,
    target_owner: str | None = None,
    target_repo: str | None = None,
) -> dict:
    """Enable or disable GitHub auto-merge for a pull request."""
    _validate_pr_number(number)
    normalized_method = str(method or "merge").strip().lower()
    if normalized_method not in {"merge", "squash", "rebase"}:
        raise ValueError("Merge method must be one of: merge, squash, rebase")
    target = await _resolve_github_target(
        root,
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
    )
    if enabled:
        args = ["pr", "merge", str(number), "--auto", f"--{normalized_method}"]
    else:
        args = ["pr", "merge", str(number), "--disable-auto"]
    if target["explicit"]:
        args.extend(["-R", str(target["repo_ref"])])
    rc, out_text, err_text = await _run_gh(root, *args, timeout=25, host=str(target["host"]))
    if rc:
        raise GitHubCommandError(err_text or out_text or f"更新 PR #{number} 自动合并失败。")
    return {"ok": True, "number": number, "enabled": bool(enabled), "method": normalized_method, "output": out_text or err_text}


def _build_github_inline_review_comments(
    comments: list[dict] | None,
    clean_body: str,
) -> tuple[list[dict], str]:
    """Validate review comments and preserve file/line anchors without degrading file comments into summary prose."""
    inline_comments: list[dict] = []
    updated_body = clean_body
    for item in comments or []:
        if not isinstance(item, dict):
            raise ValueError("Review comments must be objects")
        c_body = _validate_clean_text(str(item.get("body") or ""), field_name="comment.body", required=True)
        c_path = str(item.get("path") or "").strip()
        c_line = item.get("line")
        c_side = _validate_diff_side(item.get("side"))
        c_start_line = item.get("start_line") if "start_line" in item else item.get("startLine")
        c_start_side = item.get("start_side") if "start_side" in item else item.get("startSide")
        c_subject_type = _validate_subject_type(
            item.get("subject_type") if "subject_type" in item else item.get("subjectType")
        )

        if c_path:
            if c_line is not None:
                if isinstance(c_line, bool) or not isinstance(c_line, int) or c_line < 1:
                    raise ValueError(f"Inline comment line for {c_path!r} must be a positive integer")
                entry: dict = {
                    "path": c_path,
                    "line": c_line,
                    "side": c_side,
                    "body": c_body,
                }
                if c_start_line is not None:
                    if isinstance(c_start_line, bool) or not isinstance(c_start_line, int) or c_start_line < 1:
                        raise ValueError(f"Inline comment start_line for {c_path!r} must be a positive integer")
                    if c_start_line < c_line:
                        entry["start_line"] = c_start_line
                        entry["start_side"] = _validate_diff_side(c_start_side or c_side)
                inline_comments.append(entry)
            else:
                # Preserve file-level placement natively via GitHub `subject_type: "file"` rather than
                # dropping `path` into an unanchored summary body.
                if c_subject_type not in {None, "file"}:
                    raise ValueError(f"Line-level comment for {c_path!r} requires a positive line number")
                inline_comments.append({
                    "path": c_path,
                    "subject_type": "file",
                    "body": c_body,
                })
        elif c_body.strip():
            updated_body = f"{updated_body}\n\n{c_body}".strip() if updated_body.strip() else c_body
    return inline_comments, updated_body


async def submit_pull_request_review(
    root: Path | None,
    number: int,
    *,
    event: str,
    body: str = "",
    head_sha: str | None = None,
    comments: list[dict] | None = None,
    pending_review_id: str | None = None,
    target_host: str | None = None,
    target_owner: str | None = None,
    target_repo: str | None = None,
) -> dict:
    """Submit a GitHub pull request review strictly bound to the reviewed head commit SHA."""
    _validate_pr_number(number)
    normalized_event = str(event or "").strip().upper()
    if normalized_event not in {"APPROVE", "REQUEST_CHANGES", "COMMENT"}:
        raise ValueError("Review event must be one of: APPROVE, REQUEST_CHANGES, COMMENT")
    clean_body = _validate_clean_text(body, field_name="body")
    clean_sha = _validate_head_sha(head_sha)
    clean_pending_id = str(pending_review_id or "").strip() or None
    if clean_pending_id and not _COMMENT_ID_RE.match(clean_pending_id):
        raise ValueError(f"Invalid pending review id: {pending_review_id!r}")

    inline_comments, clean_body = _build_github_inline_review_comments(comments, clean_body)
    if normalized_event in {"REQUEST_CHANGES", "COMMENT"} and not clean_body.strip() and not inline_comments and not clean_pending_id:
        raise ValueError(f"Review body or inline comments are required for {normalized_event}")

    target = await _resolve_github_target(
        root,
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
    )
    repo_slug = str(target["repository"])
    repo_host = str(target["host"])

    # Always verify live PR head SHA before submitting any review (APPROVE, REQUEST_CHANGES, COMMENT, or pending).
    current_head_sha = await _fetch_github_pr_head_sha(root, number, repo_slug=repo_slug, host=repo_host)
    effective_sha = _assert_head_sha_matches(clean_sha, current_head_sha, entity_label="Pull request")

    if clean_pending_id:
        # Verify the remote pending review still exists and belongs to the expected revision.
        rc_rev, rev_out, rev_err = await _run_gh(
            root,
            "api",
            f"repos/{repo_slug}/pulls/{number}/reviews",
            timeout=15,
            host=repo_host,
        )
        matched_review: dict | None = None
        if rc_rev == 0 and rev_out:
            reviews_list = _parse_json_output(rev_out)
            if isinstance(reviews_list, list):
                for entry in reviews_list:
                    if not isinstance(entry, dict):
                        continue
                    if (
                        str(entry.get("id") or "") == clean_pending_id
                        or str(entry.get("node_id") or "") == clean_pending_id
                    ):
                        matched_review = entry
                        break
        if matched_review is not None:
            if str(matched_review.get("state") or "").upper() != "PENDING":
                raise GitHubCommandError("Pending review is no longer in PENDING state; refresh and retry.", code="pending_review_stale")
            rev_commit = str(matched_review.get("commit_id") or "").strip()
            if rev_commit and effective_sha and rev_commit.lower() != effective_sha.lower():
                raise GitHubCommandError(
                    f"Pull request head changed since pending review started (review {rev_commit[:7]}, current {effective_sha[:7]}).",
                    code="head_changed",
                    extra={"expected_head_sha": rev_commit, "current_head_sha": effective_sha},
                )
        # Attach any additional unsynced inline comments to the pending review before submitting.
        for item in inline_comments:
            await add_pull_request_pending_comment(
                root,
                number,
                body=str(item["body"]),
                path=str(item["path"]),
                line=item.get("line"),
                side=str(item.get("side") or "RIGHT"),
                start_line=item.get("start_line"),
                start_side=item.get("start_side"),
                subject_type=item.get("subject_type"),
                head_sha=effective_sha,
                pending_review_id=str(matched_review.get("node_id") if matched_review and matched_review.get("node_id") else clean_pending_id),
                target_host=target_host,
                target_owner=target_owner,
                target_repo=target_repo,
            )

        numeric_pending_id = (
            str(matched_review.get("id"))
            if matched_review and matched_review.get("id") is not None
            else (clean_pending_id if _NUMERIC_ID_RE.match(clean_pending_id) else None)
        )
        if numeric_pending_id:
            event_payload: dict = {"event": normalized_event}
            if clean_body.strip():
                event_payload["body"] = clean_body
            rc, out_text, err_text = await _run_gh(
                root,
                "api",
                f"repos/{repo_slug}/pulls/{number}/reviews/{numeric_pending_id}/events",
                "--method",
                "POST",
                "--input",
                "-",
                stdin_bytes=json.dumps(event_payload).encode("utf-8"),
                timeout=30,
                host=repo_host,
            )
            if rc:
                raise GitHubCommandError(err_text or out_text or f"提交 PR #{number} 待提交审查失败。")
            return {
                "ok": True,
                "number": number,
                "event": normalized_event,
                "commit_id": effective_sha,
                "pendingReviewId": numeric_pending_id,
                "output": out_text or err_text,
            }

        mutation = (
            "mutation($reviewId:ID!,$event:PullRequestReviewEvent!,$body:String){"
            "submitPullRequestReview(input:{pullRequestReviewId:$reviewId,event:$event,body:$body})"
            "{pullRequestReview{id state commit{oid}}}}"
        )
        gql_args = [
            "api",
            "graphql",
            "-f",
            f"reviewId={clean_pending_id}",
            "-f",
            f"event={normalized_event}",
            "-f",
            f"body={clean_body}",
            "-f",
            f"query={mutation}",
        ]
        rc, out_text, err_text = await _run_gh(root, *gql_args, timeout=30, host=repo_host)
        if rc:
            raise GitHubCommandError(err_text or out_text or f"提交 PR #{number} 待提交审查失败。")
        parsed = _parse_json_output(out_text)
        if isinstance(parsed, dict) and parsed.get("errors"):
            first = parsed["errors"][0]
            msg = first.get("message") if isinstance(first, dict) else str(first)
            raise GitHubCommandError(msg or f"提交 PR #{number} 待提交审查失败。")
        return {
            "ok": True,
            "number": number,
            "event": normalized_event,
            "commit_id": effective_sha,
            "pendingReviewId": clean_pending_id,
            "output": out_text or err_text,
        }

    # Always submit reviews via REST API with explicit `commit_id` so APPROVE/REQUEST_CHANGES/COMMENT
    # are cryptographically bound to the reviewed head revision.
    payload: dict = {
        "event": normalized_event,
        "body": clean_body,
        "commit_id": effective_sha,
    }
    if inline_comments:
        payload["comments"] = inline_comments

    rc, out_text, err_text = await _run_gh(
        root,
        "api",
        f"repos/{repo_slug}/pulls/{number}/reviews",
        "--method",
        "POST",
        "--input",
        "-",
        stdin_bytes=json.dumps(payload).encode("utf-8"),
        timeout=30,
        host=repo_host,
    )
    if rc:
        raise GitHubCommandError(err_text or out_text or f"提交 PR #{number} 审查失败。")
    return {
        "ok": True,
        "number": number,
        "event": normalized_event,
        "commit_id": effective_sha,
        "output": out_text or err_text,
    }


async def update_pull_request_state(
    root: Path | None,
    number: int,
    *,
    action: str,
    target_host: str | None = None,
    target_owner: str | None = None,
    target_repo: str | None = None,
) -> dict:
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
    target = await _resolve_github_target(
        root,
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
    )
    full_args = list(args)
    if target["explicit"]:
        full_args.extend(["-R", str(target["repo_ref"])])
    rc, out_text, err_text = await _run_gh(root, *full_args, timeout=25, host=str(target["host"]))
    if rc:
        raise GitHubCommandError(err_text or out_text or f"更新 PR #{number} 状态失败。")
    return {"ok": True, "number": number, "action": normalized, "output": out_text or err_text}


async def update_pull_request_description(
    root: Path | None,
    number: int,
    *,
    body: str,
    title: str | None = None,
    target_host: str | None = None,
    target_owner: str | None = None,
    target_repo: str | None = None,
) -> dict:
    """Update a GitHub pull request's body (and optionally title)."""
    _validate_pr_number(number)
    clean_body = _validate_clean_text(body, field_name="body")
    target = await _resolve_github_target(
        root,
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
    )
    args = ["pr", "edit", str(number), f"--body={clean_body}"]
    if title is not None and str(title).strip():
        clean_title = _validate_clean_text(title, field_name="title", required=True, max_length=512).strip()
        args.append(f"--title={clean_title}")
    if target["explicit"]:
        args.extend(["-R", str(target["repo_ref"])])
    rc, out_text, err_text = await _run_gh(root, *args, timeout=25, host=str(target["host"]))
    if rc:
        raise GitHubCommandError(err_text or out_text or f"更新 PR #{number} 描述失败。")
    return {"ok": True, "number": number, "output": out_text or err_text}


async def update_pull_request_labels(
    root: Path | None,
    number: int,
    *,
    add: list[str] | None = None,
    remove: list[str] | None = None,
    target_host: str | None = None,
    target_owner: str | None = None,
    target_repo: str | None = None,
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
    target = await _resolve_github_target(
        root,
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
    )
    args = ["pr", "edit", str(number)]
    for label in clean_add:
        args.append(f"--add-label={label}")
    for label in clean_remove:
        args.append(f"--remove-label={label}")
    if target["explicit"]:
        args.extend(["-R", str(target["repo_ref"])])
    rc, out_text, err_text = await _run_gh(root, *args, timeout=25, host=str(target["host"]))
    if rc:
        raise GitHubCommandError(err_text or out_text or f"更新 PR #{number} 标签失败。")
    return {"ok": True, "number": number, "added": clean_add, "removed": clean_remove, "output": out_text or err_text}


async def update_pull_request_reviewers(
    root: Path | None,
    number: int,
    *,
    add: list[str] | None = None,
    remove: list[str] | None = None,
    target_host: str | None = None,
    target_owner: str | None = None,
    target_repo: str | None = None,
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
    target = await _resolve_github_target(
        root,
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
    )
    args = ["pr", "edit", str(number)]
    for handle in clean_add:
        args.append(f"--add-reviewer={handle}")
    for handle in clean_remove:
        args.append(f"--remove-reviewer={handle}")
    if target["explicit"]:
        args.extend(["-R", str(target["repo_ref"])])
    rc, out_text, err_text = await _run_gh(root, *args, timeout=25, host=str(target["host"]))
    if rc:
        raise GitHubCommandError(err_text or out_text or f"更新 PR #{number} 审阅人失败。")
    return {"ok": True, "number": number, "added": clean_add, "removed": clean_remove, "output": out_text or err_text}


def _normalize_created_github_comment(raw: object, fallback_body: str, *, comment_type: str) -> dict:
    if isinstance(raw, dict):
        db_id = _extract_github_database_id(raw)
        node_id = str(raw.get("node_id") or raw.get("id") or "").strip() or None
        cid = db_id or node_id or ""
        return {
            **({"id": cid} if cid else {}),
            **({"databaseId": db_id} if db_id else {}),
            **({"nodeId": node_id} if node_id and not _NUMERIC_ID_RE.match(node_id) else {}),
            "author": _normalize_pr_author(raw.get("user") or raw.get("author")),
            "body": str(raw.get("body") or fallback_body),
            "createdAt": str(raw.get("created_at") or raw.get("createdAt") or ""),
            "commentType": comment_type,
        }
    return {"body": fallback_body, "commentType": comment_type}


async def post_pull_request_comment(
    root: Path | None,
    number: int,
    *,
    body: str,
    path: str | None = None,
    line: int | None = None,
    side: str | None = None,
    start_line: int | None = None,
    start_side: str | None = None,
    subject_type: str | None = None,
    head_sha: str | None = None,
    in_reply_to: str | None = None,
    thread_id: str | None = None,
    comment_type: str | None = None,
    target_host: str | None = None,
    target_owner: str | None = None,
    target_repo: str | None = None,
) -> dict:
    """Post a conversation comment, inline/file diff comment, or threaded reply on a GitHub pull request."""
    _validate_pr_number(number)
    clean_body = _validate_clean_text(body, field_name="body", required=True)
    clean_reply = str(in_reply_to or "").strip()
    clean_thread_id = str(thread_id or "").strip()
    clean_path = str(path or "").strip()
    clean_comment_type = str(comment_type or "auto").strip().lower()
    if clean_comment_type not in {"auto", "issue", "review"}:
        raise ValueError("comment_type must be one of: auto, issue, review")

    target = await _resolve_github_target(
        root,
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
    )
    repo_slug = str(target["repository"])
    repo_host = str(target["host"])

    # 1. Reply to an existing review thread via GraphQL threadId or REST databaseId
    if clean_thread_id:
        if not _THREAD_ID_RE.match(clean_thread_id):
            raise ValueError(f"Invalid review thread id: {thread_id!r}")
        mutation = (
            "mutation($threadId:ID!,$body:String!){"
            "addPullRequestReviewThreadReply(input:{pullRequestReviewThreadId:$threadId,body:$body})"
            "{comment{id databaseId body createdAt author{login}}}}"
        )
        rc, out_text, err_text = await _run_gh(
            root,
            "api",
            "graphql",
            "-f",
            f"threadId={clean_thread_id}",
            "-f",
            f"body={clean_body}",
            "-f",
            f"query={mutation}",
            timeout=25,
            host=repo_host,
        )
        if rc:
            raise GitHubCommandError(err_text or out_text or f"回复 PR #{number} 讨论线程失败。")
        parsed = _parse_json_output(out_text)
        if isinstance(parsed, dict) and parsed.get("errors"):
            first = parsed["errors"][0]
            msg = first.get("message") if isinstance(first, dict) else str(first)
            raise GitHubCommandError(msg or f"回复 PR #{number} 讨论线程失败。")
        created_node = (((parsed or {}).get("data") or {}).get("addPullRequestReviewThreadReply") or {}).get("comment") if isinstance(parsed, dict) else None
        created = _normalize_created_github_comment(created_node, clean_body, comment_type="review")
        return {
            "ok": True,
            "number": number,
            "threadId": clean_thread_id,
            "inReplyTo": clean_reply or clean_thread_id,
            **created,
            "output": out_text or err_text,
        }

    if clean_reply:
        if _NUMERIC_ID_RE.match(clean_reply) and clean_comment_type != "issue":
            rc, out_text, err_text = await _run_gh(
                root,
                "api",
                f"repos/{repo_slug}/pulls/{number}/comments/{clean_reply}/replies",
                "--method",
                "POST",
                "--input",
                "-",
                stdin_bytes=json.dumps({"body": clean_body}).encode("utf-8"),
                timeout=25,
                host=repo_host,
            )
            if rc:
                raise GitHubCommandError(err_text or out_text or f"回复 PR #{number} 评论失败。")
            created = _normalize_created_github_comment(_parse_json_output(out_text), clean_body, comment_type="review")
            return {"ok": True, "number": number, "inReplyTo": clean_reply, **created, "output": out_text or err_text}
        if not _COMMENT_ID_RE.match(clean_reply):
            raise ValueError(f"Invalid reply comment id: {clean_reply!r}")
        # Issue comments on GitHub do not have nested replies API; persist as a real PR issue comment.
        rc, out_text, err_text = await _run_gh(
            root,
            "api",
            f"repos/{repo_slug}/issues/{number}/comments",
            "--method",
            "POST",
            "--input",
            "-",
            stdin_bytes=json.dumps({"body": clean_body}).encode("utf-8"),
            timeout=25,
            host=repo_host,
        )
        if rc:
            raise GitHubCommandError(err_text or out_text or f"回复 PR #{number} 评论失败。")
        created = _normalize_created_github_comment(_parse_json_output(out_text), clean_body, comment_type="issue")
        return {"ok": True, "number": number, "inReplyTo": clean_reply, **created, "output": out_text or err_text}

    # 2. Inline diff comment (line-level or file-level)
    if clean_path:
        clean_sha = _validate_head_sha(head_sha)
        current_head_sha = await _fetch_github_pr_head_sha(root, number, repo_slug=repo_slug, host=repo_host)
        effective_sha = _assert_head_sha_matches(clean_sha, current_head_sha, entity_label="Pull request")
        clean_subject_type = _validate_subject_type(subject_type)

        payload: dict = {"body": clean_body, "commit_id": effective_sha, "path": clean_path}
        if line is not None:
            if isinstance(line, bool) or not isinstance(line, int) or line < 1:
                raise ValueError("Inline comment line must be a positive integer")
            clean_side = _validate_diff_side(side)
            payload["line"] = line
            payload["side"] = clean_side
            if start_line is not None:
                if isinstance(start_line, bool) or not isinstance(start_line, int) or start_line < 1:
                    raise ValueError("Inline comment start_line must be a positive integer")
                if start_line < line:
                    payload["start_line"] = start_line
                    payload["start_side"] = _validate_diff_side(start_side or clean_side)
        else:
            if clean_subject_type not in {None, "file"}:
                raise ValueError("Line-level comment requires a positive line number")
            payload["subject_type"] = "file"

        rc, out_text, err_text = await _run_gh(
            root,
            "api",
            f"repos/{repo_slug}/pulls/{number}/comments",
            "--method",
            "POST",
            "--input",
            "-",
            stdin_bytes=json.dumps(payload).encode("utf-8"),
            timeout=25,
            host=repo_host,
        )
        if rc:
            raise GitHubCommandError(err_text or out_text or f"发表 PR #{number} 行内评论失败。")
        created = _normalize_created_github_comment(_parse_json_output(out_text), clean_body, comment_type="review")
        return {
            "ok": True,
            "number": number,
            "path": clean_path,
            **({"line": line, "side": payload["side"]} if line is not None else {"subjectType": "file"}),
            "commit_id": effective_sha,
            **created,
            "output": out_text or err_text,
        }

    # 3. Top-level PR conversation comment via REST API (returns durable id/node_id/author/created_at)
    rc, out_text, err_text = await _run_gh(
        root,
        "api",
        f"repos/{repo_slug}/issues/{number}/comments",
        "--method",
        "POST",
        "--input",
        "-",
        stdin_bytes=json.dumps({"body": clean_body}).encode("utf-8"),
        timeout=25,
        host=repo_host,
    )
    if rc:
        raise GitHubCommandError(err_text or out_text or f"发表 PR #{number} 评论失败。")
    created = _normalize_created_github_comment(_parse_json_output(out_text), clean_body, comment_type="issue")
    return {"ok": True, "number": number, **created, "output": out_text or err_text}


async def update_pull_request_comment(
    root: Path | None,
    number: int,
    comment_id: str,
    *,
    body: str,
    comment_type: str = "auto",
    target_host: str | None = None,
    target_owner: str | None = None,
    target_repo: str | None = None,
) -> dict:
    """Edit an existing remote GitHub pull request issue or review comment."""
    _validate_pr_number(number)
    clean_id = _validate_comment_id(comment_id)
    clean_body = _validate_clean_text(body, field_name="body", required=True)
    normalized_type = str(comment_type or "auto").strip().lower()
    if normalized_type not in {"auto", "issue", "review"}:
        raise ValueError("comment_type must be one of: auto, issue, review")

    target = await _resolve_github_target(
        root,
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
    )
    repo_slug = str(target["repository"])
    repo_host = str(target["host"])

    if _NUMERIC_ID_RE.match(clean_id):
        endpoints = (
            [f"repos/{repo_slug}/pulls/comments/{clean_id}"]
            if normalized_type == "review"
            else [f"repos/{repo_slug}/issues/comments/{clean_id}"]
            if normalized_type == "issue"
            else [
                f"repos/{repo_slug}/pulls/comments/{clean_id}",
                f"repos/{repo_slug}/issues/comments/{clean_id}",
            ]
        )
        last_err = ""
        for endpoint in endpoints:
            rc, out_text, err_text = await _run_gh(
                root,
                "api",
                endpoint,
                "--method",
                "PATCH",
                "--input",
                "-",
                stdin_bytes=json.dumps({"body": clean_body}).encode("utf-8"),
                timeout=25,
                host=repo_host,
            )
            if rc == 0:
                parsed = _parse_json_output(out_text)
                updated_at = str(parsed.get("updated_at") or "") if isinstance(parsed, dict) else ""
                return {
                    "ok": True,
                    "number": number,
                    "comment_id": clean_id,
                    "body": clean_body,
                    **({"updatedAt": updated_at} if updated_at else {}),
                    "output": out_text or err_text,
                }
            last_err = err_text or out_text
            if "404" not in last_err and "not found" not in last_err.lower():
                break
        raise GitHubCommandError(last_err or f"编辑 PR #{number} 评论失败。")

    # GraphQL node ID update
    is_review = normalized_type == "review" or (
        normalized_type == "auto" and (clean_id.startswith("PRRC_") or clean_id.startswith("MDI0"))
    )
    if is_review:
        mutation = (
            "mutation($id:ID!,$body:String!){"
            "updatePullRequestReviewComment(input:{pullRequestReviewCommentId:$id,body:$body})"
            "{pullRequestReviewComment{id body updatedAt}}}"
        )
    else:
        mutation = (
            "mutation($id:ID!,$body:String!){"
            "updateIssueComment(input:{id:$id,body:$body})"
            "{issueComment{id body updatedAt}}}"
        )
    rc, out_text, err_text = await _run_gh(
        root,
        "api",
        "graphql",
        "-f",
        f"id={clean_id}",
        "-f",
        f"body={clean_body}",
        "-f",
        f"query={mutation}",
        timeout=25,
        host=repo_host,
    )
    if rc:
        raise GitHubCommandError(err_text or out_text or f"编辑 PR #{number} 评论失败。")
    parsed = _parse_json_output(out_text)
    if isinstance(parsed, dict) and parsed.get("errors"):
        first = parsed["errors"][0]
        msg = first.get("message") if isinstance(first, dict) else str(first)
        raise GitHubCommandError(msg or f"编辑 PR #{number} 评论失败。")
    return {
        "ok": True,
        "number": number,
        "comment_id": clean_id,
        "body": clean_body,
        "output": out_text or err_text,
    }


async def delete_pull_request_comment(
    root: Path | None,
    number: int,
    comment_id: str,
    *,
    comment_type: str = "auto",
    target_host: str | None = None,
    target_owner: str | None = None,
    target_repo: str | None = None,
) -> dict:
    """Delete an existing remote GitHub pull request issue or review comment."""
    _validate_pr_number(number)
    clean_id = _validate_comment_id(comment_id)
    normalized_type = str(comment_type or "auto").strip().lower()
    if normalized_type not in {"auto", "issue", "review"}:
        raise ValueError("comment_type must be one of: auto, issue, review")

    target = await _resolve_github_target(
        root,
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
    )
    repo_slug = str(target["repository"])
    repo_host = str(target["host"])

    if _NUMERIC_ID_RE.match(clean_id):
        endpoints = (
            [f"repos/{repo_slug}/pulls/comments/{clean_id}"]
            if normalized_type == "review"
            else [f"repos/{repo_slug}/issues/comments/{clean_id}"]
            if normalized_type == "issue"
            else [
                f"repos/{repo_slug}/pulls/comments/{clean_id}",
                f"repos/{repo_slug}/issues/comments/{clean_id}",
            ]
        )
        last_err = ""
        for endpoint in endpoints:
            rc, out_text, err_text = await _run_gh(
                root,
                "api",
                endpoint,
                "--method",
                "DELETE",
                timeout=25,
                host=repo_host,
            )
            if rc == 0:
                return {"ok": True, "number": number, "comment_id": clean_id, "deleted": True}
            last_err = err_text or out_text
            if "404" not in last_err and "not found" not in last_err.lower():
                break
        raise GitHubCommandError(last_err or f"Could not delete comment {clean_id} on PR #{number}.")

    is_review = normalized_type == "review" or (
        normalized_type == "auto" and (clean_id.startswith("PRRC_") or clean_id.startswith("MDI0"))
    )
    if is_review:
        mutation = (
            "mutation($id:ID!){"
            "deletePullRequestReviewComment(input:{id:$id}){clientMutationId}}"
        )
    else:
        mutation = (
            "mutation($id:ID!){"
            "deleteIssueComment(input:{id:$id}){clientMutationId}}"
        )
    rc, out_text, err_text = await _run_gh(
        root,
        "api",
        "graphql",
        "-f",
        f"id={clean_id}",
        "-f",
        f"query={mutation}",
        timeout=25,
        host=repo_host,
    )
    if rc:
        raise GitHubCommandError(err_text or out_text or f"Could not delete comment {clean_id} on PR #{number}.")
    parsed = _parse_json_output(out_text)
    if isinstance(parsed, dict) and parsed.get("errors"):
        first = parsed["errors"][0]
        msg = first.get("message") if isinstance(first, dict) else str(first)
        raise GitHubCommandError(msg or f"Could not delete comment {clean_id} on PR #{number}.")
    return {"ok": True, "number": number, "comment_id": clean_id, "deleted": True}


async def resolve_pull_request_thread(
    root: Path | None,
    number: int,
    comment_id: str,
    *,
    resolved: bool = True,
    target_host: str | None = None,
    target_owner: str | None = None,
    target_repo: str | None = None,
) -> dict:
    """Resolve or unresolve a GitHub pull request review thread via GraphQL."""
    _validate_pr_number(number)
    clean_id = str(comment_id or "").strip()
    if not _THREAD_ID_RE.match(clean_id):
        raise ValueError(f"Invalid review thread id: {comment_id!r}")
    target = await _resolve_github_target(
        root,
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
    )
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
        host=str(target["host"]),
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


async def get_pull_request_pending_review(
    root: Path | None,
    number: int,
    *,
    target_host: str | None = None,
    target_owner: str | None = None,
    target_repo: str | None = None,
) -> dict:
    """Fetch the authenticated user's remote PENDING review and pending comments for a GitHub PR."""
    _validate_pr_number(number)
    target = await _resolve_github_target(
        root,
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
    )
    repo_slug = str(target["repository"])
    repo_host = str(target["host"])

    viewer_login = ""
    rc_user, user_out, _user_err = await _run_gh(root, "api", "user", timeout=10, host=repo_host)
    if rc_user == 0 and user_out:
        user_payload = _parse_json_output(user_out)
        if isinstance(user_payload, dict):
            viewer_login = str(user_payload.get("login") or "").strip().lower()

    rc_rev, rev_out, rev_err = await _run_gh(
        root,
        "api",
        f"repos/{repo_slug}/pulls/{number}/reviews?per_page=100",
        timeout=15,
        host=repo_host,
    )
    if rc_rev:
        raise GitHubCommandError(rev_err or rev_out or f"读取 PR #{number} 待提交审查失败。")
    reviews = _parse_json_output(rev_out)
    pending_review: dict | None = None
    if isinstance(reviews, list):
        for entry in reversed(reviews):
            if not isinstance(entry, dict):
                continue
            if str(entry.get("state") or "").upper() != "PENDING":
                continue
            author_login = _normalize_pr_author(entry.get("user") or entry.get("author")).lower()
            if viewer_login and author_login != viewer_login:
                continue
            pending_review = entry
            break

    if pending_review is None:
        return {
            "provider": "github",
            "number": number,
            "pendingReviewId": None,
            "nodeId": None,
            "commitOid": None,
            "body": "",
            "comments": [],
        }

    review_id = str(pending_review.get("id") or "")
    review_node_id = str(pending_review.get("node_id") or "") or None
    commit_oid = str(pending_review.get("commit_id") or "") or None
    pending_comments: list[dict] = []
    if review_id:
        rc_c, c_out, c_err = await _run_gh(
            root,
            "api",
            f"repos/{repo_slug}/pulls/{number}/reviews/{review_id}/comments?per_page=100",
            timeout=15,
            host=repo_host,
        )
        if rc_c:
            raise GitHubCommandError(c_err or c_out or f"读取 PR #{number} 待提交评论失败。")
        raw_comments = _parse_json_output(c_out)
        if isinstance(raw_comments, list):
            for entry in _normalize_github_rest_review_comments(raw_comments):
                entry["pending"] = True
                entry["remotePending"] = True
                entry["pendingReviewId"] = review_id
                if review_node_id:
                    entry["pendingReviewNodeId"] = review_node_id
                pending_comments.append(entry)

    return {
        "provider": "github",
        "number": number,
        "pendingReviewId": review_id or review_node_id,
        "nodeId": review_node_id,
        "commitOid": commit_oid,
        "body": str(pending_review.get("body") or ""),
        "comments": pending_comments,
    }


async def add_pull_request_pending_comment(
    root: Path | None,
    number: int,
    *,
    body: str,
    path: str | None = None,
    line: int | None = None,
    side: str | None = None,
    start_line: int | None = None,
    start_side: str | None = None,
    subject_type: str | None = None,
    head_sha: str | None = None,
    pending_review_id: str | None = None,
    target_host: str | None = None,
    target_owner: str | None = None,
    target_repo: str | None = None,
) -> dict:
    """Create or append a durable remote PENDING review comment on a GitHub PR."""
    _validate_pr_number(number)
    clean_body = _validate_clean_text(body, field_name="body", required=True)
    clean_path = str(path or "").strip()
    if not clean_path:
        raise ValueError("Remote GitHub pending review comment requires a file path")
    clean_sha = _validate_head_sha(head_sha)
    clean_side = _validate_diff_side(side)
    clean_subject_type = _validate_subject_type(subject_type)

    target = await _resolve_github_target(
        root,
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
    )
    repo_slug = str(target["repository"])
    repo_host = str(target["host"])

    current_head_sha = await _fetch_github_pr_head_sha(root, number, repo_slug=repo_slug, host=repo_host)
    effective_sha = _assert_head_sha_matches(clean_sha, current_head_sha, entity_label="Pull request")

    existing_review_id = str(pending_review_id or "").strip() or None
    existing_node_id: str | None = existing_review_id if existing_review_id and not _NUMERIC_ID_RE.match(existing_review_id) else None
    if not existing_node_id:
        existing = await get_pull_request_pending_review(
            root,
            number,
            target_host=target_host,
            target_owner=target_owner,
            target_repo=target_repo,
        )
        if existing.get("pendingReviewId"):
            existing_review_id = str(existing["pendingReviewId"])
        if existing.get("nodeId"):
            existing_node_id = str(existing["nodeId"])

    if existing_node_id:
        gql_input: dict = {
            "pullRequestReviewId": existing_node_id,
            "path": clean_path,
            "body": clean_body,
        }
        if line is not None:
            if isinstance(line, bool) or not isinstance(line, int) or line < 1:
                raise ValueError("Inline comment line must be a positive integer")
            gql_input["line"] = line
            gql_input["side"] = clean_side
            gql_input["subjectType"] = "LINE"
            if start_line is not None and not isinstance(start_line, bool) and isinstance(start_line, int) and 1 <= start_line < line:
                gql_input["startLine"] = start_line
                gql_input["startSide"] = _validate_diff_side(start_side or clean_side)
        else:
            if clean_subject_type not in {None, "file"}:
                raise ValueError("Line-level comment requires a positive line number")
            gql_input["subjectType"] = "FILE"

        mutation = (
            "mutation($input:AddPullRequestReviewThreadInput!){"
            "addPullRequestReviewThread(input:$input){"
            "thread{id isResolved comments(first:1){nodes{id databaseId body path line side createdAt author{login}}}}"
            "}}"
        )
        rc, out_text, err_text = await _run_gh(
            root,
            "api",
            "graphql",
            "--input",
            "-",
            stdin_bytes=json.dumps({"query": mutation, "variables": {"input": gql_input}}).encode("utf-8"),
            timeout=25,
            host=repo_host,
        )
        if rc:
            raise GitHubCommandError(err_text or out_text or f"添加 PR #{number} 待提交评论失败。")
        parsed = _parse_json_output(out_text)
        if isinstance(parsed, dict) and parsed.get("errors"):
            first = parsed["errors"][0]
            msg = first.get("message") if isinstance(first, dict) else str(first)
            raise GitHubCommandError(msg or f"添加 PR #{number} 待提交评论失败。")
        thread_node = (((parsed or {}).get("data") or {}).get("addPullRequestReviewThread") or {}).get("thread") if isinstance(parsed, dict) else None
        first_node = (((thread_node or {}).get("comments") or {}).get("nodes") or [None])[0] if isinstance(thread_node, dict) else None
        created = _normalize_created_github_comment(first_node, clean_body, comment_type="review")
        return {
            "ok": True,
            "provider": "github",
            "number": number,
            "pendingReviewId": existing_review_id or existing_node_id,
            "nodeId": existing_node_id,
            "commitOid": effective_sha,
            "comment": {
                "id": created.get("id") or f"pending-{number}",
                **created,
                "path": clean_path,
                **({"line": line, "side": clean_side} if line is not None else {"subjectType": "file"}),
                **({"threadId": str(thread_node["id"])} if isinstance(thread_node, dict) and thread_node.get("id") else {}),
                "source": "github",
                "pending": True,
                "remotePending": True,
                "pendingReviewId": existing_review_id or existing_node_id,
                "commitOid": effective_sha,
            },
        }

    # No remote PENDING review yet: create one via REST (omitting `event` creates a PENDING review).
    inline_comments, _ = _build_github_inline_review_comments(
        [{
            "path": clean_path,
            "line": line,
            "side": clean_side,
            "start_line": start_line,
            "start_side": start_side,
            "subject_type": clean_subject_type,
            "body": clean_body,
        }],
        "",
    )
    payload = {
        "commit_id": effective_sha,
        "comments": inline_comments,
    }
    rc, out_text, err_text = await _run_gh(
        root,
        "api",
        f"repos/{repo_slug}/pulls/{number}/reviews",
        "--method",
        "POST",
        "--input",
        "-",
        stdin_bytes=json.dumps(payload).encode("utf-8"),
        timeout=25,
        host=repo_host,
    )
    if rc:
        raise GitHubCommandError(err_text or out_text or f"创建 PR #{number} 待提交审查失败。")
    created_review = _parse_json_output(out_text)
    new_review_id = str(created_review.get("id") or "") if isinstance(created_review, dict) else ""
    new_node_id = str(created_review.get("node_id") or "") if isinstance(created_review, dict) else ""

    # Read back the newly created comment ID when available so edit/delete operate on durable remote IDs.
    comment_obj: dict = {
        "id": f"pending-{new_review_id or number}",
        "author": _normalize_pr_author(created_review.get("user") if isinstance(created_review, dict) else "you"),
        "body": clean_body,
        "createdAt": str(created_review.get("submitted_at") or "") if isinstance(created_review, dict) else "",
        "path": clean_path,
        **({"line": line, "side": clean_side} if line is not None else {"subjectType": "file"}),
        "source": "github",
        "commentType": "review",
        "pending": True,
        "remotePending": True,
        "pendingReviewId": new_review_id or new_node_id or None,
        "commitOid": effective_sha,
    }
    if new_review_id:
        rc_c, c_out, _c_err = await _run_gh(
            root,
            "api",
            f"repos/{repo_slug}/pulls/{number}/reviews/{new_review_id}/comments?per_page=50",
            timeout=15,
            host=repo_host,
        )
        if rc_c == 0 and c_out:
            raw_list = _parse_json_output(c_out)
            if isinstance(raw_list, list) and raw_list:
                last_comment = _normalize_github_rest_review_comments([raw_list[-1]])[0]
                comment_obj.update(last_comment)
                comment_obj["pending"] = True
                comment_obj["remotePending"] = True
                comment_obj["pendingReviewId"] = new_review_id
                if new_node_id:
                    comment_obj["pendingReviewNodeId"] = new_node_id

    return {
        "ok": True,
        "provider": "github",
        "number": number,
        "pendingReviewId": new_review_id or new_node_id or None,
        "nodeId": new_node_id or None,
        "commitOid": effective_sha,
        "comment": comment_obj,
    }


async def discard_pull_request_pending_review(
    root: Path | None,
    number: int,
    *,
    pending_review_id: str | None = None,
    target_host: str | None = None,
    target_owner: str | None = None,
    target_repo: str | None = None,
) -> dict:
    """Discard the authenticated user's remote PENDING review on a GitHub PR."""
    _validate_pr_number(number)
    target = await _resolve_github_target(
        root,
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
    )
    repo_slug = str(target["repository"])
    repo_host = str(target["host"])

    clean_id = str(pending_review_id or "").strip() or None
    if clean_id and not _COMMENT_ID_RE.match(clean_id):
        raise ValueError(f"Invalid pending review id: {pending_review_id!r}")
    if not clean_id:
        existing = await get_pull_request_pending_review(
            root,
            number,
            target_host=target_host,
            target_owner=target_owner,
            target_repo=target_repo,
        )
        clean_id = existing.get("pendingReviewId") or existing.get("nodeId")
        if not clean_id:
            return {"ok": True, "number": number, "discarded": False}

    if _NUMERIC_ID_RE.match(str(clean_id)):
        rc, out_text, err_text = await _run_gh(
            root,
            "api",
            f"repos/{repo_slug}/pulls/{number}/reviews/{clean_id}",
            "--method",
            "DELETE",
            timeout=25,
            host=repo_host,
        )
        if rc:
            raise GitHubCommandError(err_text or out_text or f"丢弃 PR #{number} 待提交审查失败。")
        return {"ok": True, "number": number, "pendingReviewId": str(clean_id), "discarded": True}

    mutation = "mutation($id:ID!){deletePullRequestReview(input:{pullRequestReviewId:$id}){clientMutationId}}"
    rc, out_text, err_text = await _run_gh(
        root,
        "api",
        "graphql",
        "-f",
        f"id={clean_id}",
        "-f",
        f"query={mutation}",
        timeout=25,
        host=repo_host,
    )
    if rc:
        raise GitHubCommandError(err_text or out_text or f"丢弃 PR #{number} 待提交审查失败。")
    parsed = _parse_json_output(out_text)
    if isinstance(parsed, dict) and parsed.get("errors"):
        first = parsed["errors"][0]
        msg = first.get("message") if isinstance(first, dict) else str(first)
        raise GitHubCommandError(msg or f"丢弃 PR #{number} 待提交审查失败。")
    return {"ok": True, "number": number, "pendingReviewId": str(clean_id), "discarded": True}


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


def gitlab_command_env(*, host: str | None = None) -> dict[str, str]:
    env = {
        **sanitized_subprocess_env(),
        "GLAB_NO_PROMPT": "1",
        "NO_COLOR": "1",
        "CLICOLOR": "0",
    }
    clean_host = str(host or "").strip()
    if clean_host:
        env["GITLAB_HOST"] = clean_host
    return env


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


async def _resolve_gitlab_target(
    root: Path | None,
    *,
    target_host: str | None = None,
    target_owner: str | None = None,
    target_repo: str | None = None,
    require_matching_workspace: bool = False,
) -> dict[str, object]:
    """Resolve the authoritative GitLab target project and prevent cross-provider/cross-repo writes."""
    clean_host, clean_owner, clean_repo = _validate_target_identity(
        provider="gitlab",
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
    )
    if clean_owner and clean_repo:
        resolved_host = clean_host or gitlab_host()
        project_path = f"{clean_owner}/{clean_repo}"
        if require_matching_workspace:
            if root is None:
                raise GitHubCommandError("检出 Merge Request 需要有效的本地 GitLab 工作区。")
            ctx = await gitlab_repository_context(root)
            if not ctx.get("is_git_repo") or not ctx.get("eligible"):
                raise GitHubCommandError("当前工作区未关联 GitLab 远程仓库，无法检出该 MR。")
            ws_host = str(ctx.get("host") or "").strip().lower()
            ws_repo = str(ctx.get("repository") or "").strip().lower()
            if ws_host != resolved_host.lower() or ws_repo != project_path.lower():
                raise GitHubCommandError(
                    f"Target GitLab project ({resolved_host}/{project_path}) does not match current workspace ({ws_host}/{ws_repo}).",
                    code="target_mismatch",
                )
        return {
            "host": resolved_host,
            "owner": clean_owner,
            "repo": clean_repo,
            "repository": project_path,
            "encoded_project": quote(project_path, safe=""),
            "repo_ref": f"{resolved_host}/{project_path}",
            "explicit": True,
        }

    if root is None:
        raise GitHubCommandError("当前工作区未关联 GitLab 远程仓库。")
    ctx = await gitlab_repository_context(root)
    if not ctx.get("is_git_repo") or not ctx.get("eligible") or not ctx.get("repository"):
        raise GitHubCommandError("当前工作区未关联 GitLab 远程仓库。")
    resolved_host = str(ctx.get("host") or gitlab_host()).strip().lower()
    project_path = str(ctx.get("repository") or "").strip()
    if clean_host and clean_host != resolved_host:
        raise GitHubCommandError(
            f"Target GitLab host ({clean_host}) does not match current workspace host ({resolved_host}).",
            code="target_mismatch",
        )
    owner, _, repo_name = project_path.rpartition("/")
    return {
        "host": resolved_host,
        "owner": owner,
        "repo": repo_name or project_path,
        "repository": project_path,
        "encoded_project": quote(project_path, safe=""),
        "repo_ref": f"{resolved_host}/{project_path}",
        "explicit": False,
    }


async def _run_glab(
    root: Path | None,
    *args: str,
    timeout: float = 25,
    stdin_bytes: bytes | None = None,
    host: str | None = None,
) -> tuple[int, str, str]:
    command = gitlab_cli_command()
    if command is None:
        raise GitHubCommandError("GitLab CLI (glab) 尚未安装或未配置。")
    process = await spawn_exec(
        command,
        *args,
        cwd=str(root) if root is not None else None,
        env=gitlab_command_env(host=host),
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


def _normalize_gitlab_discussions(raw_discussions: list[dict]) -> list[dict]:
    """Normalize GitLab MR discussions API items into unified comments with replies and diff positions."""
    items: list[dict] = []
    for disc in raw_discussions:
        if not isinstance(disc, dict):
            continue
        discussion_id = str(disc.get("id") or "").strip()
        raw_notes = disc.get("notes") if isinstance(disc.get("notes"), list) else []
        user_notes = [n for n in raw_notes if isinstance(n, dict) and not n.get("system")]
        if not user_notes:
            continue
        first = user_notes[0]
        position = first.get("position") if isinstance(first.get("position"), dict) else {}
        new_line = position.get("new_line")
        old_line = position.get("old_line")
        line_num = new_line if isinstance(new_line, int) and new_line >= 1 else (
            old_line if isinstance(old_line, int) and old_line >= 1 else None
        )
        side = "RIGHT" if isinstance(new_line, int) and new_line >= 1 else (
            "LEFT" if isinstance(old_line, int) and old_line >= 1 else None
        )
        path_val = str(position.get("new_path") or position.get("old_path") or "").strip() or None
        comment_entry: dict = {
            "id": str(first.get("id") or f"gl-disc-{discussion_id}"),
            "databaseId": str(first.get("id") or ""),
            "discussionId": discussion_id or None,
            "author": _normalize_pr_author(first.get("author")),
            "body": str(first.get("body") or ""),
            "createdAt": str(first.get("created_at") or first.get("createdAt") or ""),
            "source": "gitlab",
            "commentType": "discussion" if discussion_id else "issue",
            "replies": [],
        }
        if first.get("updated_at"):
            comment_entry["updatedAt"] = str(first["updated_at"])
        if path_val:
            comment_entry["path"] = path_val
        if line_num is not None:
            comment_entry["line"] = line_num
        if side:
            comment_entry["side"] = side
        if "resolved" in first:
            comment_entry["resolved"] = bool(first["resolved"])
        for reply in user_notes[1:]:
            comment_entry["replies"].append({
                "id": str(reply.get("id") or ""),
                "databaseId": str(reply.get("id") or ""),
                "discussionId": discussion_id or None,
                "author": _normalize_pr_author(reply.get("author")),
                "body": str(reply.get("body") or ""),
                "createdAt": str(reply.get("created_at") or reply.get("createdAt") or ""),
                "source": "gitlab",
            })
        items.append(comment_entry)
    return items


def _normalize_gitlab_mr(raw: dict, *, include_detail: bool = False) -> dict:
    raw_state = str(raw.get("state") or "opened").strip().lower()
    mapped_state = {"opened": "OPEN", "closed": "CLOSED", "merged": "MERGED"}.get(raw_state, raw_state.upper())
    author = raw.get("author") if isinstance(raw.get("author"), dict) else {}
    author_obj: dict = {
        "login": str(author.get("username") or author.get("login") or ""),
        "name": str(author.get("name") or author.get("username") or ""),
    }
    author_avatar = str(author.get("avatar_url") or author.get("avatarUrl") or "").strip()
    if author_avatar:
        author_obj["avatar_url"] = author_avatar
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
    reviewers = _normalize_gitlab_reviewer_entries(raw)
    head_pipeline = raw.get("head_pipeline") if isinstance(raw.get("head_pipeline"), dict) else None
    ci_status, status_rollup = _normalize_gitlab_ci_status(head_pipeline)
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
        "requested_reviewers": reviewers,
        "reviewers": reviewers,
        "ci_status": ci_status,
        "status_rollup": status_rollup,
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
                "databaseId": str(note.get("id") or ""),
                "author": _normalize_pr_author(note.get("author")),
                "body": str(note.get("body") or ""),
                "createdAt": str(note.get("created_at") or note.get("createdAt") or ""),
                "source": "gitlab",
                "commentType": "issue",
                "replies": [],
            }
            if note.get("updated_at"):
                comment_entry["updatedAt"] = str(note["updated_at"])
            if "resolved" in note:
                comment_entry["resolved"] = bool(note["resolved"])
            comments.append(comment_entry)
    auto_merge = (
        {"enabled": True, "mergeMethod": "squash" if raw.get("squash") else "merge"}
        if raw.get("merge_when_pipeline_succeeds") or raw.get("auto_merge_enabled")
        else None
    )
    head_pipeline = raw.get("head_pipeline") if isinstance(raw.get("head_pipeline"), dict) else None
    checks: list[dict] = []
    if head_pipeline:
        pipe_status = str(head_pipeline.get("status") or "").upper()
        conclusion = (
            "FAILURE" if pipe_status in {"FAILED", "CANCELED"}
            else "SUCCESS" if pipe_status == "SUCCESS"
            else ""
        )
        checks.append({
            "name": f"Pipeline #{head_pipeline.get('id') or ''}".strip(),
            "status": "COMPLETED" if conclusion else pipe_status or "IN_PROGRESS",
            "conclusion": conclusion,
            "startedAt": str(head_pipeline.get("started_at") or head_pipeline.get("created_at") or ""),
            "detailsUrl": str(head_pipeline.get("web_url") or ""),
        })
    item.update({
        "body": str(raw.get("description") or ""),
        "createdAt": str(raw.get("created_at") or ""),
        "headRefOid": head_sha,
        "diffRefs": {
            "baseSha": str(diff_refs.get("base_sha") or ""),
            "startSha": str(diff_refs.get("start_sha") or ""),
            "headSha": head_sha,
        },
        "mergeStateStatus": merge_status or "UNKNOWN",
        "autoMergeRequest": auto_merge,
        "labels": labels,
        "reviewRequests": review_requests,
        "reviews": [],
        "comments": comments,
        "files": [],
        "statusCheckRollup": checks,
        "allowMergeCommit": True,
        "allowSquashMerge": True,
        "allowRebaseMerge": True,
        "verifiedRemote": True,
    })
    return item


async def _fetch_gitlab_mr_head_refs(
    root: Path | None,
    number: int,
    *,
    encoded_project: str,
    host: str,
) -> dict[str, str]:
    rc, out_text, err_text = await _run_glab(
        root,
        "api",
        f"projects/{encoded_project}/merge_requests/{number}",
        timeout=15,
        host=host,
    )
    if rc:
        raise GitHubCommandError(err_text or out_text or f"读取 MR !{number} Head SHA 失败。")
    parsed = _parse_json_output(out_text)
    if not isinstance(parsed, dict):
        sha = _extract_head_sha_from_output(out_text)
        if not sha:
            raise GitHubCommandError(f"MR !{number} 缺少 head commit SHA，无法完成版本校验。")
        return {"head_sha": sha, "base_sha": "", "start_sha": ""}
    diff_refs = parsed.get("diff_refs") if isinstance(parsed.get("diff_refs"), dict) else {}
    head_sha = str(parsed.get("sha") or diff_refs.get("head_sha") or "").strip()
    if not head_sha:
        raise GitHubCommandError(f"MR !{number} 缺少 head commit SHA，无法完成版本校验。")
    return {
        "head_sha": head_sha,
        "base_sha": str(diff_refs.get("base_sha") or "").strip(),
        "start_sha": str(diff_refs.get("start_sha") or "").strip(),
    }


async def list_gitlab_merge_requests(
    root: Path | None,
    *,
    state: str = "open",
    limit: int = 30,
    target_host: str | None = None,
    target_owner: str | None = None,
    target_repo: str | None = None,
) -> dict:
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
            "viewer_login": None,
            "items": [],
            "message": "GitLab CLI (glab) 尚未安装或未配置。",
        }

    clean_host, clean_owner, clean_repo = _validate_target_identity(
        provider="gitlab",
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
    )
    mr_host: str | None = None
    repo_ref: str | None = None
    if clean_owner and clean_repo:
        mr_host = clean_host or gitlab_host()
        repo_ref = f"{mr_host}/{clean_owner}/{clean_repo}"
    else:
        if root is None:
            return {
                "available": True,
                "eligible": False,
                "authenticated": False,
                "provider": "gitlab",
                "viewer_login": None,
                "items": [],
                "message": "当前工作区未关联 GitLab 远程仓库。",
            }
        ctx = await gitlab_repository_context(root)
        if not ctx.get("is_git_repo") or not ctx.get("eligible"):
            return {
                "available": True,
                "eligible": False,
                "authenticated": False,
                "provider": "gitlab",
                "viewer_login": None,
                "items": [],
                "message": "当前工作区未关联 GitLab 远程仓库。",
            }
        mr_host = str(ctx.get("host") or "") or None
        if clean_host and mr_host and clean_host != mr_host.lower():
            return {
                "available": True,
                "eligible": False,
                "authenticated": False,
                "provider": "gitlab",
                "viewer_login": None,
                "items": [],
                "message": f"当前工作区 GitLab 主机（{mr_host}）与目标主机（{clean_host}）不匹配。",
            }

    args = ["mr", "list", "-F", "json", "--per-page", str(bounded_limit)]
    if normalized_state == "closed":
        args.append("--closed")
    elif normalized_state == "merged":
        args.append("--merged")
    elif normalized_state == "all":
        args.append("--all")
    if repo_ref:
        args.extend(["-R", repo_ref])
    (rc, out_text, err_text), viewer_login = await asyncio.gather(
        _run_glab(root, *args, timeout=20, host=mr_host),
        _resolve_gitlab_viewer_login(root, host=mr_host),
    )
    if rc:
        detail = err_text or out_text or "读取 Merge Request 列表失败。"
        lowered = detail.lower()
        authenticated = not any(tok in lowered for tok in ("auth", "login", "token", "401", "unauthorized"))
        return {
            "available": True,
            "eligible": True,
            "authenticated": authenticated,
            "provider": "gitlab",
            "viewer_login": viewer_login if authenticated else None,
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
        "viewer_login": viewer_login,
        "items": items,
        "message": "",
    }


async def get_gitlab_merge_request_detail(
    root: Path | None,
    number: int,
    *,
    target_host: str | None = None,
    target_owner: str | None = None,
    target_repo: str | None = None,
) -> dict:
    """Fetch full GitLab merge request detail, diff files, and discussions bound to the target project."""
    _validate_pr_number(number)
    target = await _resolve_gitlab_target(
        root,
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
    )
    mr_host = str(target["host"])
    encoded_project = str(target["encoded_project"])
    repo_ref = str(target["repo_ref"])

    args = ["mr", "view", str(number), "-F", "json", "--comments"]
    if target["explicit"]:
        args.extend(["-R", repo_ref])
    rc, out_text, err_text = await _run_glab(root, *args, timeout=20, host=mr_host)
    if rc:
        # Fallback to direct GitLab REST API when `glab mr view` cannot resolve remote project from non-GitLab cwd.
        rc_api, api_out, api_err = await _run_glab(
            root,
            "api",
            f"projects/{encoded_project}/merge_requests/{number}",
            timeout=20,
            host=mr_host,
        )
        if rc_api:
            raise GitHubCommandError(err_text or api_err or out_text or f"读取 MR !{number} 详情失败。")
        out_text = api_out
    try:
        payload = json.loads(out_text or "{}")
    except json.JSONDecodeError as exc:
        raise GitHubCommandError("GitLab returned unreadable merge request detail") from exc
    if not isinstance(payload, dict):
        raise GitHubCommandError("GitLab returned an invalid merge request detail")
    detail = _normalize_gitlab_mr(payload, include_detail=True)
    detail["host"] = mr_host
    if target["owner"]:
        detail["owner"] = str(target["owner"])
    if target["repo"]:
        detail["repo"] = str(target["repo"])

    # Enrich with diff patches
    try:
        rc_diffs, diffs_out, _ = await _run_glab(
            root,
            "api",
            f"projects/{encoded_project}/merge_requests/{number}/diffs?per_page=100",
            timeout=15,
            host=mr_host,
        )
        if rc_diffs == 0 and diffs_out:
            raw_diffs = _parse_json_output(diffs_out)
            if isinstance(raw_diffs, list):
                files: list[dict] = []
                for entry in raw_diffs:
                    if not isinstance(entry, dict):
                        continue
                    path_val = str(entry.get("new_path") or entry.get("old_path") or "").strip()
                    if not path_val:
                        continue
                    patch = str(entry.get("diff") or "")
                    additions = sum(1 for ln in patch.splitlines() if ln.startswith("+") and not ln.startswith("+++"))
                    deletions = sum(1 for ln in patch.splitlines() if ln.startswith("-") and not ln.startswith("---"))
                    files.append({
                        "path": path_val,
                        **({"previousPath": str(entry["old_path"])} if entry.get("old_path") and entry.get("old_path") != path_val else {}),
                        "additions": additions,
                        "deletions": deletions,
                        **({"patch": patch} if patch else {}),
                    })
                detail["files"] = files
    except Exception:
        pass

    # Enrich with discussions (threaded comments & diff anchors)
    try:
        rc_disc, disc_out, _ = await _run_glab(
            root,
            "api",
            f"projects/{encoded_project}/merge_requests/{number}/discussions?per_page=100",
            timeout=15,
            host=mr_host,
        )
        if rc_disc == 0 and disc_out:
            raw_discussions = _parse_json_output(disc_out)
            if isinstance(raw_discussions, list):
                detail["comments"] = _normalize_gitlab_discussions(raw_discussions)
    except Exception:
        pass

    return detail


async def checkout_gitlab_merge_request(
    root: Path,
    number: int,
    *,
    target_host: str | None = None,
    target_owner: str | None = None,
    target_repo: str | None = None,
) -> dict:
    """Check out a GitLab merge request locally via `glab mr checkout` after verifying workspace identity."""
    _validate_pr_number(number)
    target = await _resolve_gitlab_target(
        root,
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
        require_matching_workspace=True,
    )
    rc, out_text, err_text = await _run_glab(root, "mr", "checkout", str(number), timeout=30, host=str(target["host"]))
    if rc:
        raise GitHubCommandError(err_text or out_text or f"检出 MR !{number} 失败。")
    return {"ok": True, "provider": "gitlab", "number": number, "output": out_text or err_text}


async def post_gitlab_merge_request_comment(
    root: Path | None,
    number: int,
    *,
    body: str,
    path: str | None = None,
    line: int | None = None,
    side: str | None = None,
    head_sha: str | None = None,
    in_reply_to: str | None = None,
    discussion_id: str | None = None,
    target_host: str | None = None,
    target_owner: str | None = None,
    target_repo: str | None = None,
) -> dict:
    """Post a note, threaded reply, or inline diff discussion on a GitLab merge request."""
    _validate_pr_number(number)
    clean_body = _validate_clean_text(body, field_name="body", required=True)
    target = await _resolve_gitlab_target(
        root,
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
    )
    mr_host = str(target["host"])
    encoded_project = str(target["encoded_project"])
    clean_disc = str(discussion_id or "").strip()
    clean_path = str(path or "").strip()

    if clean_disc:
        if not _COMMENT_ID_RE.match(clean_disc):
            raise ValueError(f"Invalid GitLab discussion id: {discussion_id!r}")
        rc, out_text, err_text = await _run_glab(
            root,
            "api",
            f"projects/{encoded_project}/merge_requests/{number}/discussions/{clean_disc}/notes",
            "--method",
            "POST",
            "-H",
            "Content-Type: application/json",
            "--input",
            "-",
            stdin_bytes=json.dumps({"body": clean_body}).encode("utf-8"),
            timeout=25,
            host=mr_host,
        )
        if rc:
            raise GitHubCommandError(err_text or out_text or f"回复 MR !{number} 讨论失败。")
        parsed = _parse_json_output(out_text)
        note_id = str(parsed.get("id") or "") if isinstance(parsed, dict) else ""
        return {
            "ok": True,
            "provider": "gitlab",
            "number": number,
            "discussionId": clean_disc,
            "inReplyTo": str(in_reply_to or clean_disc),
            **({"id": note_id, "databaseId": note_id} if note_id else {}),
            "author": _normalize_pr_author(parsed.get("author") if isinstance(parsed, dict) else "you"),
            "body": clean_body,
            "createdAt": str(parsed.get("created_at") or "") if isinstance(parsed, dict) else "",
            "output": out_text or err_text,
        }

    if clean_path:
        clean_sha = _validate_head_sha(head_sha)
        refs = await _fetch_gitlab_mr_head_refs(root, number, encoded_project=encoded_project, host=mr_host)
        effective_sha = _assert_head_sha_matches(clean_sha, refs["head_sha"], entity_label="Merge request")
        position: dict = {
            "position_type": "text",
            "head_sha": effective_sha,
            "base_sha": refs["base_sha"] or effective_sha,
            "start_sha": refs["start_sha"] or refs["base_sha"] or effective_sha,
            "new_path": clean_path,
            "old_path": clean_path,
        }
        if line is not None:
            if isinstance(line, bool) or not isinstance(line, int) or line < 1:
                raise ValueError("Inline comment line must be a positive integer")
            clean_side = _validate_diff_side(side)
            if clean_side == "LEFT":
                position["old_line"] = line
            else:
                position["new_line"] = line
        rc, out_text, err_text = await _run_glab(
            root,
            "api",
            f"projects/{encoded_project}/merge_requests/{number}/discussions",
            "--method",
            "POST",
            "-H",
            "Content-Type: application/json",
            "--input",
            "-",
            stdin_bytes=json.dumps({"body": clean_body, "position": position}).encode("utf-8"),
            timeout=25,
            host=mr_host,
        )
        if rc:
            raise GitHubCommandError(err_text or out_text or f"发表 MR !{number} 行内讨论失败。")
        parsed = _parse_json_output(out_text)
        disc_id = str(parsed.get("id") or "") if isinstance(parsed, dict) else ""
        first_note = (parsed.get("notes") or [None])[0] if isinstance(parsed, dict) and isinstance(parsed.get("notes"), list) else None
        note_id = str(first_note.get("id") or "") if isinstance(first_note, dict) else ""
        return {
            "ok": True,
            "provider": "gitlab",
            "number": number,
            **({"id": note_id or disc_id, "databaseId": note_id} if (note_id or disc_id) else {}),
            **({"discussionId": disc_id} if disc_id else {}),
            "path": clean_path,
            **({"line": line, "side": _validate_diff_side(side)} if line is not None else {}),
            "body": clean_body,
            "output": out_text or err_text,
        }

    rc, out_text, err_text = await _run_glab(
        root,
        "api",
        f"projects/{encoded_project}/merge_requests/{number}/notes",
        "--method",
        "POST",
        "-H",
        "Content-Type: application/json",
        "--input",
        "-",
        stdin_bytes=json.dumps({"body": clean_body}).encode("utf-8"),
        timeout=25,
        host=mr_host,
    )
    if rc:
        raise GitHubCommandError(err_text or out_text or f"发表 MR !{number} 评论失败。")
    parsed = _parse_json_output(out_text)
    note_id = str(parsed.get("id") or "") if isinstance(parsed, dict) else ""
    return {
        "ok": True,
        "provider": "gitlab",
        "number": number,
        **({"id": note_id, "databaseId": note_id} if note_id else {}),
        "author": _normalize_pr_author(parsed.get("author") if isinstance(parsed, dict) else "you"),
        "body": clean_body,
        "createdAt": str(parsed.get("created_at") or "") if isinstance(parsed, dict) else "",
        "output": out_text or err_text,
    }


async def update_gitlab_merge_request_comment(
    root: Path | None,
    number: int,
    comment_id: str,
    *,
    body: str,
    discussion_id: str | None = None,
    target_host: str | None = None,
    target_owner: str | None = None,
    target_repo: str | None = None,
) -> dict:
    """Edit an existing note on a GitLab merge request."""
    _validate_pr_number(number)
    clean_id = _validate_comment_id(comment_id)
    clean_body = _validate_clean_text(body, field_name="body", required=True)
    target = await _resolve_gitlab_target(
        root,
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
    )
    mr_host = str(target["host"])
    encoded_project = str(target["encoded_project"])
    clean_disc = str(discussion_id or "").strip()
    if clean_disc and not _COMMENT_ID_RE.match(clean_disc):
        raise ValueError(f"Invalid GitLab discussion id: {discussion_id!r}")
    endpoint = (
        f"projects/{encoded_project}/merge_requests/{number}/discussions/{clean_disc}/notes/{clean_id}"
        if clean_disc
        else f"projects/{encoded_project}/merge_requests/{number}/notes/{clean_id}"
    )
    rc, out_text, err_text = await _run_glab(
        root,
        "api",
        endpoint,
        "--method",
        "PUT",
        "-H",
        "Content-Type: application/json",
        "--input",
        "-",
        stdin_bytes=json.dumps({"body": clean_body}).encode("utf-8"),
        timeout=25,
        host=mr_host,
    )
    if rc:
        raise GitHubCommandError(err_text or out_text or f"编辑 MR !{number} 评论失败。")
    return {"ok": True, "provider": "gitlab", "number": number, "comment_id": clean_id, "body": clean_body, "output": out_text or err_text}


async def delete_gitlab_merge_request_comment(
    root: Path | None,
    number: int,
    comment_id: str,
    *,
    discussion_id: str | None = None,
    target_host: str | None = None,
    target_owner: str | None = None,
    target_repo: str | None = None,
) -> dict:
    """Delete an existing note on a GitLab merge request."""
    _validate_pr_number(number)
    clean_id = _validate_comment_id(comment_id)
    target = await _resolve_gitlab_target(
        root,
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
    )
    mr_host = str(target["host"])
    encoded_project = str(target["encoded_project"])
    clean_disc = str(discussion_id or "").strip()
    if clean_disc and not _COMMENT_ID_RE.match(clean_disc):
        raise ValueError(f"Invalid GitLab discussion id: {discussion_id!r}")
    endpoint = (
        f"projects/{encoded_project}/merge_requests/{number}/discussions/{clean_disc}/notes/{clean_id}"
        if clean_disc
        else f"projects/{encoded_project}/merge_requests/{number}/notes/{clean_id}"
    )
    rc, out_text, err_text = await _run_glab(
        root,
        "api",
        endpoint,
        "--method",
        "DELETE",
        timeout=25,
        host=mr_host,
    )
    if rc:
        raise GitHubCommandError(err_text or out_text or f"Could not delete comment {clean_id} on MR !{number}.")
    return {"ok": True, "provider": "gitlab", "number": number, "comment_id": clean_id, "deleted": True}


async def resolve_gitlab_merge_request_thread(
    root: Path | None,
    number: int,
    discussion_id: str,
    *,
    resolved: bool = True,
    target_host: str | None = None,
    target_owner: str | None = None,
    target_repo: str | None = None,
) -> dict:
    """Resolve or unresolve a GitLab MR discussion thread."""
    _validate_pr_number(number)
    clean_disc = _validate_comment_id(discussion_id)
    target = await _resolve_gitlab_target(
        root,
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
    )
    mr_host = str(target["host"])
    encoded_project = str(target["encoded_project"])
    rc, out_text, err_text = await _run_glab(
        root,
        "api",
        f"projects/{encoded_project}/merge_requests/{number}/discussions/{clean_disc}",
        "--method",
        "PUT",
        "-H",
        "Content-Type: application/json",
        "--input",
        "-",
        stdin_bytes=json.dumps({"resolved": bool(resolved)}).encode("utf-8"),
        timeout=25,
        host=mr_host,
    )
    if rc:
        raise GitHubCommandError(err_text or out_text or f"更新 MR !{number} 讨论状态失败。")
    return {"ok": True, "provider": "gitlab", "number": number, "comment_id": clean_disc, "resolved": bool(resolved)}


async def merge_gitlab_merge_request(
    root: Path | None,
    number: int,
    *,
    method: str = "merge",
    auto_merge: bool = False,
    head_sha: str | None = None,
    commit_title: str | None = None,
    target_host: str | None = None,
    target_owner: str | None = None,
    target_repo: str | None = None,
) -> dict:
    """Merge a GitLab merge request via GitLab REST API (with sha guard) or `glab mr merge`."""
    _validate_pr_number(number)
    normalized_method = str(method or "merge").strip().lower()
    if normalized_method not in {"merge", "squash", "rebase"}:
        raise ValueError("Merge method must be one of: merge, squash, rebase")
    clean_sha = _validate_head_sha(head_sha)
    target = await _resolve_gitlab_target(
        root,
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
    )
    mr_host = str(target["host"])
    encoded_project = str(target["encoded_project"])

    if clean_sha:
        refs = await _fetch_gitlab_mr_head_refs(root, number, encoded_project=encoded_project, host=mr_host)
        _assert_head_sha_matches(clean_sha, refs["head_sha"], entity_label="Merge request")

    payload: dict = {}
    if normalized_method == "squash":
        payload["squash"] = True
    if auto_merge:
        payload["merge_when_pipeline_succeeds"] = True
    if clean_sha:
        payload["sha"] = clean_sha
    if commit_title is not None and str(commit_title).strip():
        clean_title = _validate_clean_text(commit_title, field_name="commit_title", required=True, max_length=512).strip()
        payload["merge_commit_message"] = clean_title
    rc, out_text, err_text = await _run_glab(
        root,
        "api",
        f"projects/{encoded_project}/merge_requests/{number}/merge",
        "--method",
        "PUT",
        "-H",
        "Content-Type: application/json",
        "--input",
        "-",
        stdin_bytes=json.dumps(payload).encode("utf-8"),
        timeout=30,
        host=mr_host,
    )
    if rc:
        raise GitHubCommandError(err_text or out_text or f"合并 MR !{number} 失败。")
    return {"ok": True, "provider": "gitlab", "number": number, "method": normalized_method, "output": out_text or err_text}


async def set_gitlab_merge_request_auto_merge(
    root: Path | None,
    number: int,
    *,
    enabled: bool,
    method: str = "merge",
    head_sha: str | None = None,
    target_host: str | None = None,
    target_owner: str | None = None,
    target_repo: str | None = None,
) -> dict:
    """Enable or disable GitLab merge-when-pipeline-succeeds (auto-merge)."""
    _validate_pr_number(number)
    target = await _resolve_gitlab_target(
        root,
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
    )
    mr_host = str(target["host"])
    encoded_project = str(target["encoded_project"])
    if enabled:
        return await merge_gitlab_merge_request(
            root,
            number,
            method=method,
            auto_merge=True,
            head_sha=head_sha,
            target_host=target_host,
            target_owner=target_owner,
            target_repo=target_repo,
        )
    rc, out_text, err_text = await _run_glab(
        root,
        "api",
        f"projects/{encoded_project}/merge_requests/{number}/cancel_merge_when_pipeline_succeeds",
        "--method",
        "POST",
        timeout=25,
        host=mr_host,
    )
    if rc:
        raise GitHubCommandError(err_text or out_text or f"取消 MR !{number} 自动合并失败。")
    return {"ok": True, "provider": "gitlab", "number": number, "enabled": False, "method": method, "output": out_text or err_text}


async def submit_gitlab_merge_request_review(
    root: Path | None,
    number: int,
    *,
    event: str,
    body: str = "",
    head_sha: str | None = None,
    comments: list[dict] | None = None,
    publish_draft_notes: bool = False,
    target_host: str | None = None,
    target_owner: str | None = None,
    target_repo: str | None = None,
) -> dict:
    """Submit a GitLab MR review (approve/request changes/comment) bound to head SHA."""
    _validate_pr_number(number)
    normalized_event = str(event or "").strip().upper()
    if normalized_event not in {"APPROVE", "REQUEST_CHANGES", "COMMENT"}:
        raise ValueError("Review event must be one of: APPROVE, REQUEST_CHANGES, COMMENT")
    clean_body = _validate_clean_text(body, field_name="body")
    clean_sha = _validate_head_sha(head_sha)
    target = await _resolve_gitlab_target(
        root,
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
    )
    mr_host = str(target["host"])
    encoded_project = str(target["encoded_project"])

    refs = await _fetch_gitlab_mr_head_refs(root, number, encoded_project=encoded_project, host=mr_host)
    effective_sha = _assert_head_sha_matches(clean_sha, refs["head_sha"], entity_label="Merge request")

    if publish_draft_notes:
        rc_pub, pub_out, pub_err = await _run_glab(
            root,
            "api",
            f"projects/{encoded_project}/merge_requests/{number}/draft_notes/bulk_publish",
            "--method",
            "POST",
            timeout=25,
            host=mr_host,
        )
        if rc_pub:
            raise GitHubCommandError(pub_err or pub_out or f"发布 MR !{number} 待提交草稿评论失败。")

    for item in comments or []:
        if not isinstance(item, dict):
            raise ValueError("Review comments must be objects")
        c_body = _validate_clean_text(str(item.get("body") or ""), field_name="comment.body", required=True)
        c_path = str(item.get("path") or "").strip() or None
        c_line = item.get("line") if isinstance(item.get("line"), int) and not isinstance(item.get("line"), bool) else None
        c_side = item.get("side")
        await post_gitlab_merge_request_comment(
            root,
            number,
            body=c_body,
            path=c_path,
            line=c_line,
            side=c_side,
            head_sha=effective_sha,
            target_host=target_host,
            target_owner=target_owner,
            target_repo=target_repo,
        )

    if clean_body.strip():
        note_prefix = "[Changes Requested] " if normalized_event == "REQUEST_CHANGES" else ""
        await post_gitlab_merge_request_comment(
            root,
            number,
            body=f"{note_prefix}{clean_body.strip()}",
            target_host=target_host,
            target_owner=target_owner,
            target_repo=target_repo,
        )

    if normalized_event == "APPROVE":
        rc_app, app_out, app_err = await _run_glab(
            root,
            "api",
            f"projects/{encoded_project}/merge_requests/{number}/approve",
            "--method",
            "POST",
            "-H",
            "Content-Type: application/json",
            "--input",
            "-",
            stdin_bytes=json.dumps({"sha": effective_sha}).encode("utf-8"),
            timeout=25,
            host=mr_host,
        )
        if rc_app:
            raise GitHubCommandError(app_err or app_out or f"批准 MR !{number} 失败。")

    return {
        "ok": True,
        "provider": "gitlab",
        "number": number,
        "event": normalized_event,
        "commit_id": effective_sha,
    }


async def update_gitlab_merge_request_state(
    root: Path | None,
    number: int,
    *,
    action: str,
    target_host: str | None = None,
    target_owner: str | None = None,
    target_repo: str | None = None,
) -> dict:
    """Transition a GitLab merge request between draft/ready/closed/open states."""
    _validate_pr_number(number)
    normalized = str(action or "").strip().lower()
    if normalized not in {"ready", "draft", "close", "reopen"}:
        raise ValueError("Action must be one of: ready, draft, close, reopen")
    target = await _resolve_gitlab_target(
        root,
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
    )
    mr_host = str(target["host"])
    encoded_project = str(target["encoded_project"])
    if normalized in {"close", "reopen"}:
        payload = {"state_event": "close" if normalized == "close" else "reopen"}
        rc, out_text, err_text = await _run_glab(
            root,
            "api",
            f"projects/{encoded_project}/merge_requests/{number}",
            "--method",
            "PUT",
            "-H",
            "Content-Type: application/json",
            "--input",
            "-",
            stdin_bytes=json.dumps(payload).encode("utf-8"),
            timeout=25,
            host=mr_host,
        )
    else:
        args = ["mr", "update", str(number), "--ready" if normalized == "ready" else "--draft"]
        if target["explicit"]:
            args.extend(["-R", str(target["repo_ref"])])
        rc, out_text, err_text = await _run_glab(root, *args, timeout=25, host=mr_host)
    if rc:
        raise GitHubCommandError(err_text or out_text or f"更新 MR !{number} 状态失败。")
    return {"ok": True, "provider": "gitlab", "number": number, "action": normalized, "output": out_text or err_text}


async def update_gitlab_merge_request_description(
    root: Path | None,
    number: int,
    *,
    body: str,
    title: str | None = None,
    target_host: str | None = None,
    target_owner: str | None = None,
    target_repo: str | None = None,
) -> dict:
    """Update a GitLab merge request's description (and optionally title)."""
    _validate_pr_number(number)
    clean_body = _validate_clean_text(body, field_name="body")
    target = await _resolve_gitlab_target(
        root,
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
    )
    payload: dict = {"description": clean_body}
    if title is not None and str(title).strip():
        payload["title"] = _validate_clean_text(title, field_name="title", required=True, max_length=512).strip()
    rc, out_text, err_text = await _run_glab(
        root,
        "api",
        f"projects/{target['encoded_project']}/merge_requests/{number}",
        "--method",
        "PUT",
        "-H",
        "Content-Type: application/json",
        "--input",
        "-",
        stdin_bytes=json.dumps(payload).encode("utf-8"),
        timeout=25,
        host=str(target["host"]),
    )
    if rc:
        raise GitHubCommandError(err_text or out_text or f"更新 MR !{number} 描述失败。")
    return {"ok": True, "provider": "gitlab", "number": number, "output": out_text or err_text}


async def update_gitlab_merge_request_labels(
    root: Path | None,
    number: int,
    *,
    add: list[str] | None = None,
    remove: list[str] | None = None,
    target_host: str | None = None,
    target_owner: str | None = None,
    target_repo: str | None = None,
) -> dict:
    """Add or remove labels on a GitLab merge request."""
    _validate_pr_number(number)
    clean_add = [_validate_clean_text(x, field_name="label", required=True, max_length=100).strip() for x in (add or [])]
    clean_remove = [_validate_clean_text(x, field_name="label", required=True, max_length=100).strip() for x in (remove or [])]
    if not clean_add and not clean_remove:
        raise ValueError("At least one label to add or remove is required")
    target = await _resolve_gitlab_target(
        root,
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
    )
    payload: dict = {}
    if clean_add:
        payload["add_labels"] = ",".join(clean_add)
    if clean_remove:
        payload["remove_labels"] = ",".join(clean_remove)
    rc, out_text, err_text = await _run_glab(
        root,
        "api",
        f"projects/{target['encoded_project']}/merge_requests/{number}",
        "--method",
        "PUT",
        "-H",
        "Content-Type: application/json",
        "--input",
        "-",
        stdin_bytes=json.dumps(payload).encode("utf-8"),
        timeout=25,
        host=str(target["host"]),
    )
    if rc:
        raise GitHubCommandError(err_text or out_text or f"更新 MR !{number} 标签失败。")
    return {"ok": True, "provider": "gitlab", "number": number, "added": clean_add, "removed": clean_remove, "output": out_text or err_text}


async def update_gitlab_merge_request_reviewers(
    root: Path | None,
    number: int,
    *,
    add: list[str] | None = None,
    remove: list[str] | None = None,
    target_host: str | None = None,
    target_owner: str | None = None,
    target_repo: str | None = None,
) -> dict:
    """Add or remove reviewers on a GitLab merge request via `glab mr update`."""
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
    target = await _resolve_gitlab_target(
        root,
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
    )
    args = ["mr", "update", str(number)]
    for handle in clean_add:
        args.extend(["--reviewer", handle])
    for handle in clean_remove:
        args.extend(["--reviewer", f"-{handle}"])
    if target["explicit"]:
        args.extend(["-R", str(target["repo_ref"])])
    rc, out_text, err_text = await _run_glab(root, *args, timeout=25, host=str(target["host"]))
    if rc:
        raise GitHubCommandError(err_text or out_text or f"更新 MR !{number} 审阅人失败。")
    return {"ok": True, "provider": "gitlab", "number": number, "added": clean_add, "removed": clean_remove, "output": out_text or err_text}


async def get_gitlab_merge_request_pending_review(
    root: Path | None,
    number: int,
    *,
    target_host: str | None = None,
    target_owner: str | None = None,
    target_repo: str | None = None,
) -> dict:
    """List remote GitLab Draft Notes (pending review comments) for a merge request."""
    _validate_pr_number(number)
    target = await _resolve_gitlab_target(
        root,
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
    )
    rc, out_text, err_text = await _run_glab(
        root,
        "api",
        f"projects/{target['encoded_project']}/merge_requests/{number}/draft_notes",
        timeout=15,
        host=str(target["host"]),
    )
    if rc:
        raise GitHubCommandError(err_text or out_text or f"读取 MR !{number} 待提交草稿失败。")
    raw_notes = _parse_json_output(out_text)
    comments: list[dict] = []
    if isinstance(raw_notes, list):
        for idx, note in enumerate(raw_notes):
            if not isinstance(note, dict):
                continue
            position = note.get("position") if isinstance(note.get("position"), dict) else {}
            new_line = position.get("new_line")
            old_line = position.get("old_line")
            line_num = new_line if isinstance(new_line, int) and new_line >= 1 else (
                old_line if isinstance(old_line, int) and old_line >= 1 else None
            )
            side = "RIGHT" if isinstance(new_line, int) and new_line >= 1 else (
                "LEFT" if isinstance(old_line, int) and old_line >= 1 else None
            )
            path_val = str(position.get("new_path") or position.get("old_path") or "").strip() or None
            note_id = str(note.get("id") or f"gl-draft-{idx}")
            comments.append({
                "id": note_id,
                "databaseId": note_id,
                "author": _normalize_pr_author(note.get("author") or "you"),
                "body": str(note.get("note") or note.get("body") or ""),
                "createdAt": str(note.get("created_at") or ""),
                **({"path": path_val} if path_val else {}),
                **({"line": line_num} if line_num is not None else {}),
                **({"side": side} if side else {}),
                "source": "gitlab",
                "commentType": "discussion",
                "pending": True,
                "remotePending": True,
                "pendingReviewId": "gitlab-draft-notes",
                "replies": [],
            })
    return {
        "provider": "gitlab",
        "number": number,
        "pendingReviewId": "gitlab-draft-notes" if comments else None,
        "nodeId": None,
        "commitOid": None,
        "body": "",
        "comments": comments,
    }


async def add_gitlab_merge_request_pending_comment(
    root: Path | None,
    number: int,
    *,
    body: str,
    path: str | None = None,
    line: int | None = None,
    side: str | None = None,
    head_sha: str | None = None,
    target_host: str | None = None,
    target_owner: str | None = None,
    target_repo: str | None = None,
) -> dict:
    """Create a remote GitLab Draft Note for pending review persistence."""
    _validate_pr_number(number)
    clean_body = _validate_clean_text(body, field_name="body", required=True)
    target = await _resolve_gitlab_target(
        root,
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
    )
    mr_host = str(target["host"])
    encoded_project = str(target["encoded_project"])
    payload: dict = {"note": clean_body}
    clean_path = str(path or "").strip()
    effective_sha = _validate_head_sha(head_sha)
    if clean_path:
        refs = await _fetch_gitlab_mr_head_refs(root, number, encoded_project=encoded_project, host=mr_host)
        effective_sha = _assert_head_sha_matches(effective_sha, refs["head_sha"], entity_label="Merge request")
        position: dict = {
            "position_type": "text",
            "head_sha": effective_sha,
            "base_sha": refs["base_sha"] or effective_sha,
            "start_sha": refs["start_sha"] or refs["base_sha"] or effective_sha,
            "new_path": clean_path,
            "old_path": clean_path,
        }
        if line is not None:
            if isinstance(line, bool) or not isinstance(line, int) or line < 1:
                raise ValueError("Inline comment line must be a positive integer")
            clean_side = _validate_diff_side(side)
            if clean_side == "LEFT":
                position["old_line"] = line
            else:
                position["new_line"] = line
        payload["position"] = position
    rc, out_text, err_text = await _run_glab(
        root,
        "api",
        f"projects/{encoded_project}/merge_requests/{number}/draft_notes",
        "--method",
        "POST",
        "-H",
        "Content-Type: application/json",
        "--input",
        "-",
        stdin_bytes=json.dumps(payload).encode("utf-8"),
        timeout=25,
        host=mr_host,
    )
    if rc:
        raise GitHubCommandError(err_text or out_text or f"添加 MR !{number} 待提交草稿失败。")
    parsed = _parse_json_output(out_text)
    draft_id = str(parsed.get("id") or f"gl-draft-{number}") if isinstance(parsed, dict) else f"gl-draft-{number}"
    return {
        "ok": True,
        "provider": "gitlab",
        "number": number,
        "pendingReviewId": "gitlab-draft-notes",
        "commitOid": effective_sha,
        "comment": {
            "id": draft_id,
            "databaseId": draft_id,
            "author": _normalize_pr_author(parsed.get("author") if isinstance(parsed, dict) else "you"),
            "body": clean_body,
            "createdAt": str(parsed.get("created_at") or "") if isinstance(parsed, dict) else "",
            **({"path": clean_path} if clean_path else {}),
            **({"line": line, "side": _validate_diff_side(side)} if line is not None else {}),
            "source": "gitlab",
            "commentType": "discussion",
            "pending": True,
            "remotePending": True,
            "pendingReviewId": "gitlab-draft-notes",
            "replies": [],
        },
    }


async def update_gitlab_merge_request_pending_comment(
    root: Path | None,
    number: int,
    comment_id: str,
    *,
    body: str,
    target_host: str | None = None,
    target_owner: str | None = None,
    target_repo: str | None = None,
) -> dict:
    """Update a remote GitLab Draft Note."""
    _validate_pr_number(number)
    clean_id = _validate_comment_id(comment_id)
    clean_body = _validate_clean_text(body, field_name="body", required=True)
    target = await _resolve_gitlab_target(
        root,
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
    )
    rc, out_text, err_text = await _run_glab(
        root,
        "api",
        f"projects/{target['encoded_project']}/merge_requests/{number}/draft_notes/{clean_id}",
        "--method",
        "PUT",
        "-H",
        "Content-Type: application/json",
        "--input",
        "-",
        stdin_bytes=json.dumps({"note": clean_body}).encode("utf-8"),
        timeout=25,
        host=str(target["host"]),
    )
    if rc:
        raise GitHubCommandError(err_text or out_text or f"编辑 MR !{number} 待提交草稿失败。")
    return {"ok": True, "provider": "gitlab", "number": number, "comment_id": clean_id, "body": clean_body}


async def delete_gitlab_merge_request_pending_comment(
    root: Path | None,
    number: int,
    comment_id: str,
    *,
    target_host: str | None = None,
    target_owner: str | None = None,
    target_repo: str | None = None,
) -> dict:
    """Delete a single remote GitLab Draft Note."""
    _validate_pr_number(number)
    clean_id = _validate_comment_id(comment_id)
    target = await _resolve_gitlab_target(
        root,
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
    )
    rc, out_text, err_text = await _run_glab(
        root,
        "api",
        f"projects/{target['encoded_project']}/merge_requests/{number}/draft_notes/{clean_id}",
        "--method",
        "DELETE",
        timeout=25,
        host=str(target["host"]),
    )
    if rc:
        raise GitHubCommandError(err_text or out_text or f"删除 MR !{number} 待提交草稿失败。")
    return {"ok": True, "provider": "gitlab", "number": number, "comment_id": clean_id, "deleted": True}


async def discard_gitlab_merge_request_pending_review(
    root: Path | None,
    number: int,
    *,
    target_host: str | None = None,
    target_owner: str | None = None,
    target_repo: str | None = None,
) -> dict:
    """Discard all remote GitLab Draft Notes for a merge request."""
    existing = await get_gitlab_merge_request_pending_review(
        root,
        number,
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
    )
    deleted_ids: list[str] = []
    for comment in existing.get("comments") or []:
        cid = str(comment.get("id") or "").strip()
        if not cid:
            continue
        await delete_gitlab_merge_request_pending_comment(
            root,
            number,
            cid,
            target_host=target_host,
            target_owner=target_owner,
            target_repo=target_repo,
        )
        deleted_ids.append(cid)
    return {"ok": True, "provider": "gitlab", "number": number, "discarded": bool(deleted_ids), "deletedIds": deleted_ids}


# ---------------------------------------------------------------------------
# Code Review: repository label catalog, reviewer search, and comment reactions
# (Codex 26.1218.102019 codeReview.labels.* / codeReview.reactions.* parity)
# ---------------------------------------------------------------------------

# GraphQL ReactionContent enum values keyed by the emoji chips shown in the composer.
_REACTION_CONTENT_BY_EMOJI: dict[str, str] = {
    "👍": "THUMBS_UP",
    "👎": "THUMBS_DOWN",
    "😄": "LAUGH",
    "🎉": "HOORAY",
    "😕": "CONFUSED",
    "❤️": "HEART",
    "🚀": "ROCKET",
    "👀": "EYES",
}
_REACTION_EMOJI_BY_CONTENT: dict[str, str] = {
    "THUMBS_UP": "👍",
    "THUMBS_DOWN": "👎",
    "LAUGH": "😄",
    "HOORAY": "🎉",
    "CONFUSED": "😕",
    "HEART": "❤️",
    "ROCKET": "🚀",
    "EYES": "👀",
}
_REACTION_GROUP_SELECTION = "reactionGroups { content reactors { totalCount } viewerHasReacted }"


def _normalize_reaction_emoji(raw: object) -> str:
    text = str(raw or "").strip().replace("\ufe0f", "")
    for emoji in _REACTION_CONTENT_BY_EMOJI:
        if emoji.replace("\ufe0f", "") == text:
            return emoji
    return text


def _reaction_groups_to_state(groups: object) -> tuple[dict[str, int], list[str]]:
    counts: dict[str, int] = {}
    viewer: list[str] = []
    if not isinstance(groups, list):
        return counts, viewer
    for group in groups:
        if not isinstance(group, dict):
            continue
        emoji = _REACTION_EMOJI_BY_CONTENT.get(str(group.get("content") or "").upper())
        if not emoji:
            continue
        reactors = group.get("reactors") if isinstance(group.get("reactors"), dict) else {}
        total = reactors.get("totalCount")
        count = int(total) if isinstance(total, (int, float)) and not isinstance(total, bool) else 0
        if count > 0:
            counts[emoji] = count
        if group.get("viewerHasReacted") is True and emoji not in viewer:
            viewer.append(emoji)
    return counts, viewer


def _parse_graphql_payload(out_text: str) -> dict:
    parsed = _parse_json_output(out_text)
    if not isinstance(parsed, dict):
        raise GitHubCommandError("GitHub returned an unreadable GraphQL response")
    errors = parsed.get("errors")
    if isinstance(errors, list) and errors:
        first = errors[0]
        message = str(first.get("message") if isinstance(first, dict) else first or "GitHub GraphQL error")
        raise GitHubCommandError(message)
    data = parsed.get("data")
    return data if isinstance(data, dict) else {}


async def _fetch_github_comment_reactions(
    root: Path | None,
    node_ids: list[str] | tuple[str, ...],
    *,
    host: str | None = None,
) -> dict[str, dict[str, object]]:
    """Fetch aggregate reaction counts + viewer state for comment node IDs in one GraphQL query."""
    ids = [item for item in dict.fromkeys(str(value or "").strip() for value in node_ids) if item]
    result: dict[str, dict[str, object]] = {}
    for offset in range(0, len(ids), 50):
        chunk = ids[offset:offset + 50]
        query = (
            "query{nodes(ids:" + json.dumps(chunk, ensure_ascii=False) + "){"
            f"... on IssueComment {{ id {_REACTION_GROUP_SELECTION} }}"
            f"... on PullRequestReviewComment {{ id {_REACTION_GROUP_SELECTION} }}"
            "}}"
        )
        rc, out_text, _err = await _run_gh(
            root, "api", "graphql", "-f", f"query={query}", timeout=20, host=host,
        )
        if rc or not out_text:
            continue
        try:
            data = _parse_graphql_payload(out_text)
        except GitHubCommandError:
            continue
        nodes = data.get("nodes")
        if not isinstance(nodes, list):
            continue
        for node in nodes:
            if not isinstance(node, dict):
                continue
            node_id = str(node.get("id") or "").strip()
            if not node_id:
                continue
            counts, viewer = _reaction_groups_to_state(node.get("reactionGroups"))
            result[node_id] = {"reactions": counts, "viewerReactions": viewer}
    return result


def _github_comment_node_id(comment: dict) -> str:
    node_id = str(comment.get("nodeId") or "").strip()
    if node_id:
        return node_id
    raw_id = str(comment.get("id") or "").strip()
    if raw_id and not _NUMERIC_ID_RE.match(raw_id):
        return raw_id
    return ""


async def _resolve_github_comment_node_id(
    root: Path | None,
    comment_id: str,
    *,
    comment_type: str,
    node_id: str | None,
    repo_slug: str,
    host: str | None,
) -> str:
    provided = str(node_id or "").strip()
    if provided and not _NUMERIC_ID_RE.match(provided):
        return provided
    candidate = provided or str(comment_id or "").strip()
    if candidate and not _NUMERIC_ID_RE.match(candidate):
        return candidate
    numeric = candidate or (provided if _NUMERIC_ID_RE.match(provided or "") else "")
    if not numeric:
        raise ValueError("comment_id is required")
    path = (
        f"repos/{repo_slug}/pulls/comments/{numeric}"
        if comment_type == "review"
        else f"repos/{repo_slug}/issues/comments/{numeric}"
    )
    rc, out_text, err_text = await _run_gh(root, "api", path, timeout=15, host=host)
    if rc:
        raise GitHubCommandError(err_text or out_text or f"无法读取评论 {numeric}。")
    parsed = _parse_json_output(out_text)
    resolved = str(parsed.get("node_id") or "").strip() if isinstance(parsed, dict) else ""
    if not resolved:
        raise GitHubCommandError(f"评论 {numeric} 缺少 node id，无法更新表情回应。")
    return resolved


async def set_pull_request_comment_reaction(
    root: Path | None,
    number: int,
    comment_id: str,
    *,
    emoji: str,
    action: str,
    comment_type: str = "issue",
    node_id: str | None = None,
    target_host: str | None = None,
    target_owner: str | None = None,
    target_repo: str | None = None,
) -> dict:
    """Add or remove the viewer's reaction on a GitHub PR comment via GraphQL mutations."""
    _validate_pr_number(number)
    normalized_action = str(action or "").strip().lower()
    if normalized_action not in {"add", "remove"}:
        raise ValueError(f"Invalid reaction action: {action!r}")
    emoji_key = _normalize_reaction_emoji(emoji)
    content = _REACTION_CONTENT_BY_EMOJI.get(emoji_key)
    if not content:
        raise ValueError(f"Unsupported reaction: {emoji!r}")
    normalized_type = "review" if str(comment_type or "").strip().lower() == "review" else "issue"
    target = await _resolve_github_target(
        root,
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
    )
    host = str(target["host"])
    resolved_node_id = await _resolve_github_comment_node_id(
        root,
        comment_id,
        comment_type=normalized_type,
        node_id=node_id,
        repo_slug=str(target["repository"]),
        host=host,
    )
    field = "addReaction" if normalized_action == "add" else "removeReaction"
    selection = (
        "subject {"
        f"... on IssueComment {{ {_REACTION_GROUP_SELECTION} }}"
        f"... on PullRequestReviewComment {{ {_REACTION_GROUP_SELECTION} }}"
        "}"
    )
    mutation = (
        "mutation($subjectId:ID!,$content:ReactionContent!){"
        f"{field}(input:{{subjectId:$subjectId,content:$content}}){{{selection}}}"
        "}"
    )
    rc, out_text, err_text = await _run_gh(
        root,
        "api",
        "graphql",
        "-f", f"query={mutation}",
        "-f", f"subjectId={resolved_node_id}",
        "-f", f"content={content}",
        timeout=20,
        host=host,
    )
    if rc:
        raise GitHubCommandError(err_text or out_text or "更新表情回应失败。")
    data = _parse_graphql_payload(out_text)
    payload = data.get(field)
    if not isinstance(payload, dict):
        raise GitHubCommandError("GitHub did not return the updated reaction state")
    subject = payload.get("subject") if isinstance(payload.get("subject"), dict) else {}
    counts, viewer = _reaction_groups_to_state(subject.get("reactionGroups"))
    return {
        "ok": True,
        "number": number,
        "comment_id": comment_id,
        "node_id": resolved_node_id,
        "emoji": emoji_key,
        "reactions": counts,
        "viewerReactions": viewer,
    }


async def list_pull_request_label_catalog(
    root: Path | None,
    *,
    page: int = 1,
    per_page: int = 100,
    target_host: str | None = None,
    target_owner: str | None = None,
    target_repo: str | None = None,
) -> dict:
    """List repository labels for the PR label picker (Codex codeReview.labels.*)."""
    target = await _resolve_github_target(
        root,
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
    )
    page_num = max(1, int(page))
    page_size = min(100, max(1, int(per_page)))
    rc, out_text, err_text = await _run_gh(
        root,
        "api",
        f"repos/{target['repository']}/labels?per_page={page_size}&page={page_num}",
        timeout=20,
        host=str(target["host"]),
    )
    if rc:
        raise GitHubCommandError(err_text or out_text or "读取仓库标签失败。")
    raw = _parse_json_output(out_text)
    items: list[dict] = []
    if isinstance(raw, list):
        for entry in raw:
            if not isinstance(entry, dict):
                continue
            name = str(entry.get("name") or "").strip()
            if not name:
                continue
            item: dict = {"name": name}
            color = str(entry.get("color") or "").strip()
            if color:
                item["color"] = color if color.startswith("#") else f"#{color}"
            description = str(entry.get("description") or "").strip()
            if description:
                item["description"] = description
            items.append(item)
    return {"provider": "github", "items": items, "page": page_num, "hasMore": len(items) >= page_size}


async def search_pull_request_reviewers(
    root: Path | None,
    query: str = "",
    *,
    limit: int = 20,
    target_host: str | None = None,
    target_owner: str | None = None,
    target_repo: str | None = None,
) -> dict:
    """Search assignable repository users for the PR reviewer picker."""
    target = await _resolve_github_target(
        root,
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
    )
    max_results = min(50, max(1, int(limit)))
    gql = (
        "query($owner:String!,$name:String!,$q:String!,$first:Int!){repository(owner:$owner,name:$name){"
        "assignableUsers(query:$q,first:$first){nodes{login name avatarUrl}}}}"
    )
    rc, out_text, err_text = await _run_gh(
        root,
        "api",
        "graphql",
        "-f", f"owner={target['owner']}",
        "-f", f"name={target['repo']}",
        "-f", f"q={str(query or '').strip()}",
        "-F", f"first={max_results}",
        "-f", f"query={gql}",
        timeout=20,
        host=str(target["host"]),
    )
    if rc:
        raise GitHubCommandError(err_text or out_text or "搜索审阅者失败。")
    data = _parse_graphql_payload(out_text)
    repository = data.get("repository") if isinstance(data.get("repository"), dict) else {}
    connection = repository.get("assignableUsers") if isinstance(repository.get("assignableUsers"), dict) else {}
    nodes = connection.get("nodes") if isinstance(connection.get("nodes"), list) else []
    items: list[dict] = []
    for node in nodes:
        if not isinstance(node, dict):
            continue
        login = str(node.get("login") or "").strip()
        if not login:
            continue
        item: dict = {"login": login}
        if node.get("name"):
            item["name"] = str(node["name"])
        if node.get("avatarUrl"):
            item["avatarUrl"] = str(node["avatarUrl"])
        items.append(item)
    return {"provider": "github", "items": items, "incomplete": False}


async def list_gitlab_label_catalog(
    root: Path | None,
    *,
    page: int = 1,
    per_page: int = 100,
    target_host: str | None = None,
    target_owner: str | None = None,
    target_repo: str | None = None,
) -> dict:
    """List project labels for the GitLab MR label picker."""
    target = await _resolve_gitlab_target(
        root,
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
    )
    page_num = max(1, int(page))
    page_size = min(100, max(1, int(per_page)))
    rc, out_text, err_text = await _run_glab(
        root,
        "api",
        f"projects/{target['encoded_project']}/labels?per_page={page_size}&page={page_num}",
        timeout=20,
        host=str(target["host"]),
    )
    if rc:
        raise GitHubCommandError(err_text or out_text or "读取代码仓库标签失败。")
    raw = _parse_json_output(out_text)
    items: list[dict] = []
    if isinstance(raw, list):
        for entry in raw:
            if not isinstance(entry, dict):
                continue
            name = str(entry.get("name") or "").strip()
            if not name:
                continue
            item: dict = {"name": name}
            color = str(entry.get("color") or "").strip()
            if color:
                item["color"] = color if color.startswith("#") else f"#{color}"
            description = str(entry.get("description") or "").strip()
            if description:
                item["description"] = description
            items.append(item)
    return {"provider": "gitlab", "items": items, "page": page_num, "hasMore": len(items) >= page_size}


async def search_gitlab_merge_request_reviewers(
    root: Path | None,
    query: str = "",
    *,
    limit: int = 20,
    target_host: str | None = None,
    target_owner: str | None = None,
    target_repo: str | None = None,
) -> dict:
    """Search project members for the GitLab MR reviewer picker."""
    target = await _resolve_gitlab_target(
        root,
        target_host=target_host,
        target_owner=target_owner,
        target_repo=target_repo,
    )
    max_results = min(50, max(1, int(limit)))
    rc, out_text, err_text = await _run_glab(
        root,
        "api",
        f"projects/{target['encoded_project']}/members/all?per_page=100",
        timeout=20,
        host=str(target["host"]),
    )
    if rc:
        raise GitHubCommandError(err_text or out_text or "搜索 GitLab 用户失败。")
    raw = _parse_json_output(out_text)
    needle = str(query or "").strip().lower()
    items: list[dict] = []
    if isinstance(raw, list):
        for entry in raw:
            if not isinstance(entry, dict):
                continue
            username = str(entry.get("username") or "").strip()
            name = str(entry.get("name") or "").strip()
            if not username:
                continue
            if needle and needle not in username.lower() and needle not in name.lower():
                continue
            item: dict = {"login": username}
            if name:
                item["name"] = name
            avatar = str(entry.get("avatar_url") or "").strip()
            if avatar:
                item["avatarUrl"] = avatar
            items.append(item)
            if len(items) >= max_results:
                break
    return {"provider": "gitlab", "items": items, "incomplete": False}
