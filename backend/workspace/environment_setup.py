from __future__ import annotations
import asyncio
import json
import logging
import os
import shutil
import sys
import subprocess
import codecs
import shlex
import time
from contextlib import suppress
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal
import anyio
from fastapi import HTTPException
from fastapi.responses import StreamingResponse
from pydantic import BaseModel
from starlette.background import BackgroundTask
from backend.runtime_env import sanitized_subprocess_env
from backend.subprocesses import signal_process_group, spawn_exec, terminate_process_tree

logger = logging.getLogger(__name__)
_UNSTARTED_SETUP_GRACE_SECONDS = 5.0


@dataclass
class _WorkspaceSetupOperation:
    root_key: str
    action: str
    state: Literal["running", "cleaning_up", "cleanup_unconfirmed"] = "running"
    pid: int | None = None
    cleanup_task: asyncio.Task[None] | None = None
    cleanup_reason: str = ""
    cleanup_receipt: dict[str, Any] | None = None
    created_at: float = field(default_factory=time.monotonic)
    stream_started: bool = False

    def to_status_dict(self) -> dict[str, Any]:
        return {
            "root": self.root_key,
            "action": self.action,
            "state": self.state,
            "pid": self.pid,
            "cleanup_reason": self.cleanup_reason,
            "cleanup_receipt": dict(self.cleanup_receipt) if self.cleanup_receipt is not None else None,
        }


_WORKSPACE_SETUP_OPERATIONS: dict[str, _WorkspaceSetupOperation] = {}
_ACTIVE_CLEANUP_TASKS: set[asyncio.Task[None]] = set()


def _pid_or_group_is_alive(pid: int | None) -> bool:
    if not isinstance(pid, int) or pid <= 0:
        return False
    if os.name == "nt":
        try:
            os.kill(pid, 0)
            return True
        except PermissionError:
            return True
        except OSError:
            return False
    try:
        if signal_process_group(pid, 0):
            return True
    except PermissionError:
        return True
    except (OSError, ValueError):
        pass
    try:
        os.kill(pid, 0)
        return True
    except PermissionError:
        return True
    except OSError:
        return False


def _reconcile_setup_operation(root_key: str, *, force_clear: bool = False) -> _WorkspaceSetupOperation | None:
    """Re-probe stale unstarted or unconfirmed setup operations so workspaces never wedge permanently."""
    op = _WORKSPACE_SETUP_OPERATIONS.get(root_key)
    if op is None:
        return None
    if op.state == "running" and not op.stream_started:
        if (time.monotonic() - op.created_at) >= _UNSTARTED_SETUP_GRACE_SECONDS:
            _WORKSPACE_SETUP_OPERATIONS.pop(root_key, None)
            return None
    if op.state == "cleanup_unconfirmed":
        if force_clear or not _pid_or_group_is_alive(op.pid):
            _WORKSPACE_SETUP_OPERATIONS.pop(root_key, None)
            return None
    return op


def clear_unconfirmed_setup_operation(root: Path, *, force: bool = False) -> bool:
    """Clear an unconfirmed setup operation if its process has exited (or ``force=True``)."""
    root_key = str(Path(root).resolve())
    op = _WORKSPACE_SETUP_OPERATIONS.get(root_key)
    if op is None or op.state != "cleanup_unconfirmed":
        return False
    if force or not _pid_or_group_is_alive(op.pid):
        _WORKSPACE_SETUP_OPERATIONS.pop(root_key, None)
        return True
    return False


def environment_setup_operation_state(root: Path) -> dict[str, Any] | None:
    """Return the active or unconfirmed setup teardown status for ``root``."""
    op = _reconcile_setup_operation(str(Path(root).resolve()))
    return op.to_status_dict() if op is not None else None


async def shutdown_environment_setups() -> None:
    """Await any in-flight workspace setup teardown tasks on host shutdown."""
    pending = tuple(task for task in _ACTIVE_CLEANUP_TASKS if not task.done())
    if pending:
        await asyncio.gather(*pending, return_exceptions=True)


def _has_live_process_or_group(process: Any) -> bool:
    if getattr(process, "returncode", None) is None:
        return True
    pid = getattr(process, "pid", None)
    if os.name == "nt" or not isinstance(pid, int) or pid <= 0:
        return False
    try:
        return signal_process_group(pid, 0)
    except (PermissionError, OSError, ValueError):
        return True


