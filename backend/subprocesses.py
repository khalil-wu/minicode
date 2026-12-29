from __future__ import annotations

import asyncio
import inspect
import logging
import os
import signal
import subprocess
import sys
from collections.abc import Mapping
from contextlib import suppress
from typing import Any, Callable

import psutil

from backend.atomic_io import await_task_despite_cancellation

logger = logging.getLogger(__name__)


class SubprocessOutputLimitError(RuntimeError):
    """A subprocess stream exceeded its in-memory transport boundary.

    ``captured`` contains exactly the complete bytes retained before the cap.
    Callers must not treat it as a complete command result.  Search-style
    callers get a fail-closed exception instead of silently returning partial
    output.
    """

    # Proof-of-exit evidence for the tree that was killed on overflow; see
    # ``record_unproven_cleanup``.
    cleanup_pending: bool = False
    cleanup_reason: str = ""

    def __init__(self, *, stream_name: str, limit_bytes: int, captured: bytes):
        self.stream_name = stream_name
        self.limit_bytes = limit_bytes
        self.captured = captured
        super().__init__(
            f"{self.stream_name} exceeded the {self.limit_bytes}-byte "
            "subprocess output limit"
        )


class SubprocessTimeoutError(asyncio.TimeoutError):
    """A bounded subprocess wait timed out and carries the teardown verdict.

    Subclasses :class:`asyncio.TimeoutError` so existing ``except TimeoutError``
    callers keep working while callers that own recovery can read
    ``cleanup_pending``.
    """

    cleanup_pending: bool = False
    cleanup_reason: str = ""


def record_unproven_cleanup(
    exc: BaseException,
    *,
    reaped: bool,
    proc: asyncio.subprocess.Process | subprocess.Popen[Any],
) -> None:
    """Attach ``terminate_process_tree``'s verdict to a propagating exception.

    ``False`` from :func:`terminate_process_tree` means the tree may still be
    running, so the caller owns an unfinished cleanup.  Dropping that bool at
    the wrapper boundary left callers unable to distinguish "tree reaped" from
    "tree still running"; the evidence now travels with the exception the same
    way ``terminal/session.py`` and ``preview/launcher.py`` keep it for their
    direct calls.
    """

    pid = getattr(proc, "pid", None)
    exc.cleanup_pending = not reaped  # type: ignore[attr-defined]
    exc.cleanup_reason = (  # type: ignore[attr-defined]
        "" if reaped else f"subprocess_tree_survived_kill:pid={pid}"
    )
    exc.cleanup_receipt = {  # type: ignore[attr-defined]
        "resource_kind": "process",
        "resource_id": str(pid) if pid is not None else "",
        "reason": exc.cleanup_reason,
        "requested": True,
        "acknowledged": True,
        "completed": reaped,
        "pending": 0 if reaped else 1,
        "manual_recovery_required": not reaped,
    }


def process_group_kwargs() -> dict[str, Any]:
    if os.name == "nt":
        return {
            "creationflags": (
                subprocess.CREATE_NEW_PROCESS_GROUP
                | getattr(subprocess, "CREATE_NO_WINDOW", 0)
            )
        }
    return {"start_new_session": True}


def _macos_process_group_members(process_group_id: int) -> list[int]:
    import ctypes

    libproc = ctypes.CDLL("/usr/lib/libproc.dylib", use_errno=True)
    list_members = libproc.proc_listpgrppids
    list_members.argtypes = (ctypes.c_int, ctypes.c_void_p, ctypes.c_int)
    list_members.restype = ctypes.c_int
    capacity = 16
    while True:
        members = (ctypes.c_int * capacity)()
        count = list_members(process_group_id, members, ctypes.sizeof(members))
        if count < 0:
            error = ctypes.get_errno()
            raise OSError(error, os.strerror(error))
        if count < capacity:
            return list(members[:count])
        capacity *= 2


