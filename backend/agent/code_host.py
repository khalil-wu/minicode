"""Lazy process host shared by code sessions on the application's event loop."""
from __future__ import annotations

import asyncio
import logging
from pathlib import Path
import shutil
import site
import sys
from uuid import uuid4
from weakref import WeakKeyDictionary

from backend.agent.code_host_protocol import PROTOCOL_VERSION, encode_frame, read_frame
from backend.atomic_io import await_task_despite_cancellation
from backend.runtime_env import sanitized_subprocess_env
from backend.sandbox.seatbelt_defaults import (
    MACOS_MACH_LOOKUP_DEFAULTS,
    MACOS_READ_ONLY_PLATFORM_DEFAULTS,
    MACOS_SEATBELT_IOKIT_ROOT_DOMAIN_POLICY,
    MACOS_SEATBELT_LIBOMP_SHM_POLICY,
    MACOS_SEATBELT_PTY_POLICY,
    MACOS_SEATBELT_SYSCTL_READ_ALLOWLIST,
    MACOS_SEATBELT_SYSCTL_WRITE_ALLOWLIST,
)
from backend.subprocesses import spawn_exec, terminate_process_tree

logger = logging.getLogger(__name__)
HOST_REQUEST_TIMEOUT_SECONDS = 60
HOST_CANCEL_GRACE_SECONDS = 2.0
_REQUIRED_CAPABILITIES = frozenset({"cancel", "session_isolation"})
_MACOS_SEATBELT_EXECUTABLE = "/usr/bin/sandbox-exec"


def _consume_future_exception(done: asyncio.Future) -> None:
    if not done.cancelled():
        try:
            done.exception()
        except Exception:
            pass


def _escape_seatbelt_path(path: Path) -> str:
    return str(path).replace("\\", "\\\\").replace('"', '\\"')


def _build_macos_worker_seatbelt_profile(worker_path: Path) -> str:
    backend_root = worker_path.resolve().parents[1]
    repo_root = backend_root.parent
    read_roots: set[Path] = set()
    candidates: list[Path] = [
        backend_root,
        Path(sys.prefix),
        Path(sys.base_prefix),
        Path(sys.exec_prefix),
        Path(sys.base_exec_prefix),
        Path(sys.executable).parent.parent,
    ]
    try:
        for entry in site.getsitepackages():
            candidates.append(Path(entry))
    except Exception:
        pass
    for candidate in candidates:
        for variant in (candidate, candidate.resolve(strict=False)):
            if str(variant) and str(variant) != "/":
                read_roots.add(variant)

    rules = [
        "(version 1)",
        "(deny default)",
        # Keep an explicit deny before the system framework and read_roots
        # allowlists: on modern macOS, (deny default) alone still allows dyld
        # to dlopen() a readable .so/.dylib outside read_roots.
        "(deny file-map-executable)",
        "(allow process-exec)",
        "(allow process-fork)",
        "(allow signal (target same-sandbox))",
        "(allow process-info* (target same-sandbox))",
        "(allow ipc-posix-sem)",
        MACOS_SEATBELT_LIBOMP_SHM_POLICY,
        MACOS_SEATBELT_PTY_POLICY,
        MACOS_SEATBELT_SYSCTL_READ_ALLOWLIST,
        MACOS_SEATBELT_SYSCTL_WRITE_ALLOWLIST,
        MACOS_SEATBELT_IOKIT_ROOT_DOMAIN_POLICY,
        MACOS_MACH_LOOKUP_DEFAULTS,
        MACOS_READ_ONLY_PLATFORM_DEFAULTS,
        f'(allow file-read* (literal "{_escape_seatbelt_path(repo_root)}"))',
    ]
    for root in sorted(read_roots, key=str):
        escaped = _escape_seatbelt_path(root)
        rules.append(f'(allow file-read* (literal "{escaped}") (subpath "{escaped}"))')
        rules.append(f'(allow file-map-executable (subpath "{escaped}"))')
    # Last-match-wins: enforce no network and no filesystem writes beyond /dev/null.
    rules.append("(deny network*)")
    rules.append("(deny file-write*)")
    rules.append(
        '(allow file-write-data (require-all (path "/dev/null") (vnode-type CHARACTER-DEVICE)))'
    )
    return "\n".join(rules)