def _unconfirmed_setup_receipt(pid: int | None, reason: str) -> dict[str, Any]:
    return {
        "resource_kind": "process",
        "resource_id": str(pid) if pid is not None else "",
        "reason": reason,
        "requested": True,
        "acknowledged": True,
        "completed": False,
        "pending": 1,
        "manual_recovery_required": True,
    }


async def _cleanup_setup_process(op: _WorkspaceSetupOperation, process: Any) -> None:
    op.state = "cleaning_up"
    pid = getattr(process, "pid", None)
    reaped = False
    reason = ""
    try:
        reaped = bool(await terminate_process_tree(process))
        if not reaped:
            reason = f"subprocess_tree_survived_kill:pid={pid}"
    except asyncio.CancelledError as error:
        reason = f"cleanup_cancelled:pid={pid}"
        op.state = "cleanup_unconfirmed"
        op.cleanup_reason = reason
        op.cleanup_receipt = _unconfirmed_setup_receipt(pid, reason)
        logger.warning(
            "Workspace environment setup cleanup was cancelled before completion (root=%s pid=%s)",
            op.root_key,
            pid,
            exc_info=error,
        )
        raise
    except Exception as error:
        reason = f"{type(error).__name__}: {error}"
        logger.warning(
            "Workspace environment setup cleanup raised an error (root=%s pid=%s): %s",
            op.root_key,
            pid,
            error,
        )
    if reaped:
        if _WORKSPACE_SETUP_OPERATIONS.get(op.root_key) is op:
            _WORKSPACE_SETUP_OPERATIONS.pop(op.root_key, None)
        return
    reason = reason or f"subprocess_tree_survived_kill:pid={pid}"
    op.state = "cleanup_unconfirmed"
    op.cleanup_reason = reason
    op.cleanup_receipt = _unconfirmed_setup_receipt(pid, reason)
    logger.warning(
        "Workspace environment setup cleanup could not be confirmed (root=%s pid=%s reason=%s)",
        op.root_key,
        pid,
        reason,
    )


class EnvironmentSetupRequest(BaseModel):
    action: Literal["python_venv", "python_dependencies", "node_dependencies"]
    expected_registration_id: str = ""
    force: bool = False


def environment_commands(root: Path) -> dict[str, list[str]]:
    launcher = shutil.which("py") if os.name == "nt" else None
    interpreter = [launcher, "-3"] if launcher else [sys.executable]
    commands = {"python_venv": [*interpreter, "-m", "venv", str(root / ".venv")]}
    python = root / (
        ".venv/Scripts/python.exe" if os.name == "nt" else ".venv/bin/python"
    )
    if python.is_file():
        if (root / "requirements.txt").is_file():
            commands["python_dependencies"] = [
                str(python),
                "-m",
                "pip",
                "install",
                "-r",
                "requirements.txt",
            ]
        elif (root / "pyproject.toml").is_file():
            commands["python_dependencies"] = [
                str(python),
                "-m",
                "pip",
                "install",
                "-e",
                ".",
            ]
    if (root / "package.json").is_file():
        manager = (
            "pnpm"
            if (root / "pnpm-lock.yaml").is_file()
            else "yarn"
            if (root / "yarn.lock").is_file()
            else "npm"
        )
        executable = shutil.which(manager)
        if executable:
            commands["node_dependencies"] = [
                executable,
                "ci"
                if manager == "npm" and (root / "package-lock.json").is_file()
                else "install",
            ]
    return commands


def environment_setup_status(root: Path):
    python = root / (
        ".venv/Scripts/python.exe" if os.name == "nt" else ".venv/bin/python"
    )
    commands = environment_commands(root)
    return {
        "backend_python": sys.executable,
        "python_version": sys.version.split()[0],
        "project_python": str(python) if python.is_file() else None,
        "node": shutil.which("node"),
        "commands": commands,
        "display_commands": {
            name: subprocess.list2cmdline(command)
            if os.name == "nt"
            else shlex.join(command)
            for name, command in commands.items()
        },
    }