def signal_process_group(process_group_id: int, signal_number: int) -> bool:
    """Signal the captured group using codex-utils-pty's macOS ownership path."""
    if not 0 < process_group_id <= 2**31 - 1:
        raise ValueError("invalid process group ID")
    try:
        os.killpg(process_group_id, signal_number)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        if sys.platform != "darwin":
            raise

    # macOS may deny a group signal while allowing signals to its members.
    # Keep the original PGID after the leader exits and signal descendants first.
    members = _macos_process_group_members(process_group_id)
    members.sort(key=lambda process_id: process_id == process_group_id)
    signalled = False
    first_error = None
    for process_id in members:
        if process_id <= 0:
            continue
        try:
            current_group_id = os.getpgid(process_id)
        except ProcessLookupError:
            continue
        except OSError as error:
            if first_error is None:
                first_error = error
            continue
        if current_group_id != process_group_id:
            continue
        try:
            os.kill(process_id, signal_number)
            signalled = True
        except ProcessLookupError:
            continue
        except OSError as error:
            if first_error is None:
                first_error = error
    if signalled:
        return True
    if first_error is not None:
        raise first_error
    return False


class _ExitCallbackProtocol(asyncio.subprocess.SubprocessStreamProtocol):
    def __init__(self, on_exit: Callable[[], None], *, limit: int, loop: asyncio.AbstractEventLoop):
        super().__init__(limit, loop)
        self._on_exit = on_exit

    def process_exited(self) -> None:
        super().process_exited()
        self._on_exit()


async def _spawn_with_exit_callback(
    *args: str, shell: bool, on_exit: Callable[[], None], **kwargs: Any,
) -> asyncio.subprocess.Process:
    loop = asyncio.get_running_loop()
    protocol = _ExitCallbackProtocol(on_exit, limit=kwargs.pop("limit", 64 * 1024), loop=loop)
    for stream in ("stdin", "stdout", "stderr"):
        kwargs.setdefault(stream, None)
    spawn = loop.subprocess_shell if shell else loop.subprocess_exec
    transport, _ = await spawn(lambda: protocol, *args, **kwargs)
    return asyncio.subprocess.Process(transport, protocol, loop)


class _ReadPipeProtocol(asyncio.StreamReaderProtocol):
    def eof_received(self) -> bool | None:
        result = super().eof_received()
        if self._transport is not None and not self._transport.is_closing():
            self._transport.close()
        return result


class _WritePipeProtocol(asyncio.streams.FlowControlMixin):
    def __init__(self, loop: asyncio.AbstractEventLoop) -> None:
        super().__init__(loop=loop)
        self._closed = loop.create_future()
        self._transport: asyncio.BaseTransport | None = None

    def connection_made(self, transport: asyncio.BaseTransport) -> None:
        self._transport = transport

    def connection_lost(self, exc: BaseException | None) -> None:
        if not self._closed.done():
            if exc is None:
                self._closed.set_result(None)
            else:
                self._closed.set_exception(exc)
        super().connection_lost(exc)

    def _get_close_waiter(self, stream: Any) -> asyncio.Future[None]:
        return self._closed


class _PosixPipeTransportProxy:
    def __init__(self, inner: Any, pipes: dict[int, asyncio.BaseTransport]) -> None:
        self._inner = inner
        self._pipes = pipes

    def get_pipe_transport(self, fd: int) -> Any:
        if fd in self._pipes:
            return self._pipes[fd]
        return self._inner.get_pipe_transport(fd)

    def close(self) -> Any:
        for pipe in self._pipes.values():
            with suppress(Exception):
                pipe.close()
        return self._inner.close()

    def __getattr__(self, name: str) -> Any:
        return getattr(self._inner, name)


def _uses_uvloop_socketpair_pipes(
    loop: asyncio.AbstractEventLoop,
    kwargs: Mapping[str, Any],
    *,
    posix_pipes: bool = False,
) -> bool:
    return (
        posix_pipes
        and sys.platform.startswith("linux")
        and type(loop).__module__.startswith("uvloop")
        and any(kwargs.get(stream) == asyncio.subprocess.PIPE for stream in ("stdin", "stdout", "stderr"))
    )


