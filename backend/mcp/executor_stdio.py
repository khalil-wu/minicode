"""MCP SDK byte streams for an executor-managed stdio server."""
from __future__ import annotations

import logging
from contextlib import asynccontextmanager
from typing import Any, Awaitable, Callable

import anyio
from mcp import types
from mcp.shared.message import SessionMessage

from backend.environments import ExecutorEventsLagged, ExecutorProtocolError

logger = logging.getLogger(__name__)
MAX_STDOUT_LINE_BYTES = 8 * 1024 * 1024
MAX_STDERR_LINE_BYTES = 1024 * 1024


class CuaHostRequestCancellation:
    """Cancellation and terminal delivery belong to the original dispatcher."""

    def __init__(self, scope: anyio.CancelScope):
        self._scope = scope
        self._finished = anyio.Event()
        self._failure: BaseException | None = None
        self._done_callbacks: list[Any] = []

    def cancel(self) -> None:
        if not self._finished.is_set():
            self._scope.cancel()

    async def wait_finished(self) -> None:
        await self._finished.wait()
        if self._failure is not None:
            raise self._failure

    def add_done_callback(self, callback: Any) -> None:
        if self._finished.is_set():
            callback(self._failure)
            return
        self._done_callbacks.append(callback)

    def _complete(self, failure: BaseException | None) -> None:
        self._failure = failure
        self._finished.set()
        callbacks = self._done_callbacks
        self._done_callbacks = []
        for callback in callbacks:
            callback(failure)


class _Lines:
    def __init__(self, maximum: int):
        self.maximum = maximum
        self.buffer = bytearray()
        self.pending = 0
        self.oversized = False

    def discard_pending_line(self) -> None:
        """Drop only the incomplete trailing line while keeping complete lines intact."""
        last_newline = self.buffer.rfind(b"\n")
        if last_newline >= 0:
            del self.buffer[last_newline + 1 :]
        else:
            self.buffer.clear()
        self.pending = 0

    def feed(self, chunk: bytes) -> bool:
        if self.oversized:
            return False
        for index, segment in enumerate(chunk.split(b"\n")):
            if index:
                self.buffer.extend(b"\n")
                self.pending = 0
            if self.pending + len(segment) > self.maximum:
                self.discard_pending_line()
                self.oversized = True
                return False
            self.buffer.extend(segment)
            self.pending += len(segment)
        return True

    def take(self, *, partial: bool = False) -> bytes | None:
        at = self.buffer.find(b"\n")
        if at >= 0:
            line = bytes(self.buffer[:at])
            del self.buffer[:at + 1]
            return line.removesuffix(b"\r")
        if partial and self.buffer:
            line = bytes(self.buffer)
            self.buffer.clear()
            self.pending = 0
            return line.removesuffix(b"\r")
        return None


