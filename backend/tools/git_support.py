"""Git tool helpers.

Extracted historically from the retired ``backend/tools/git_tools.py`` so
subprocess communication and path/deny checks stay independent of tool classes.
"""

from __future__ import annotations

import logging
import os
import shlex
import subprocess
from dataclasses import replace

from backend.subprocesses import communicate_bounded
from backend.runtime_env import is_git_tool_env as _is_git_repository_env
from backend.permissions.context import ToolExecutionContext
from backend.sandbox import SandboxPolicy, SandboxRunner
from backend.sandbox.policy import (
    AdditionalPermissionProfile,
    FileSystemAccessMode,
    FileSystemPath,
    FileSystemPermissions,
    FileSystemSandboxEntry,
    SandboxEnforcement,
    sandbox_policy_for_permission_context,
)
from pathlib import Path
from typing import Any
import asyncio


logger = logging.getLogger(__name__)


_GIT_TRANSPORT_LIMIT_BYTES = 20 * 1024 * 1024
_GIT_CLEANUP_TIMEOUT_SECONDS = 5.0


def _git_hardened_argv(
    argv: list[str],
    *,
    write_git_metadata: bool = False,
    windows: bool | None = None,
) -> list[str]:
    """Inject untrusted-repo Git hardening flags matching Codex git-utils.

    Never enables global ``--literal-pathspecs`` when the command already uses
    explicit pathspec magic (``:(literal)`` / ``:(exclude,literal)``), because
    Git's global flag disables magic interpretation and turns those specs into
    literal filenames.
    """
    if not argv or Path(argv[0]).name.lower() not in {"git", "git.exe"}:
        return list(argv)
    is_windows = (os.name == "nt") if windows is None else windows
    hooks_path = "NUL" if is_windows else "/dev/null"
    rest = list(argv[1:])
    prefix: list[str] = [argv[0]]
    if not write_git_metadata and "--no-optional-locks" not in rest:
        prefix.append("--no-optional-locks")
    prefix.extend(
        [
            "-c", "safe.bareRepository=explicit",
            "-c", f"core.hooksPath={hooks_path}",
            "-c", "core.fsmonitor=false",
            "-c", "core.pager=cat",
            "-c", "protocol.file.allow=never",
        ]
    )
    has_pathspec_magic = any(arg.startswith(":(") for arg in rest)
    if not has_pathspec_magic and "--literal-pathspecs" not in rest:
        prefix.append("--literal-pathspecs")
    prefix.extend(rest)
    return prefix