async def _spawn_with_posix_pipes(
    *args: str,
    shell: bool,
    on_exit: Callable[[], None] | None = None,
    **kwargs: Any,
) -> asyncio.subprocess.Process:
    """Spawn a subprocess with real POSIX pipe() FIFOs instead of uvloop socketpairs.

    uvloop/libuv implements subprocess PIPE stdio via socketpair(AF_UNIX, SOCK_STREAM).
    Inside Linux Bubblewrap seccomp restricted mode, getsockname/getsockopt return EPERM,
    causing Node.js libuv uv_guess_handle(0) to return UV_UNKNOWN_HANDLE and treat stdin
    as an already-ended dummy stream. Real os.pipe() descriptors are S_IFIFO and never
    touch socket syscalls.
    """
    loop = asyncio.get_running_loop()
    limit = kwargs.pop("limit", 64 * 1024)
    stdin = kwargs.pop("stdin", None)
    stdout = kwargs.pop("stdout", None)
    stderr = kwargs.pop("stderr", None)
    child_fds: list[int] = []
    parent_stdin_w: int | None = None
    parent_stdout_r: int | None = None
    parent_stderr_r: int | None = None
    spawn_kwargs = dict(kwargs)
    try:
        if stdin == asyncio.subprocess.PIPE:
            r_fd, w_fd = os.pipe()
            child_fds.append(r_fd)
            parent_stdin_w = w_fd
            spawn_kwargs["stdin"] = r_fd
        else:
            spawn_kwargs["stdin"] = stdin

        stdout_w_fd: int | None = None
        if stdout == asyncio.subprocess.PIPE:
            r_fd, w_fd = os.pipe()
            child_fds.append(w_fd)
            stdout_w_fd = w_fd
            parent_stdout_r = r_fd
            spawn_kwargs["stdout"] = w_fd
        else:
            spawn_kwargs["stdout"] = stdout

        if stderr == asyncio.subprocess.PIPE:
            r_fd, w_fd = os.pipe()
            child_fds.append(w_fd)
            parent_stderr_r = r_fd
            spawn_kwargs["stderr"] = w_fd
        elif stderr == asyncio.subprocess.STDOUT and stdout_w_fd is not None:
            spawn_kwargs["stderr"] = stdout_w_fd
        else:
            spawn_kwargs["stderr"] = stderr

        protocol = (
            _ExitCallbackProtocol(on_exit, limit=limit, loop=loop)
            if on_exit is not None
            else asyncio.subprocess.SubprocessStreamProtocol(limit=limit, loop=loop)
        )
        spawn = loop.subprocess_shell if shell else loop.subprocess_exec
        transport, _ = await spawn(lambda: protocol, *args, **spawn_kwargs)
    except BaseException:
        for fd in child_fds:
            with suppress(OSError):
                os.close(fd)
        for fd in (parent_stdin_w, parent_stdout_r, parent_stderr_r):
            if fd is not None:
                with suppress(OSError):
                    os.close(fd)
        raise

    for fd in child_fds:
        with suppress(OSError):
            os.close(fd)

    pipes: dict[int, asyncio.BaseTransport] = {}
    stdin_writer: asyncio.StreamWriter | None = None
    stdout_reader: asyncio.StreamReader | None = None
    stderr_reader: asyncio.StreamReader | None = None
    unowned_files: list[Any] = []
    # uvloop's UVSocketHandle._close() calls uv_close() (which closes the OS fd)
    # and then calls self._fileobj.close(). Passing closefd=False prevents a
    # double-close race (EBADF / SIGABRT) while libuv still closes the fd once.
    is_uvloop = type(loop).__module__.startswith("uvloop")
    closefd = not is_uvloop
    try:
        if parent_stdin_w is not None:
            w_file = os.fdopen(parent_stdin_w, "wb", buffering=0, closefd=closefd)
            parent_stdin_w = None
            if closefd:
                unowned_files.append(w_file)
            w_proto = _WritePipeProtocol(loop)
            w_transport, _ = await loop.connect_write_pipe(lambda: w_proto, w_file)
            if closefd:
                unowned_files.remove(w_file)
            pipes[0] = w_transport
            stdin_writer = asyncio.StreamWriter(w_transport, w_proto, None, loop)
        if parent_stdout_r is not None:
            r_file = os.fdopen(parent_stdout_r, "rb", buffering=0, closefd=closefd)
            parent_stdout_r = None
            if closefd:
                unowned_files.append(r_file)
            stdout_reader = asyncio.StreamReader(limit=limit, loop=loop)
            r_proto = _ReadPipeProtocol(stdout_reader, loop=loop)
            r_transport, _ = await loop.connect_read_pipe(lambda: r_proto, r_file)
            if closefd:
                unowned_files.remove(r_file)
            pipes[1] = r_transport
        if parent_stderr_r is not None:
            r_file = os.fdopen(parent_stderr_r, "rb", buffering=0, closefd=closefd)
            parent_stderr_r = None
            if closefd:
                unowned_files.append(r_file)
            stderr_reader = asyncio.StreamReader(limit=limit, loop=loop)
            r_proto = _ReadPipeProtocol(stderr_reader, loop=loop)
            r_transport, _ = await loop.connect_read_pipe(lambda: r_proto, r_file)
            if closefd:
                unowned_files.remove(r_file)
            pipes[2] = r_transport
    except BaseException:
        for file_obj in unowned_files:
            with suppress(OSError):
                file_obj.close()
        for pipe in pipes.values():
            with suppress(Exception):
                pipe.close()
        for fd in (parent_stdin_w, parent_stdout_r, parent_stderr_r):
            if fd is not None:
                with suppress(OSError):
                    os.close(fd)
        with suppress(Exception):
            transport.kill()
        with suppress(Exception):
            transport.close()
        raise

    proxy = _PosixPipeTransportProxy(transport, pipes)
    proc = asyncio.subprocess.Process(proxy, protocol, loop)
    if stdin_writer is not None:
        proc.stdin = stdin_writer
    if stdout_reader is not None:
        proc.stdout = stdout_reader
    if stderr_reader is not None:
        proc.stderr = stderr_reader
    return proc


