"""Owned Git editor bridge: Git waits while its exact message file is edited."""
from __future__ import annotations

import asyncio
import anyio
from dataclasses import dataclass, field
import inspect
import json
import logging
from pathlib import Path
import shlex
import shutil
import sys
import tempfile
from uuid import uuid4

from fastapi import HTTPException

from backend.async_cleanup import to_thread_cancel_safe
from backend.runtime_env import detect_fsmonitor_override_async, sanitized_git_env
from backend.subprocesses import communicate, spawn_exec
from backend.workspace.delivery import GitDeliveryRequest, git_delivery_status, run_delivery_command
from backend.workspace.executor_commands import require_workspace_registration, run_workbench_command, target_programs
from backend.workspace.executor_delivery import executor_delivery_status, _git
from backend.workspace.executor_editor import ExecutorEditorService
from backend.workspace.executor_git import executor_git_environment, executor_git_write_scope
from backend.workspace.executor_service import not_found
from backend.environments.errors import ExecutorRpcError
from backend.sandbox.policy import SandboxEnforcement


_EDITOR_HELPER = r'''import json, os, pathlib, sys, time
root = pathlib.Path(sys.argv[1])
target = pathlib.Path(sys.argv[2]).resolve()
expected = pathlib.Path(os.environ['MINICODE_COMMIT_EDITOR_PATH']).resolve()
if target != expected:
    sys.exit(1)
tmp = root / 'ready.tmp'
tmp.write_text(json.dumps({'path': str(target)}), encoding='utf-8')
tmp.replace(root / 'ready.json')
while not (root / 'release').exists():
    time.sleep(0.05)
sys.exit(0)
'''


def commit_owner(request) -> tuple[str, str, str, str]:
    params = request.query_params
    return tuple(params.get(key, "") for key in ("workspace_root", "session_id", "conversation_id", "environment_id"))


async def _call(service, name, *args, **kwargs):
    method = getattr(service, name)
    if inspect.iscoroutinefunction(method):
        return await method(*args, **kwargs)
    return await to_thread_cancel_safe(method, *args, **kwargs)