async def _run_git(
    argv: list[str],
    *,
    root: Path,
    cwd: Path | None = None,
    context: ToolExecutionContext | None = None,
    sandbox_policy: SandboxPolicy | None = None,
    write_git_metadata: bool = False,
    worktree_write_paths: tuple[Path, ...] = (),
    timeout: float | None = None,
    index_file: Path | None = None,
    extra_env: dict[str, str] | None = None,
) -> subprocess.CompletedProcess[bytes]:
    """Run repository-selected executables under the captured request authority.

    The tool coroutine remains the owner until spawn, pipes and runner cleanup
    have actually settled. Registry cancellation can retain that same coroutine
    in the shared lifecycle owner; no anonymous cleanup callback replaces it.
    """
    from backend.workspace.executor_service import ExecutorWorkspaceService, uses_executor_io
    if uses_executor_io(context):
        from backend.workspace.executor_git import run_executor_git
        async with ExecutorWorkspaceService(context) as service:
            return await run_executor_git(service, argv, cwd=service.resolve(str(cwd or root)),
                write_metadata=write_git_metadata, timeout=timeout, index_file=index_file,
                write_paths=tuple(service.resolve(str(path)) for path in worktree_write_paths))
    root = root.resolve()
    cwd = cwd or root
    policy = sandbox_policy
    if policy is None and context is not None:
        policy = context.sandbox_policy
        if policy is None:
            policy = sandbox_policy_for_permission_context(root, context.permission)
    if policy is None:
        # Internal readonly snapshots have no implicit host-execution authority.
        policy = SandboxPolicy(workspace_root=root, readable_roots=(root,))
    if timeout is not None:
        policy = replace(policy, timeout=timeout)
    # This fixed Git capability selects its repository from cwd. Freeze the
    # explicit settings without repository/config selectors. Inherited OS keys
    # are filtered after the existing runner builds env, never reparsed as
    # configuration keys (Windows has legitimate names such as ProgramFiles(x86)).
    if any(_is_git_repository_env(key) for key in (*policy.shell_environment_policy.set_values, *policy.env_overrides)):
        policy = replace(policy, shell_environment_policy=replace(policy.shell_environment_policy, set_values={
            key: value for key, value in policy.shell_environment_policy.set_values.items()
            if not _is_git_repository_env(key)
        }), env_overrides={
            key: value for key, value in policy.env_overrides.items() if not _is_git_repository_env(key)
        })
    if write_git_metadata:
        policy = await _git_metadata_write_policy(policy, root, context)
    argv = _git_hardened_argv(argv, write_git_metadata=write_git_metadata)

    async def execute() -> subprocess.CompletedProcess[bytes]:
        operation_policy = policy
        if index_file is not None:
            mapped_index = SandboxRunner(policy).map_path_to_sandbox(index_file)
            operation_policy = replace(policy, env_overrides={**policy.env_overrides, "GIT_INDEX_FILE": mapped_index})
        launch_argv, common_dir = _portable_git_dispatch(operation_policy, root, cwd, argv)
        def filter_environment(environment: dict[str, str]) -> dict[str, str]:
            selected = {key: value for key, value in environment.items()
                        if not _is_git_repository_env(key)
                        or (index_file is not None and (key.upper() if os.name == "nt" else key) == "GIT_INDEX_FILE")}
            if extra_env:
                for key, value in extra_env.items():
                    if isinstance(key, str) and isinstance(value, str):
                        selected[key] = value
            selected["GIT_CEILING_DIRECTORIES"] = str(Path.home())
            if not write_git_metadata:
                selected["GIT_OPTIONAL_LOCKS"] = "0"
            return selected
        runner = SandboxRunner(operation_policy, env_filter=filter_environment)
        try:
            if common_dir is None:
                process = await runner.spawn_interactive(
                    launch_argv, cwd=cwd, stdin=asyncio.subprocess.DEVNULL,
                )
            else:
                # Linked container metadata needs child-local routing after
                # normal environment sanitization. No host GIT_* grant.
                command = (
                    "$env:GIT_COMMON_DIR='" + common_dir.replace("'", "''") + "'; & "
                    + " ".join("'" + value.replace("'", "''") + "'" for value in launch_argv)
                    if os.name == "nt"
                    else "GIT_COMMON_DIR=" + shlex.quote(common_dir) + " " + shlex.join(launch_argv)
                )
                process = await runner.spawn_shell_interactive(
                    command, cwd=cwd, stdin=asyncio.subprocess.DEVNULL,
                )
            stdout, stderr = await communicate_bounded(
                process, timeout=policy.timeout,
                stdout_limit_bytes=_GIT_TRANSPORT_LIMIT_BYTES,
                stderr_limit_bytes=_GIT_TRANSPORT_LIMIT_BYTES,
            )
            return subprocess.CompletedProcess(argv, process.returncode, stdout, stderr)
        finally:
            # Bound cleanup retries so an unreachable container daemon or wedged
            # OS reaper can never hang cancellation indefinitely.
            cleanup_deadline = asyncio.get_running_loop().time() + _GIT_CLEANUP_TIMEOUT_SECONDS
            while not await runner.cleanup():
                remaining = cleanup_deadline - asyncio.get_running_loop().time()
                if remaining <= 0:
                    logger.warning(
                        "Git sandbox cleanup did not settle within %.1fs; abandoning pending reaper",
                        _GIT_CLEANUP_TIMEOUT_SECONDS,
                    )
                    break
                await asyncio.sleep(min(0.1, remaining))

    _raise_if_cancelled(context)
    operation = asyncio.create_task(execute())
    cancel_event = context.cancel_event if context is not None else None
    cancel_waiter = asyncio.create_task(cancel_event.wait()) if cancel_event is not None else None
    try:
        if cancel_waiter is None:
            return await asyncio.shield(operation)
        done, _ = await asyncio.wait({operation, cancel_waiter}, return_when=asyncio.FIRST_COMPLETED)
        if cancel_waiter in done:
            raise asyncio.CancelledError
        return operation.result()
    except asyncio.CancelledError:
        operation.cancel()
        while not operation.done():
            try:
                await asyncio.shield(operation)
            except asyncio.CancelledError:
                continue
            except Exception:
                break  # The owned operation has settled with an error.
        try:
            operation.result()
        except (asyncio.CancelledError, Exception):
            pass  # Preserve cancellation, after consuming the settled result.
        raise
    finally:
        if cancel_waiter is not None:
            cancel_waiter.cancel()
            await asyncio.gather(cancel_waiter, return_exceptions=True)


