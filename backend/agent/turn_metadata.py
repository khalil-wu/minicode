"""Optional Codex workspace metadata. See app_server/NOTICE.source-turn-metadata."""
from __future__ import annotations

import asyncio
from ipaddress import IPv6Address
import re

from backend.agent.environment_selection import bind_tool_execution_environment, close_tool_execution_environment
from backend.environments.errors import ExecutorError
from backend.permissions.context import ToolExecutionContext
from backend.workspace.executor_service import ExecutorWorkspaceService


_REMOTE_HELPER = re.compile(r"(?:hg|remote-hg)::")
_HOST = r"(?:[A-Za-z0-9._-]+|\[[0-9A-Fa-f:.]+\])"
_REMOTE_SCHEMES = {"https", "http", "ssh", "git", "file"}


def _sanitized_git_url(value: str) -> str | None:
    # protocol/src/sanitized_git_url.rs. Only recognize transports whose
    # authority can be located unambiguously without running a remote helper.
    if not value.isprintable() or "\\" in value:
        return None
    offset = 0
    while helper := _REMOTE_HELPER.match(value, offset):
        offset = helper.end()
    prefix, address = value[:offset], value[offset:]
    if prefix and " " in address:
        return None
    scheme, sep, tail = address.partition("://")
    if sep:
        if scheme not in _REMOTE_SCHEMES:
            return None
        authority, _, path = tail.partition("/")
        if scheme in ("https", "http") and ("?" in authority or "#" in authority):
            return None
        userinfo, _, server = authority.rpartition("@")
        match = re.fullmatch(rf"({_HOST})(?::([0-9]{{1,5}}))?", server)
        if not match or (match[2] and int(match[2]) > 65535):
            return None
        host = match[1]
        prefix += scheme + sep
        keep_git = scheme == "ssh" and userinfo.partition(":")[0] == "git"
        separator = "/"
    else:
        match = re.fullmatch(rf"(?:([^@:/ ]+)@)?({_HOST}):(.+)", address)
        if not match:
            return None
        user, host, path = match.groups()
        if not user and (host.lower() in _REMOTE_SCHEMES or (len(host) == 1 and path.startswith("/"))):
            return None
        server = host
        keep_git = user == "git"
        separator = ":"
    if host.startswith("["):
        try:
            IPv6Address(host[1:-1])
        except ValueError:
            return None
    # Keep path escapes verbatim. Omit ambiguous userinfo, nested URLs,
    # queries and fragments, which can contain credentials.
    if not path or path.startswith(":") or any(marker in path for marker in ("@", "?", "#", "://")):
        return None
    return prefix + ("git@" if keep_git else "") + server + separator + path


def _fetch_remote_urls(output: bytes) -> dict[str, str]:
    try:
        text = output.decode("utf-8")
    except UnicodeDecodeError:
        return {}
    remotes = {}
    for line in text.split("\n"):
        line = line.removesuffix("\r")
        if not line.endswith(" (fetch)"):
            continue
        record = line.removesuffix(" (fetch)")
        name, _, value = record.partition("\t" if "\t" in record else " ")
        if re.fullmatch(r"[a-zA-Z0-9._/-]+", name) and (url := _sanitized_git_url(value.lstrip())):
            remotes[name] = url
    return dict(sorted(remotes.items()))


async def _git_root(service: ExecutorWorkspaceService):
    # git-utils/src/info.rs::find_ancestor_git_entry accepts worktree files
    # and skips incomplete .git directories. Keep all reads on this lease.
    cursor = service.cwd
    while True:
        marker = cursor.joinpath(".git")
        if not service.scope.resolve_access(marker).can_read:
            return None
        info = await service.metadata(marker)
        if info is not None and (not info["isDirectory"] or await service.metadata(marker.joinpath("HEAD"))):
            return cursor
        if cursor.parent == cursor:
            return None
        cursor = cursor.parent


async def _git_output(service: ExecutorWorkspaceService, *args: str) -> bytes | None:
    from backend.workspace.executor_git import run_executor_git_metadata

    try:
        result = await run_executor_git_metadata(service, args)
    except (ExecutorError, OSError, ValueError):
        return None
    return result.stdout if result.returncode == 0 else None


async def enrich_turn_workspaces(run, permission, environment) -> None:
    """Publish one complete snapshot without delaying the first provider request."""
    context = bind_tool_execution_environment(ToolExecutionContext(permission=permission, run_context=run), environment)
    try:
        async with ExecutorWorkspaceService(context) as service:
            root = await _git_root(service)
            if root is None:
                return
            async with asyncio.TaskGroup() as group:
                head = group.create_task(_git_output(service, "rev-parse", "HEAD"))
                remotes = group.create_task(_git_output(service, "remote", "-v"))
                changes = group.create_task(_git_output(service, "status", "--porcelain"))
            workspace = {}
            if urls := _fetch_remote_urls(remotes.result() or b""):
                workspace["associated_remote_urls"] = urls
            if (sha := head.result()) and re.fullmatch(rb"[0-9a-f]{40}(?:[0-9a-f]{24})?", sha.strip()):
                workspace["latest_git_commit_hash"] = sha.strip().decode("ascii")
            if changes.result() is not None:
                workspace["has_changes"] = bool(changes.result())
            if workspace:
                run.responses_workspaces[root.native] = workspace
    except (ExecutorError, OSError, ValueError):
        # This optional diagnostic has no fallback to host access.
        return
    finally:
        await close_tool_execution_environment(context)