def environment_setup_response(root: Path, request: EnvironmentSetupRequest, *, service: Any | None = None):
    if request.expected_registration_id:
        from .executor_commands import require_workspace_registration
        from .executor_editor import ExecutorEditorService

        if isinstance(service, ExecutorEditorService):
            require_workspace_registration(service, request.expected_registration_id)
        else:
            raise HTTPException(
                409,
                "The selected execution environment changed. Refresh the workspace before running this action.",
            )
    commands = environment_commands(root)
    if request.action not in commands:
        raise HTTPException(
            status_code=409, detail="当前项目尚不具备此初始化条件，请刷新环境信息。"
        )
    root_key = str(Path(root).resolve())
    existing = _reconcile_setup_operation(root_key, force_clear=bool(request.force))
    if existing is not None:
        if existing.state == "running":
            raise HTTPException(
                status_code=409,
                detail="当前工作区已有正在执行的环境初始化任务，请等待完成或取消后再试。",
            )
        if existing.state == "cleaning_up":
            raise HTTPException(
                status_code=409,
                detail="上一次环境初始化仍在清理中，请等待清理完成后再重试。",
            )
        raise HTTPException(
            status_code=409,
            detail=f"上一次环境初始化清理未确认完成（{existing.cleanup_reason or f'pid={existing.pid}'}），请先确认相关进程已退出。",
        )

    command = commands[request.action]
    if os.name == "nt" and Path(command[0]).suffix.lower() in {".cmd", ".bat"}:
        command = [
            os.environ.get("COMSPEC") or "cmd.exe",
            "/d",
            "/s",
            "/c",
            '"' + subprocess.list2cmdline(command) + '"',
        ]
    op = _WorkspaceSetupOperation(root_key=root_key, action=request.action)
    _WORKSPACE_SETUP_OPERATIONS[root_key] = op

    def _release_if_never_started() -> None:
        if not op.stream_started and _WORKSPACE_SETUP_OPERATIONS.get(root_key) is op:
            _WORKSPACE_SETUP_OPERATIONS.pop(root_key, None)

    async def run():
        op.stream_started = True
        process = None
        spawn_task: asyncio.Task[Any] | None = None
        clean_exit = False
        try:
            spawn_task = asyncio.create_task(
                spawn_exec(
                    *command,
                    cwd=root,
                    env=sanitized_subprocess_env(),
                    stdin=asyncio.subprocess.DEVNULL,
                    stdout=asyncio.subprocess.PIPE,
                    stderr=asyncio.subprocess.STDOUT,
                ),
                name=f"workspace-env-setup-spawn-{request.action}",
            )
            process = await asyncio.shield(spawn_task)
            op.pid = getattr(process, "pid", None)
            decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
            while chunk := await process.stdout.read(4096):
                yield (
                    json.dumps({"output": decoder.decode(chunk)}, ensure_ascii=False)
                    + "\n"
                )
            final_text = decoder.decode(b"", final=True)
            if final_text:
                yield json.dumps({"output": final_text}, ensure_ascii=False) + "\n"
            code = await process.wait()
            yield json.dumps({"exit_code": code}) + "\n"
            clean_exit = not _has_live_process_or_group(process)
        finally:
            if process is None and spawn_task is not None:
                with anyio.CancelScope(shield=True):
                    with suppress(BaseException):
                        process = await asyncio.shield(spawn_task)
                        op.pid = getattr(process, "pid", None)
            if process is None or clean_exit:
                if _WORKSPACE_SETUP_OPERATIONS.get(root_key) is op:
                    _WORKSPACE_SETUP_OPERATIONS.pop(root_key, None)
            else:
                op.state = "cleaning_up"
                if op.cleanup_task is None:
                    cleanup_task = asyncio.create_task(
                        _cleanup_setup_process(op, process),
                        name=f"workspace-env-setup-cleanup-{getattr(process, 'pid', 'unknown')}",
                    )
                    op.cleanup_task = cleanup_task
                    _ACTIVE_CLEANUP_TASKS.add(cleanup_task)
                    cleanup_task.add_done_callback(_ACTIVE_CLEANUP_TASKS.discard)
                with anyio.CancelScope(shield=True):
                    await asyncio.shield(op.cleanup_task)

    return StreamingResponse(
        run(),
        media_type="application/x-ndjson",
        background=BackgroundTask(_release_if_never_started),
    )