def _build_worker_command(worker_path: Path) -> tuple[str, ...]:
    base = (sys.executable, "-I", str(worker_path))
    if sys.platform == "darwin" and Path(_MACOS_SEATBELT_EXECUTABLE).is_file():
        profile = _build_macos_worker_seatbelt_profile(worker_path)
        return (_MACOS_SEATBELT_EXECUTABLE, "-p", profile, *base)
    if sys.platform.startswith("linux"):
        bwrap = shutil.which("bwrap")
        if bwrap:
            return (
                bwrap,
                "--ro-bind",
                "/",
                "/",
                "--dev",
                "/dev",
                "--proc",
                "/proc",
                "--unshare-net",
                "--unshare-pid",
                "--die-with-parent",
                "--",
                *base,
            )
    return base


class CodeHostError(RuntimeError):
    pass


class CodeHostDisconnected(CodeHostError):
    pass


class _Connection:
    def __init__(self, process, *, capabilities: frozenset[str] | None = None):
        self.process = process
        self.capabilities: frozenset[str] = (
            frozenset(capabilities) if capabilities is not None else _REQUIRED_CAPABILITIES
        )
        self.closed = asyncio.Event()
        self.failure: CodeHostDisconnected | None = None
        self._closing = False
        self._next_id = 0
        self._pending: dict[int, asyncio.Future] = {}
        self._write_lock = asyncio.Lock()
        self.stderr = bytearray()
        self._stderr_task = asyncio.create_task(self._read_stderr(), name="code-host-stderr")
        self._reader = asyncio.create_task(self._read(), name="code-host-responses")
        logger.info("Code host started (pid %s)", process.pid)

    @classmethod
    async def start(cls):
        worker_path = Path(__file__).with_name("code_host_worker.py")
        cmd = _build_worker_command(worker_path)
        process = await spawn_exec(
            *cmd,
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            env=sanitized_subprocess_env(),
        )
        try:
            async with asyncio.timeout(30):
                process.stdin.write(encode_frame({"hello": PROTOCOL_VERSION}))
                await process.stdin.drain()
                hello = await read_frame(process.stdout)
                raw_caps = hello.get("capabilities") if isinstance(hello, dict) else None
                if (
                    not isinstance(hello, dict)
                    or hello.get("ready") != PROTOCOL_VERSION
                    or not isinstance(raw_caps, list)
                    or not all(isinstance(cap, str) for cap in raw_caps)
                ):
                    raise CodeHostError("Code host rejected the protocol handshake")
                capabilities = frozenset(raw_caps)
                if not _REQUIRED_CAPABILITIES.issubset(capabilities):
                    raise CodeHostError("Code host rejected the protocol handshake")
        except BaseException:
            if not await terminate_process_tree(process):
                raise CodeHostError(f"Code host startup cleanup remains pending (pid {process.pid})")
            raise
        return cls(process, capabilities=capabilities)

    @property
    def alive(self) -> bool:
        return not self.closed.is_set() and self.process.returncode is None and not self._closing

    async def _read_stderr(self) -> None:
        while chunk := await self.process.stderr.read(4096):
            self.stderr.extend(chunk)
            del self.stderr[:-8192]

    async def _read(self) -> None:
        reason = "Code host closed"
        try:
            while True:
                message = await read_frame(self.process.stdout)
                request_id = message.get("id") if isinstance(message, dict) else None
                future = self._pending.pop(request_id, None)
                if future is None or future.done():
                    continue
                if "error" in message:
                    future.set_exception(CodeHostError(message["error"]))
                else:
                    future.set_result(message["result"])
        except asyncio.CancelledError:
            reason = "Code host controller stopped"
            raise
        except Exception as error:
            reason = f"Code host connection ended ({type(error).__name__}: {error})"
        finally:
            self.failure = CodeHostDisconnected(reason + "; live cells cannot be resumed. Inspect tool outcomes before retrying writes.")
            self.closed.set()
            for future in list(self._pending.values()):
                if not future.done():
                    future.set_exception(self.failure)
            self._pending.clear()
            try:
                self.process.stdin.close()
            except Exception:
                pass
            try:
                await asyncio.wait_for(self.process.wait(), 5)
            except TimeoutError:
                if not await terminate_process_tree(self.process):
                    raise CodeHostError(f"Code host cleanup remains pending (pid {self.process.pid})")
            await asyncio.gather(self._stderr_task, return_exceptions=True)
            if not self._closing and self.stderr:
                logger.warning("Code host stderr: %s", self.stderr.decode("utf-8", errors="replace"))
            logger.info("Code host stopped (pid %s, exit %s)", self.process.pid, self.process.returncode)

    async def _write(self, message: dict) -> None:
        frame = encode_frame(message)
        async with self._write_lock:
            self.process.stdin.write(frame)
            await self.process.stdin.drain()

    async def request(self, method: str, **payload):
        if not self.alive:
            raise self.failure or CodeHostDisconnected("Code host has closed")
        self._next_id += 1
        request_id = self._next_id
        frame = encode_frame({"id": request_id, "method": method, **payload})
        future = asyncio.get_running_loop().create_future()
        self._pending[request_id] = future
        sent = False
        try:
            async with asyncio.timeout(HOST_REQUEST_TIMEOUT_SECONDS):
                async with self._write_lock:
                    self.process.stdin.write(frame)
                    sent = True
                    await self.process.stdin.drain()
                return await asyncio.shield(future)
        except TimeoutError:
            future.add_done_callback(_consume_future_exception)
            # For a slow/hung single cell step, attempt targeted cancellation first so
            # unrelated sessions sharing the worker are not terminated. Only reap the
            # worker process if it fails to respond to cancellation (frozen host).
            if method == "step" and sent and self.alive:
                grace = min(HOST_CANCEL_GRACE_SECONDS, max(0.05, float(HOST_REQUEST_TIMEOUT_SECONDS)))
                try:
                    async with asyncio.timeout(grace):
                        await self._write({"cancel": request_id})
                        try:
                            await asyncio.shield(future)
                        except CodeHostError:
                            pass
                    if self.alive:
                        raise CodeHostError(
                            "Code host cell step timed out and was cancelled without interrupting other sessions."
                        )
                except CodeHostError:
                    raise
                except (TimeoutError, OSError):
                    pass
            try:
                self.process.stdin.close()
            except Exception:
                pass
            if not await terminate_process_tree(self.process):
                raise CodeHostError(f"Unresponsive code host cleanup remains pending (pid {self.process.pid})")
            await asyncio.shield(self._reader)
            raise CodeHostDisconnected("Code host request timed out; the process was terminated. Inspect completed tool outcomes before retrying writes.")
        except asyncio.CancelledError:
            # Keep the reply owned after the caller stops observing it. The
            # subsequent cell close waits for V8 cancellation to complete.
            if not sent:
                self._pending.pop(request_id, None)
                raise
            future.add_done_callback(_consume_future_exception)
            if self.alive and method == "step":
                await self._write({"cancel": request_id})
            raise
        except OSError:
            future.add_done_callback(_consume_future_exception)
            try:
                self.process.stdin.close()
            except Exception:
                pass
            raise

    async def aclose(self) -> None:
        self._closing = True
        try:
            self.process.stdin.close()
        except Exception:
            pass
        await asyncio.shield(self._reader)


