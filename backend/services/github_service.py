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


def github_command_env() -> dict[str, str]:
    return {**sanitized_subprocess_env(), "GH_PROMPT_DISABLED": "1", "NO_COLOR": "1", "CLICOLOR": "0"}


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
    allowed_hosts = {"github.com", github_host()}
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


async def github_login_events(command: str):
    """Own the CLI's browser/device flow for the lifetime of the HTTP stream."""
    host = github_host()
    process = await spawn_exec(command, "auth", "login", "--hostname", host, "--git-protocol", "https", "--web", "--clipboard=false",
        env=github_command_env(), stdin=asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT)
    try:
        yield {"phase": "starting", "message": "正在准备 GitHub 授权…"}
        last_line = ""
        async for raw_line in process.stdout:
            line = raw_line.decode("utf-8", errors="replace").strip()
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
        await process.wait()
        if process.returncode:
            yield {"phase": "error", "message": "GitHub 授权未完成，请重新连接。", "detail": last_line}
            return
        connection = await github_connection_status()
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
        env=github_command_env(),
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


async def get_pull_request_detail(root: Path, number: int) -> dict:
    """Fetch full Pull Request details including body, changed files, and check rollup."""
    if isinstance(number, bool) or not isinstance(number, int) or number < 1:
        raise ValueError("Pull request number must be a positive integer")
    command = github_cli_command()
    if command is None:
        raise GitHubCommandError("GitHub CLI (gh) 尚未安装或未配置。")

    fields = (
        "number,title,body,state,isDraft,url,headRefName,baseRefName,"
        "author,createdAt,updatedAt,additions,deletions,changedFiles,"
        "reviewDecision,mergeable,statusCheckRollup,files"
    )
    process = await spawn_exec(
        command,
        "pr",
        "view",
        str(number),
        "--json",
        fields,
        cwd=str(root),
        env=github_command_env(),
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
    return payload


async def checkout_pull_request(root: Path, number: int) -> dict:
    """Check out a GitHub pull request locally via `gh pr checkout`."""
    if isinstance(number, bool) or not isinstance(number, int) or number < 1:
        raise ValueError("Pull request number must be a positive integer")
    command = github_cli_command()
    if command is None:
        raise GitHubCommandError("GitHub CLI (gh) 尚未安装或未配置。")

    process = await spawn_exec(
        command,
        "pr",
        "checkout",
        str(number),
        cwd=str(root),
        env=github_command_env(),
        stdin=asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    output, error = await communicate(process, timeout=30)
    out_text = output.decode("utf-8", errors="replace").strip()
    err_text = error.decode("utf-8", errors="replace").strip()
    if process.returncode:
        raise GitHubCommandError(err_text or out_text or f"检出 PR #{number} 失败。")
    return {"ok": True, "number": number, "output": out_text or err_text}