class _ProcessReader:
    def __init__(self, process, program: str, argv: list[str] | None = None):
        self.process = process
        self.program = program
        self.argv_preview = [str(part)[:120] for part in (argv or [program])[:6]]
        self.events = process.subscribe_events()
        self.stdout = _Lines(MAX_STDOUT_LINE_BYTES)
        self.stderr = _Lines(MAX_STDERR_LINE_BYTES)
        self.last_seq = 0
        self.closed = False
        self._received_messages = 0

    def output(self, seq: int, stream: str, chunk: bytes) -> None:
        if seq <= self.last_seq:
            return
        self.last_seq = seq
        if stream in {"stdout", "pty"}:
            if not self.stdout.feed(chunk):
                logger.warning(
                    "Closing remote MCP stdout (%s) after line exceeded %d bytes",
                    self.program,
                    self.stdout.maximum,
                )
                self.closed = True
        elif stream == "stderr":
            if not self.stderr.feed(chunk):
                logger.warning(
                    "Remote MCP stderr line exceeded %d bytes (%s); discarding oversized fragment",
                    self.stderr.maximum,
                    self.program,
                )
            while (line := self.stderr.take()) is not None:
                logger.info("MCP server stderr (%s): %s", self.program, line.decode("utf-8", errors="replace"))

    async def recover(self) -> None:
        try:
            response = await self.process.read(after_seq=self.last_seq, max_bytes=None, wait_ms=0)
            for chunk in response.chunks:
                if chunk.seq > self.last_seq + 1:
                    raise ExecutorProtocolError(
                        f"remote MCP server output stream lost process events: expected sequence {self.last_seq + 1}, received {chunk.seq}"
                    )
                self.output(chunk.seq, chunk.stream, chunk.chunk)
                if self.closed:
                    return
            next_output_seq = response.next_seq - int(response.exited) - int(response.closed)
            if next_output_seq > self.last_seq + 1:
                raise ExecutorProtocolError(
                    f"remote MCP server output stream lost process events: expected sequence {self.last_seq + 1}, received {next_output_seq}"
                )
            self.last_seq = max(self.last_seq, response.next_seq - 1)
            if response.failure is not None:
                logger.warning("Remote MCP server process failed (%s): %s", self.program, response.failure)
            if response.exited and response.exit_code not in (None, 0):
                logger.warning(
                    "Remote MCP server exited (%s): exit_code=%s sandbox_denied=%s",
                    self.program,
                    response.exit_code,
                    response.sandbox_denied,
                )
            self.closed = response.closed or response.failure is not None
            if self.closed:
                tail = self.stderr.take(partial=True)
                if tail is not None:
                    logger.info("MCP server stderr (%s): %s", self.program, tail.decode("utf-8", errors="replace"))
        except Exception as exc:
            logger.warning("Failed to recover lagged remote MCP output (%s): %s", self.program, exc)
            self.stdout.discard_pending_line()
            self.stderr.discard_pending_line()
            self.closed = True

    async def messages(self):
        if callable(getattr(self.process, "read", None)):
            await self.recover()
        while True:
            line = self.stdout.take(partial=self.closed)
            if line is not None:
                if not line.strip():
                    continue
                try:
                    message = types.JSONRPCMessage.model_validate_json(line)
                except ValueError:
                    logger.debug("Ignoring non-JSON line from remote MCP server (%s)", self.program)
                    continue
                self._received_messages += 1
                yield SessionMessage(message)
                continue
            if self.closed:
                tail = self.stderr.take(partial=True)
                if tail is not None:
                    logger.info("MCP server stderr (%s): %s", self.program, tail.decode("utf-8", errors="replace"))
                if self._received_messages == 0:
                    raw_output = [
                        (chunk.seq, chunk.stream, chunk.chunk.decode("utf-8", errors="replace")[:500])
                        for chunk in getattr(self.process, "output", ())
                    ]
                    proc_stdin = getattr(getattr(self.process, "process", None), "stdin", None)
                    stdin_closing = proc_stdin.is_closing() if proc_stdin is not None else None
                    logger.warning(
                        "Remote MCP server closed before any JSON-RPC message (%s): exit_code=%r sandbox_backend=%r sandbox_denied=%r failure=%r argv_preview=%r pipe_stdin=%r stdin_closing=%r output=%r",
                        self.program,
                        getattr(self.process, "exit_code", None),
                        getattr(self.process, "sandbox_backend", None),
                        getattr(self.process, "sandbox_denied", None),
                        getattr(self.process, "failure", None),
                        self.argv_preview,
                        getattr(self.process, "pipe_stdin", None),
                        stdin_closing,
                        raw_output[-8:],
                    )
                return
            try:
                event = await self.events.recv()
            except ExecutorEventsLagged:
                await self.recover()
                continue
            kind = event["method"]
            if kind == "process/output":
                self.output(event["seq"], event["stream"], event["chunk"])
            elif kind in {"process/exited", "process/closed"}:
                if kind == "process/exited" and event.get("exitCode") not in (None, 0):
                    logger.warning(
                        "Remote MCP server exited (%s): exit_code=%s sandbox_denied=%s",
                        self.program,
                        event.get("exitCode"),
                        event.get("sandboxDenied"),
                    )
                self.last_seq = max(self.last_seq, event["seq"])
                self.closed = kind == "process/closed"
            elif kind == "process/failed":
                logger.warning("Remote MCP server process failed (%s): %s", self.program, event["error"])
                self.closed = True