async def spawn_exec(
    *args: str,
    on_exit: Callable[[], None] | None = None,
    posix_pipes: bool = False,
    **kwargs: Any,
) -> asyncio.subprocess.Process:
    group_options = process_group_kwargs()
    if "creationflags" in kwargs and "creationflags" in group_options:
        group_options["creationflags"] |= kwargs["creationflags"]
    kwargs.update(group_options)
    if _uses_uvloop_socketpair_pipes(asyncio.get_running_loop(), kwargs, posix_pipes=posix_pipes):
        return await _spawn_with_posix_pipes(*args, shell=False, on_exit=on_exit, **kwargs)
    if on_exit is not None:
        return await _spawn_with_exit_callback(*args, shell=False, on_exit=on_exit, **kwargs)
    return await asyncio.create_subprocess_exec(*args, **kwargs)


async def spawn_shell(
    command: str,
    *,
    on_exit: Callable[[], None] | None = None,
    posix_pipes: bool = False,
    **kwargs: Any,
) -> asyncio.subprocess.Process:
    group_options = process_group_kwargs()
    if "creationflags" in kwargs and "creationflags" in group_options:
        group_options["creationflags"] |= kwargs["creationflags"]
    kwargs.update(group_options)
    if _uses_uvloop_socketpair_pipes(asyncio.get_running_loop(), kwargs, posix_pipes=posix_pipes):
        return await _spawn_with_posix_pipes(command, shell=True, on_exit=on_exit, **kwargs)
    if on_exit is not None:
        return await _spawn_with_exit_callback(command, shell=True, on_exit=on_exit, **kwargs)
    return await asyncio.create_subprocess_shell(command, **kwargs)


def _proc_returncode(
    proc: asyncio.subprocess.Process | subprocess.Popen[Any],
) -> int | None:
    if isinstance(proc, asyncio.subprocess.Process):
        return proc.returncode
    if hasattr(proc, "poll"):
        with suppress(Exception):
            return proc.poll()
    return getattr(proc, "returncode", None)