class _Bridge:
    def __init__(self, service):
        self.service = service
        self.remote = isinstance(service, ExecutorEditorService) and service.context.turn_environment.is_remote
        self.root = None if self.remote else (service.cwd.to_local_path() if isinstance(service, ExecutorEditorService) else service.workspace_root_path())
        self.directory = None
        self.scope = None
        self.programs = None
        self.environment = None
        self.policy = None
        self.path = ""

    async def status(self):
        return await executor_delivery_status(self.service, include_github=False, programs=self.programs) if self.remote else await git_delivery_status(self.root, include_github=False)

    async def git(self, *args, allow_failure=False):
        return await _git(self.service, *args, allow_failure=allow_failure) if self.remote else await run_delivery_command(self.root, ["git", *args], allow_failure=allow_failure)

    async def prepare(self, request: GitDeliveryRequest):
        raw_path, _, _ = await self.git("rev-parse", "--path-format=absolute", "--git-path", "COMMIT_EDITMSG")
        self.path = self.service.resolve(raw_path).native if self.remote else str(Path(raw_path).resolve())
        if self.remote:
            require_workspace_registration(self.service, request.expected_registration_id)
            self.programs = await target_programs(self.service)
            python = self.programs.get("python3") or self.programs.get("python")
            if not python:
                raise HTTPException(503, "The selected executor needs Python for the Git editor bridge.")
            self.scope = await executor_git_write_scope(self.service, write_paths=(self.service.cwd,))
            self.policy, overrides = executor_git_environment(self.service)
            self.environment = {**overrides, "GIT_TERMINAL_PROMPT": "0"}
            # Managed Git scopes grant metadata writes, not the host temp root.
            # Keep the bridge inside that exact gitdir so smart staging cannot add it.
            temporary_root = self.service.resolve(self.path).parent if self.scope.permission_profile.enforcement is SandboxEnforcement.MANAGED else self.service.resolve(self.programs["__temp__"])
            temp = await self.service.filesystem.canonicalize(temporary_root.uri, sandbox=self.scope.sandbox_context())
            self.directory = self.service.resolve(temp).joinpath("minicode-commit-editor-" + uuid4().hex)
            await self.service.filesystem.create_directory(self.directory.uri, sandbox=self.scope.sandbox_context())
        else:
            python = sys.executable
            self.directory = Path(await to_thread_cancel_safe(tempfile.mkdtemp, prefix="minicode-commit-editor-"))
        self.service.register_editor_file(self.path if self.remote else Path(self.path))
        await self.write("editor.py", _EDITOR_HELPER.encode("utf-8"))
        native = self.directory.native if self.remote else str(self.directory)
        helper = self.directory.joinpath("editor.py").native if self.remote else str(self.directory / "editor.py")
        # Git executes GIT_EDITOR through its shell even for a Windows target.
        editor = " ".join(shlex.quote(value.replace("\\", "/")) for value in (python, helper, native))
        return {"GIT_EDITOR": editor, "MINICODE_COMMIT_EDITOR_PATH": self.path}

    async def read(self, name):
        if self.remote:
            path = self.directory.joinpath(name)
            try:
                canonical = await self.service.filesystem.canonicalize(path.uri, sandbox=self.scope.sandbox_context())
                if self.service.resolve(canonical) != path:
                    raise HTTPException(409, "Git editor bridge receipt changed identity.")
                metadata = await self.service.filesystem.get_metadata(path.uri, sandbox=self.scope.sandbox_context())
            except (OSError, ExecutorRpcError) as error:
                if not_found(error):
                    return None
                raise
            if metadata is None:
                return None
            if metadata.get("isSymlink") or not metadata.get("isFile") or metadata.get("size", 0) > 65536:
                raise HTTPException(409, "Git editor bridge receipt is not a regular bounded file.")
            try:
                return await self.service.filesystem.read_bytes(path.uri, sandbox=self.scope.sandbox_context(), limit=65536)
            except (FileNotFoundError, OSError):
                return None
        try:
            return await to_thread_cancel_safe((self.directory / name).read_bytes)
        except FileNotFoundError:
            return None

    async def write(self, name, data):
        if self.remote:
            return await self.service.filesystem.write_file(self.directory.joinpath(name).uri, data, sandbox=self.scope.sandbox_context())
        return await to_thread_cancel_safe((self.directory / name).write_bytes, data)

    async def run(self, request, environment):
        if request.stage_all:
            if self.remote:
                await run_workbench_command(self.service, [self.programs["git"], "add", "--all"], env=self.environment,
                    shell_policy=self.policy, permission_scope=self.scope)
            else:
                await self.git("add", "--all")
        args = ["commit", *(["--amend"] if request.amend else [])]
        if self.remote:
            result = await run_workbench_command(self.service, [self.programs["git"], *args], timeout=None,
                env={**self.environment, **environment}, shell_policy=self.policy, permission_scope=self.scope, allow_failure=True)
            return result.stdout, result.stderr, result.exit_code
        env = {**sanitized_git_env(self.root), "GIT_TERMINAL_PROMPT": "0", **environment}
        hooks = "NUL" if sys.platform == "win32" else "/dev/null"
        fsmonitor = await detect_fsmonitor_override_async(self.root, env=env)
        process = await spawn_exec("git", "--no-optional-locks", "-c", "safe.bareRepository=explicit", "-c", f"core.hooksPath={hooks}", "-c", fsmonitor,
            *args, cwd=self.root, env=env, stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
        out, err = await communicate(process)
        return out.decode("utf-8", errors="replace"), err.decode("utf-8", errors="replace"), process.returncode

    async def cleanup(self):
        if self.directory is None:
            return
        if self.remote:
            await self.service.filesystem.remove(self.directory.uri, recursive=True, sandbox=self.scope.sandbox_context())
        else:
            await to_thread_cancel_safe(shutil.rmtree, self.directory, True)


@dataclass
class CommitEditorOperation:
    token: str
    owner: tuple[str, str, str, str]
    bridge: _Bridge
    branch: str
    head: str
    path: str = ""
    ready: bool = False
    released: bool = False
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    task: asyncio.Task | None = None

    async def validate(self):
        if not self.ready or self.released or self.task is None or self.task.done():
            raise HTTPException(409, "The original Git editor is no longer waiting.")
        status = await self.bridge.status()
        head, code, _ = await self.bridge.git("rev-parse", "--verify", "HEAD", allow_failure=True)
        if status.get("branch") != self.branch or (head if code == 0 else "") != self.head:
            self.task.cancel()
            raise HTTPException(409, "The original branch or HEAD changed while its commit message was open.")

    async def snapshot(self):
        async with self.lock:
            await self.validate()
            return await _call(self.bridge.service, "read_file", self.path)

    async def save(self, request):
        async with self.lock:
            await self.validate()
            return await _call(self.bridge.service, "compare_and_write_file", self.path, request.expected_hash, request.content,
                **{key: getattr(request, key) for key in ("encoding", "source_encoding", "expected_byte_hash") if getattr(request, key) is not None})

    async def close(self, discard=False):
        async with self.lock:
            await self.validate()
            if discard:
                snapshot = await _call(self.bridge.service, "read_file", self.path)
                await _call(self.bridge.service, "compare_and_write_file", self.path, snapshot.content_hash, "",
                    encoding=snapshot.encoding, source_encoding=snapshot.encoding, expected_byte_hash=snapshot.byte_hash)
            self.released = True
            await self.bridge.write("release", b"release")


_OPERATIONS: dict[str, CommitEditorOperation] = {}
_ROOTS: set[tuple[str, str]] = set()


def get_commit_editor(token, owner):
    operation = _OPERATIONS.get(token)
    if operation is None or operation.owner != owner:
        raise HTTPException(404, "No commit editor belongs to this workspace owner.")
    return operation


async def stream_commit_editor(service, request: GitDeliveryRequest, owner):
    bridge = _Bridge(service)
    scope = (owner[0], owner[3])
    operation = None
    if scope in _ROOTS:
        yield json.dumps({"type": "error", "message": "A Git commit editor is already open for this repository."}) + "\n"
        return
    _ROOTS.add(scope)
    try:
        status = await bridge.status()
        if not status.get("is_git_repo") or status.get("branch") != request.expected_branch:
            raise HTTPException(409, "The Git repository or branch changed. Refresh before committing.")
        if status.get("conflicts"):
            raise HTTPException(409, "Resolve conflicts before opening the commit editor.")
        head, code, _ = await bridge.git("rev-parse", "--verify", "HEAD", allow_failure=True)
        environment = await bridge.prepare(request)
        operation = CommitEditorOperation(uuid4().hex, owner, bridge, status["branch"], head if code == 0 else "")
        _OPERATIONS[operation.token] = operation
        operation.task = asyncio.create_task(bridge.run(request, environment), name="workspace-git-commit-editor")
        while not operation.task.done():
            raw = await bridge.read("ready.json")
            if raw is not None:
                ready = json.loads(raw)
                if ready.get("path") != bridge.path:
                    raise HTTPException(409, "Git requested an unexpected commit message resource.")
                operation.path = bridge.path
                operation.ready = True
                snapshot = await operation.snapshot()
                yield json.dumps({"type": "ready", "token": operation.token, "path": operation.path, "file": snapshot.model_dump()}) + "\n"
                break
            await asyncio.sleep(0.05)
        out, err, code = await operation.task
        yield json.dumps({"type": "completed" if code == 0 else "error", "message": out.strip() if code == 0 else err.strip() or out.strip() or "Commit cancelled.", "exit_code": code}) + "\n"
    except asyncio.CancelledError:
        raise
    except Exception as exc:
        logging.getLogger(__name__).warning("Git commit editor failed", exc_info=True)
        yield json.dumps({"type": "error", "message": str(getattr(exc, "detail", exc))}) + "\n"
    finally:
        with anyio.CancelScope(shield=True):
            if operation is not None:
                _OPERATIONS.pop(operation.token, None)
                if operation.task is not None:
                    operation.task.cancel()
                    await asyncio.gather(operation.task, return_exceptions=True)
            try:
                await bridge.cleanup()
            finally:
                _ROOTS.discard(scope)