class CodeHost:
    def __init__(self):
        self.sessions: set[CodeHostSession] = set()
        self._connection: _Connection | None = None
        self._connecting: asyncio.Task | None = None

    async def _connect(self) -> _Connection:
        if self._connection is not None:
            await self._connection.aclose()
        self._connection = await _Connection.start()
        return self._connection

    async def connection(self) -> _Connection:
        if self._connection is not None and self._connection.alive:
            return self._connection
        if self._connecting is None or self._connecting.done():
            self._connecting = asyncio.create_task(self._connect(), name="code-host-start")
        return await asyncio.shield(self._connecting)

    async def release(self, session: CodeHostSession) -> None:
        self.sessions.discard(session)
        if not self.sessions:
            if self._connecting is not None:
                await asyncio.gather(self._connecting, return_exceptions=True)
            if not self.sessions and self._connection is not None:
                closing = self._connection
                await closing.aclose()
                if not self.sessions and self._connection is closing:
                    self._connection = None
                    self._connecting = None


_hosts: WeakKeyDictionary = WeakKeyDictionary()


class CodeHostSession:
    def __init__(self, *, limits: dict | None = None):
        self.host = _hosts.setdefault(asyncio.get_running_loop(), CodeHost())
        self.host.sessions.add(self)
        self._limits: dict | None = dict(limits) if limits else None
        self._binding: tuple[_Connection, str] | None = None
        self._lock = asyncio.Lock()
        self._close_task: asyncio.Task | None = None

    async def binding(self) -> tuple[_Connection, str]:
        async with self._lock:
            if self._close_task is not None:
                raise CodeHostError("Code host session has closed")
            if self._binding is None or not self._binding[0].alive:
                connection = await self.host.connection()
                session_id = "session_" + uuid4().hex
                # Retain the binding before dispatch so cancellation also
                # closes a remotely accepted, locally unobserved open.
                self._binding = (connection, session_id)
                open_payload: dict = {"session": session_id}
                if self._limits and "session_resource_limits" in connection.capabilities:
                    open_payload["limits"] = dict(self._limits)
                opening = asyncio.create_task(connection.request("open", **open_payload), name="code-host-session-open")
                try:
                    await asyncio.shield(opening)
                except asyncio.CancelledError:
                    try:
                        await await_task_despite_cancellation(opening)
                    except BaseException:
                        self._binding = None
                    raise
                except BaseException:
                    self._binding = None
                    raise
            return self._binding

    def cell(self, *, limits: dict | None = None) -> HostedCodeVM:
        return HostedCodeVM(self, limits=limits)

    async def _close(self) -> None:
        async with self._lock:
            try:
                if self._binding is not None:
                    connection, session_id = self._binding
                    if connection.alive:
                        await connection.request("shutdown", session=session_id)
                    else:
                        await connection.aclose()
            finally:
                await self.host.release(self)

    async def aclose(self) -> None:
        if self._close_task is None:
            self._close_task = asyncio.create_task(self._close(), name="code-host-session-close")
        try:
            await asyncio.shield(self._close_task)
        except asyncio.CancelledError:
            await await_task_despite_cancellation(self._close_task)
            raise