async def _wait_direct_child(
    proc: asyncio.subprocess.Process | subprocess.Popen[Any],
    *,
    timeout: float,
) -> bool:
    if _proc_returncode(proc) is not None:
        return True
    if isinstance(proc, asyncio.subprocess.Process) or inspect.iscoroutinefunction(
        getattr(proc, "wait", None)
    ):
        try:
            await asyncio.wait_for(asyncio.shield(proc.wait()), timeout=max(0.0, timeout))
            return True
        except Exception:
            return _proc_returncode(proc) is not None
    # Poll synchronous Popen handles on the event loop instead of spawning
    # uninterruptible worker threads blocked inside proc.wait().
    loop = asyncio.get_running_loop()
    deadline = loop.time() + max(0.0, timeout)
    while True:
        if _proc_returncode(proc) is not None:
            return True
        if loop.time() >= deadline:
            return False
        await asyncio.sleep(min(0.02, max(0.0, deadline - loop.time())))


def _unix_pid_exists(pid: int) -> bool:
    try:
        os.kill(pid, 0)
        return True
    except PermissionError:
        return True
    except ProcessLookupError:
        return False


async def terminate_process_tree(
    proc: asyncio.subprocess.Process | subprocess.Popen[Any],
) -> bool:
    """Terminate the process tree and report whether its exit is proven.

    ``False`` means the tree may still be running: callers own an unfinished
    cleanup and must keep their recovery evidence instead of reporting a
    completed teardown.
    """
    pid = getattr(proc, "pid", None)
    direct_returncode = _proc_returncode(proc)
    tree_reaped = True
    try:
        if pid is None:
            # Test doubles and threaded fallbacks may expose only the small
            # Popen-like surface.  Preserve cancellation semantics by using
            # their direct-child kill hook when no process-tree identity is
            # available; real spawned processes always take the tree/group
            # path below.
            if direct_returncode is None:
                with suppress(Exception):
                    proc.kill()
        elif os.name == "nt":
            if direct_returncode is not None:
                # Direct child already exited and was reaped; never taskkill a
                # PID that the OS may have reused for an unrelated process.
                return True

            def kill_windows_tree() -> bool:
                try:
                    parent = psutil.Process(pid)
                    descendants = parent.children(recursive=True)
                except psutil.NoSuchProcess:
                    return True
                owned_tree = [*descendants, parent]
                taskkill_flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
                try:
                    completed = subprocess.run(
                        ["taskkill", "/PID", str(pid), "/T", "/F"],
                        stdin=subprocess.DEVNULL,
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL,
                        timeout=5.0,
                        check=False,
                        creationflags=taskkill_flags,
                    )
                    if completed.returncode == 0:
                        # ConPTY can retain descendants after the wrapper's
                        # taskkill reports success. Prove exit for the captured
                        # process identities before releasing their owner.
                        _, alive = psutil.wait_procs(owned_tree, timeout=3.0)
                        if not alive:
                            return True
                except (OSError, subprocess.TimeoutExpired):
                    pass

                # Keep the original identities: an exited wrapper no longer
                # supplies a process tree, and its PID can be reused.
                for process in [*reversed(descendants), parent]:
                    with suppress(psutil.NoSuchProcess, psutil.AccessDenied):
                        process.kill()
                _, alive = psutil.wait_procs(owned_tree, timeout=3.0)
                return not alive

            tree_reaped = await asyncio.to_thread(kill_windows_tree)
        else:
            if direct_returncode is not None:
                # If the direct child was already reaped and the PID now belongs
                # to a live process, the OS reused that PID — never signal it.
                if _unix_pid_exists(pid) or not signal_process_group(pid, 0):
                    return True
            # Pi and Codex give cooperative processes a bounded grace period
            # before forcing the process group down. This lets git, databases,
            # and build tools flush their own transactional state.
            loop = asyncio.get_running_loop()

            def _poll_direct_child() -> None:
                if not isinstance(proc, asyncio.subprocess.Process) and hasattr(proc, "poll"):
                    with suppress(Exception):
                        proc.poll()

            signal_process_group(pid, signal.SIGTERM)
            deadline = loop.time() + 3.0
            try:
                while loop.time() < deadline:
                    await asyncio.sleep(0.05)
                    _poll_direct_child()
                    if not signal_process_group(pid, 0):
                        break
                else:
                    signal_process_group(pid, signal.SIGKILL)
                    with suppress(Exception):
                        await _wait_direct_child(proc, timeout=0.2)
                    kill_deadline = loop.time() + 0.5
                    while True:
                        _poll_direct_child()
                        if not signal_process_group(pid, 0):
                            break
                        if loop.time() >= kill_deadline:
                            tree_reaped = False
                            break
                        await asyncio.sleep(0.02)
            except asyncio.CancelledError:
                # Cancellation during the SIGTERM grace period or SIGKILL drain
                # must NEVER abandon the process tree alive: immediately escalate
                # to SIGKILL and attempt direct child reaping before re-raising.
                with suppress(ProcessLookupError, PermissionError, OSError):
                    signal_process_group(pid, signal.SIGKILL)
                _poll_direct_child()
                if _proc_returncode(proc) is None:
                    with suppress(Exception):
                        proc.kill()
                    _poll_direct_child()
                raise
    except ProcessLookupError:
        # The group is already gone; only the direct child still needs reaping.
        pass
    except (PermissionError, OSError):
        tree_reaped = False
        if _proc_returncode(proc) is None:
            with suppress(ProcessLookupError):
                proc.kill()
    child_reaped = False
    try:
        child_reaped = await _wait_direct_child(proc, timeout=2.0)
    except asyncio.CancelledError:
        if _proc_returncode(proc) is None:
            with suppress(Exception):
                proc.kill()
        raise
    except Exception:
        child_reaped = _proc_returncode(proc) is not None
    if not (tree_reaped and child_reaped):
        # Logged here so an unfinished teardown leaves evidence even for callers
        # whose own error path already reported a timeout or cancellation.
        logger.warning(
            "Process tree (pid %s) could not be proven terminated "
            "(tree_reaped=%s child_reaped=%s)",
            pid,
            tree_reaped,
            child_reaped,
        )
    return tree_reaped and child_reaped