@asynccontextmanager
async def executor_stdio_client(lease, argv: list[str], cwd_uri: str, *, env: dict[str, str], env_policy: dict,
        sandbox: dict | None = None, process_options: dict | None = None,
        cua_host_request_handler: Callable[[dict, CuaHostRequestCancellation], Awaitable[dict]] | None = None):
    """The SDK owns MCP calls; an admitted CUA receiver can request its host browser."""
    sdk_lease = lease.clone()
    process = None
    read_writer, read_stream = anyio.create_memory_object_stream[SessionMessage | Exception](0)
    write_stream, write_reader = anyio.create_memory_object_stream[SessionMessage](0)
    try:
        process = await sdk_lease.environment.process.start(argv, cwd_uri, sandbox=sandbox, env=env,
            env_policy=env_policy, tty=False, pipe_stdin=True, **(process_options or {}))
        reader = _ProcessReader(process, argv[0], argv)

        stdin_lock = anyio.Lock()
        cua_requests = {}

        async def write_message(message):
            payload = message.model_dump_json(by_alias=True, exclude_none=True)
            async with stdin_lock:
                status = await process.write((payload + "\n").encode("utf-8"))
            if status != "accepted":
                raise ExecutorProtocolError(f"remote MCP process stdin write was {status}")

        async def dispatch_cua(request, *, task_status=anyio.TASK_STATUS_IGNORED):
            if request.id in cua_requests:
                task_status.started()
                dup_error = types.JSONRPCError(
                    jsonrpc="2.0",
                    id=request.id,
                    error=types.ErrorData(code=-32600, message="Duplicate in-flight CUA host request id"),
                )
                await write_message(dup_error)
                return
            scope = anyio.CancelScope()
            cancellation = CuaHostRequestCancellation(scope)
            cua_requests[request.id] = (request.params if isinstance(request.params, dict) else {}, cancellation)
            response = None
            failure = None
            try:
                with scope:
                    task_status.started()
                    try:
                        result = await cua_host_request_handler(request.params, cancellation)
                        response = types.JSONRPCResponse(jsonrpc="2.0", id=request.id, result=result)
                    except anyio.get_cancelled_exc_class():
                        if scope.cancel_called or group.cancel_scope.cancel_called:
                            raise
                        response = types.JSONRPCError(jsonrpc="2.0", id=request.id,
                            error=types.ErrorData(code=-32800, message="The original CUA host request was cancelled"))
                    except Exception as error:
                        response = types.JSONRPCError(jsonrpc="2.0", id=request.id,
                            error=types.ErrorData(code=-32000, message=str(error)))
                if scope.cancel_called and response is None:
                    response = types.JSONRPCError(jsonrpc="2.0", id=request.id,
                        error=types.ErrorData(code=-32800, message="The original CUA host request was cancelled"))
                # The cancellation response follows the handler's real exit,
                # including cleanup, before the supervisor retires its kernel.
                await write_message(response)
            except BaseException as error:
                failure = error
                raise
            finally:
                existing = cua_requests.get(request.id)
                if existing is not None and existing[1] is cancellation:
                    cua_requests.pop(request.id, None)
                cancellation._complete(failure)

        async def receive():
            async with read_writer:
                async for message in reader.messages():
                    rpc = message.message.root if isinstance(message, SessionMessage) else None
                    if cua_host_request_handler is not None:
                        if isinstance(rpc, types.JSONRPCRequest) and rpc.method == "minicode/cua/host_request":
                            await group.start(dispatch_cua, rpc)
                            continue
                        if isinstance(rpc, types.JSONRPCNotification) and rpc.method == "minicode/cua/host_cancel":
                            cancel_params = rpc.params if isinstance(rpc.params, dict) else None
                            if cancel_params is None or "requestId" not in cancel_params:
                                logger.warning("Ignoring malformed CUA host_cancel notification (%s)", argv[0])
                                continue
                            original = cua_requests.get(cancel_params.get("requestId"))
                            if original is not None:
                                params, cancellation = original
                                if not isinstance(params, dict) or any(
                                    key not in cancel_params
                                    or key not in params
                                    or type(cancel_params[key]) is not type(params[key])
                                    or cancel_params[key] != params[key]
                                    for key in ("relatedRequestId", "executionId", "kernelId")
                                ):
                                    logger.warning(
                                        "Ignoring mismatched CUA host_cancel notification for requestId=%r",
                                        cancel_params.get("requestId"),
                                    )
                                    continue
                                cancellation.cancel()
                            continue
                    await read_writer.send(message)

        async def send():
            async with write_reader:
                async for message in write_reader:
                    await write_message(message.message)

        async with anyio.create_task_group() as group:
            group.start_soon(receive)
            group.start_soon(send)
            try:
                yield read_stream, write_stream
            finally:
                group.cancel_scope.cancel()
    finally:
        with anyio.CancelScope(shield=True):
            try:
                if process is not None:
                    await process.aclose()
            finally:
                await read_stream.aclose()
                await write_stream.aclose()
                await read_writer.aclose()
                await write_reader.aclose()
                await sdk_lease.aclose()