class HostedCodeVM:
    def __init__(self, session: CodeHostSession, *, limits: dict | None = None):
        self.session = session
        self.id = "isolate_" + uuid4().hex
        self._limits: dict | None = dict(limits) if limits else None
        self._binding: tuple[_Connection, str] | None = None
        self._closed = False
        self._close_task: asyncio.Task | None = None
        self._created = False

    async def _prepare(self) -> None:
        self._binding = await self.session.binding()
        connection, session_id = self._binding
        create_payload: dict = {"session": session_id, "cell": self.id}
        if self._limits and "session_resource_limits" in connection.capabilities:
            create_payload["limits"] = dict(self._limits)
        try:
            await connection.request("create", **create_payload)
        except BaseException:
            if not self._created:
                self._binding = None
            raise
        self._created = True

    async def step(self, operation: str = "", payload=None) -> dict:
        if self._closed:
            raise CodeHostError("Code cell has closed")
        if self._binding is None:
            opening = asyncio.create_task(self._prepare(), name="code-host-cell-open")
            try:
                await asyncio.shield(opening)
            except asyncio.CancelledError:
                await await_task_despite_cancellation(opening)
                raise
        connection, session_id = self._binding
        return await connection.request("step", session=session_id, cell=self.id, operation=operation, payload=payload)

    async def wait_failure(self) -> None:
        connection, _ = self._binding
        await connection.closed.wait()
        raise connection.failure

    async def aclose(self) -> None:
        if self._close_task is None:
            self._closed = True
            self._close_task = asyncio.create_task(self._close(), name="code-host-cell-close")
        try:
            await asyncio.shield(self._close_task)
        except asyncio.CancelledError:
            await await_task_despite_cancellation(self._close_task)
            raise

    async def _close(self) -> None:
        if self._binding is not None:
            connection, session_id = self._binding
            if connection.alive and self._created:
                await connection.request("close", session=session_id, cell=self.id)
            elif not connection.alive:
                await connection.aclose()