async def _terminate_and_drain_operation(
    proc: asyncio.subprocess.Process,
    operation: asyncio.Task[Any],
    *,
    cancel_first: bool,
) -> bool:
    """Finish process-tree termination and operation drain even across repeated cancellations."""
    reaped = await await_task_despite_cancellation(
        asyncio.create_task(terminate_process_tree(proc))
    )
    if cancel_first and not operation.done():
        operation.cancel()
    with suppress(asyncio.CancelledError, Exception):
        await await_task_despite_cancellation(
            asyncio.create_task(asyncio.wait_for(asyncio.shield(operation), timeout=2.0))
        )
    if not operation.done():
        operation.cancel()
        with suppress(asyncio.CancelledError, Exception):
            await await_task_despite_cancellation(
                asyncio.create_task(asyncio.wait_for(asyncio.shield(operation), timeout=1.0))
            )
    return reaped


async def communicate(
    proc: asyncio.subprocess.Process,
    input_data: bytes | None = None,
    *,
    timeout: float | None = None,
) -> tuple[bytes, bytes]:
    operation = asyncio.create_task(
        proc.communicate() if input_data is None else proc.communicate(input_data)
    )
    try:
        if timeout is None:
            return await operation
        done, _ = await asyncio.wait({operation}, timeout=max(0.0, timeout))
        if operation in done:
            return operation.result()
        reaped = await _terminate_and_drain_operation(proc, operation, cancel_first=False)
        timed_out = SubprocessTimeoutError()
        record_unproven_cleanup(timed_out, reaped=reaped, proc=proc)
        raise timed_out
    except asyncio.CancelledError as exc:
        reaped = await _terminate_and_drain_operation(proc, operation, cancel_first=True)
        record_unproven_cleanup(exc, reaped=reaped, proc=proc)
        raise