def _portable_git_dispatch(
    policy: SandboxPolicy, root: Path, cwd: Path, argv: list[str],
) -> tuple[list[str], str | None]:
    """Translate linked metadata, without translating or granting its authority."""
    mapper = SandboxRunner(policy)
    if mapper.capability(cwd=cwd).backend not in {"docker", "podman"}:
        return argv, None
    resolved = policy.resolve(cwd=cwd)

    def admitted(path: Path) -> Path:
        canonical = path.resolve()
        if not resolved.resolve_access(path).can_read or not resolved.resolve_access(canonical).can_read:
            raise PermissionError(f"Git metadata read denied by captured filesystem policy: {path}")
        return canonical

    worktree = cwd.resolve()
    while worktree.is_relative_to(root):
        marker = admitted(worktree / ".git")
        if marker.is_file():
            value = marker.read_text(encoding="utf-8").strip()
            if not value.startswith("gitdir:") or not value[len("gitdir:"):].strip():
                raise ValueError(f"Invalid Git metadata pointer: {marker}")
            git_dir = admitted(worktree / value[len("gitdir:"):].strip())
            common_file = admitted(git_dir / "commondir")
            common_dir = git_dir
            if common_file.is_file():
                common_dir = admitted(git_dir / common_file.read_text(encoding="utf-8").strip())
            return [
                argv[0],
                f"--git-dir={mapper.map_path_to_sandbox(git_dir)}",
                f"--work-tree={mapper.map_path_to_sandbox(worktree)}",
                *argv[1:],
            ], mapper.map_path_to_sandbox(common_dir)
        if marker.is_dir() or worktree == root:
            break
        worktree = worktree.parent
    return argv, None


async def _git_metadata_write_policy(
    policy: SandboxPolicy, root: Path, context: ToolExecutionContext | None,
) -> SandboxPolicy:
    resolved = policy.resolve(cwd=root)
    if resolved.enforcement in {SandboxEnforcement.DISABLED, SandboxEnforcement.EXTERNAL}:
        return policy
    if not any(writable.is_path_writable(root) for writable in resolved.writable_roots):
        raise PermissionError("Git metadata writes require workspace-write authority")
    # Discover through the same sandbox, never a host rev-parse. This handles
    # nested repositories and gitfiles without trusting their arbitrary target.
    discovered = await _run_git(
        ["git", "rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"],
        root=root, context=context, sandbox_policy=policy,
    )
    if discovered.returncode != 0:
        raise PermissionError(discovered.stderr.decode("utf-8", errors="replace").strip())
    mapper = SandboxRunner(policy)
    entries: list[FileSystemSandboxEntry] = []
    for raw_path in discovered.stdout.decode("utf-8").splitlines():
        metadata = Path(mapper.map_path_from_sandbox(raw_path)).resolve()
        if not metadata.is_relative_to(root):
            if resolved.resolve_access(metadata) is not FileSystemAccessMode.WRITE or not any(
                writable.is_path_writable(metadata) for writable in resolved.writable_roots
            ):
                raise PermissionError("Git metadata outside the workspace needs explicit write authority")
            continue  # Use an existing precise grant; never widen it from a gitfile.
        if resolved.resolve_access(metadata) is FileSystemAccessMode.DENY:
            raise PermissionError("Git metadata is denied by the captured filesystem policy")
        entries.append(FileSystemSandboxEntry(FileSystemPath.path(metadata), FileSystemAccessMode.WRITE))
    return policy.with_additional_permissions(
        AdditionalPermissionProfile(file_system=FileSystemPermissions(tuple(entries)))
    )


async def _communicate_git(
    proc: asyncio.subprocess.Process,
) -> tuple[bytes, bytes]:
    return await communicate_bounded(
        proc,
        stdout_limit_bytes=_GIT_TRANSPORT_LIMIT_BYTES,
        stderr_limit_bytes=_GIT_TRANSPORT_LIMIT_BYTES,
    )


def _raise_if_cancelled(context: Any) -> None:
    cancel_event = getattr(context, "cancel_event", None) if context is not None else None
    if cancel_event is not None and cancel_event.is_set():
        raise asyncio.CancelledError


def _workspace_root(context: Any, fallback: Path | None) -> Path | None:
    if context is not None and hasattr(context, "workspace_root"):
        return Path(context.workspace_root).resolve() if context.workspace_root is not None else None
    return fallback.resolve() if fallback is not None else None


def _is_denied_path(context: Any, file_path: str) -> bool:
    checker = getattr(context, "permission_checker", None) if context is not None else None
    if checker is None:
        return False
    permission = getattr(context, "permission", None)
    return not checker.is_path_allowed(str(file_path), context=permission)