async def _read_bounded_stream(
    stream: asyncio.StreamReader | None,
    *,
    stream_name: str,
    limit_bytes: int,
) -> bytes:
    """Drain one child stream without ever retaining more than ``limit_bytes``.

    Reading stdout and stderr in separate tasks is important: a child that
    fills either pipe must not deadlock while the other pipe is being drained.
    The extra byte requested at the boundary lets us distinguish an exact-cap
    result from output that continued past the cap.
    """

    if stream is None:
        return b""
    cap = max(0, int(limit_bytes))
    chunks: list[bytes] = []
    retained = 0
    while True:
        remaining = cap - retained
        chunk = await stream.read(min(64 * 1024, remaining + 1))
        if not chunk:
            return b"".join(chunks)
        if len(chunk) > remaining:
            if remaining > 0:
                chunks.append(chunk[:remaining])
            raise SubprocessOutputLimitError(
                stream_name=stream_name,
                limit_bytes=cap,
                captured=b"".join(chunks),
            )
        chunks.append(chunk)
        retained += len(chunk)


async def write_process_stdin(
    proc: asyncio.subprocess.Process,
    input_data: bytes | None,
) -> None:
    stdin = proc.stdin
    if stdin is None:
        return
    try:
        if input_data:
            stdin.write(input_data)
            await stdin.drain()
    except (BrokenPipeError, ConnectionResetError):
        # Match Process.communicate: a child may stop reading before exiting.
        pass
    finally:
        with suppress(Exception):
            stdin.close()
        with suppress(Exception):
            await stdin.wait_closed()


async def _bounded_communicate_operation(
    proc: asyncio.subprocess.Process,
    input_data: bytes | None,
    *,
    stdout_limit_bytes: int,
    stderr_limit_bytes: int,
) -> tuple[bytes, bytes]:
    stdout_task = asyncio.create_task(
        _read_bounded_stream(
            proc.stdout,
            stream_name="stdout",
            limit_bytes=stdout_limit_bytes,
        )
    )
    stderr_task = asyncio.create_task(
        _read_bounded_stream(
            proc.stderr,
            stream_name="stderr",
            limit_bytes=stderr_limit_bytes,
        )
    )
    stdin_task = asyncio.create_task(write_process_stdin(proc, input_data))
    wait_task = asyncio.create_task(proc.wait())
    tasks = (stdout_task, stderr_task, stdin_task, wait_task)
    try:
        stdout, stderr, _stdin_done, _returncode = await asyncio.gather(*tasks)
        return stdout, stderr
    finally:
        for task in tasks:
            if not task.done():
                task.cancel()
        with suppress(asyncio.CancelledError, Exception):
            await asyncio.gather(*tasks, return_exceptions=True)


async def communicate_bounded(
    proc: asyncio.subprocess.Process,
    input_data: bytes | None = None,
    *,
    timeout: float | None = None,
    stdout_limit_bytes: int,
    stderr_limit_bytes: int,
) -> tuple[bytes, bytes]:
    """Communicate with a child using independent bounded stdout/stderr caps.

    The process is terminated as a tree on timeout, cancellation, or output
    overflow.  Overflow is deliberately surfaced as
    :class:`SubprocessOutputLimitError`; callers must not present the retained
    prefix as a successful or complete result.
    """

    operation = asyncio.create_task(
        _bounded_communicate_operation(
            proc,
            input_data,
            stdout_limit_bytes=stdout_limit_bytes,
            stderr_limit_bytes=stderr_limit_bytes,
        )
    )
    try:
        if timeout is None:
            return await operation
        done, _ = await asyncio.wait({operation}, timeout=max(0.0, timeout))
        if operation in done:
            return operation.result()
        reaped = await _terminate_and_drain_operation(proc, operation, cancel_first=False)
        timed_out = SubprocessTimeoutError()
        record_unproven_cleanup(timed_out, reaped=reaped, proc=proc)
        raise timed_out
    except SubprocessOutputLimitError as exc:
        reaped = await _terminate_and_drain_operation(proc, operation, cancel_first=False)
        record_unproven_cleanup(exc, reaped=reaped, proc=proc)
        raise
    except asyncio.CancelledError as exc:
        reaped = await _terminate_and_drain_operation(proc, operation, cancel_first=True)
        record_unproven_cleanup(exc, reaped=reaped, proc=proc)
        raise


def decode_process_output(data: bytes | None) -> str:
    return (data or b"").decode("utf-8", errors="replace")
