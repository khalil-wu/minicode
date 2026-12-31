"""Controller for the pinned Codex V1 Code Mode host; JavaScript runs in its V8 runtime."""
from __future__ import annotations

import asyncio
from collections import defaultdict
from collections.abc import Awaitable, Callable
from contextlib import contextmanager
from functools import cache
import hashlib
import json
from pathlib import Path
import platform
import sys
from uuid import uuid4
from weakref import WeakKeyDictionary

from backend.agent.code_host import CodeHostDisconnected, CodeHostError
from backend.agent.code_host_protocol import encode_frame, read_frame
from backend.atomic_io import await_task_despite_cancellation
from backend.runtime_env import sanitized_subprocess_env
from backend.subprocesses import spawn_exec, terminate_process_tree

OPTIONAL_CAPABILITIES = (
    "session-cell-execution-resource-limits", "yield-observation", "bounded-output-v1", "delegate-capacity-4096",
)
LOCAL_HOST_STARTUP_TIMEOUT = 30
DEFAULT_HOST_WAIT_TRANSPORT_TIMEOUT = 60


@cache
def native_host_binary() -> Path:
    machine = platform.machine().lower()
    target = {("darwin", "arm64"): "aarch64-apple-darwin", ("darwin", "x86_64"): "x86_64-apple-darwin",
        ("win32", "amd64"): "x86_64-pc-windows-msvc", ("win32", "x86_64"): "x86_64-pc-windows-msvc",
        ("linux", "x86_64"): "x86_64-unknown-linux-gnu", ("linux", "aarch64"): "aarch64-unknown-linux-gnu"}.get((sys.platform, machine))
    directory = Path(__file__).with_name("code_mode_resources") / (target or f"{machine}-{sys.platform}")
    try:
        manifest = json.loads((directory / "runtime.json").read_text())
        if manifest["target"] != target or manifest["transport"] != "v1-stdio":
            raise ValueError("native host target or transport differs")
        for name, expected in manifest["files"].items():
            if hashlib.sha256((directory / name).read_bytes()).hexdigest() != expected:
                raise ValueError(f"native host resource changed: {name}")
        return directory / manifest["binary"]
    except (OSError, ValueError, KeyError) as error:
        raise CodeHostError(f"Pinned Codex Code Mode host is unavailable for {target or machine + '-' + sys.platform}: {error}") from error


def _future_result(future: asyncio.Future, result: dict) -> None:
    if future.done():
        return
    if result.get("status") == "ok":
        future.set_result(result["value"])
    else:
        future.set_exception(CodeHostError(str(result.get("message") or "invalid code-mode host response")))


def _consume_exception(future: asyncio.Future) -> None:
    if not future.cancelled():
        future.exception()


class NativeHostConnection:
    def __init__(self, process, capabilities):
        self.process = process
        self.capabilities = frozenset(capabilities)
        self.closed = asyncio.Event()
        self.failure: Exception | None = None
        self.sessions: dict[str, NativeCodeHostSession] = {}
        self._pending: dict[int, asyncio.Future] = {}
        self._initial: dict[int, asyncio.Future] = {}
        self._delegate_sessions: dict[int, NativeCodeHostSession] = {}
        self._next_id = 0
        self._write_lock = asyncio.Lock()
        self._closing = False
        self.stderr = bytearray()
        self._stderr_task = asyncio.create_task(self._read_stderr(), name="native-code-host-stderr")
        self._reader = asyncio.create_task(self._read(), name="native-code-host-responses")

    @classmethod
    async def start(cls):
        process = await spawn_exec(str(native_host_binary()), "--listen", "stdio",
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
            env=sanitized_subprocess_env())
        try:
            async with asyncio.timeout(LOCAL_HOST_STARTUP_TIMEOUT):
                process.stdin.write(encode_frame({"type": "connection/hello", "supportedVersions": [1],
                    "requiredCapabilities": [], "optionalCapabilities": list(OPTIONAL_CAPABILITIES)}))
                await process.stdin.drain()
                hello = await read_frame(process.stdout)
                if hello.get("type") != "connection/ready" or hello.get("selectedVersion") != 1:
                    raise CodeHostError(f"Codex Code Mode host rejected the V1 handshake: {hello}")
                capabilities = hello.get("capabilities")
                if not isinstance(capabilities, list) or any(not isinstance(value, str) for value in capabilities):
                    raise CodeHostError("Codex Code Mode host returned invalid capabilities")
        except BaseException:
            await terminate_process_tree(process)
            raise
        return cls(process, capabilities)

    @property
    def alive(self):
        return not self._closing and not self.closed.is_set() and self.process.returncode is None

    async def _read_stderr(self):
        while chunk := await self.process.stderr.read(4096):
            self.stderr.extend(chunk)
            del self.stderr[:-8192]

    async def _write(self, message):
        if not self.alive:
            raise self.failure or CodeHostDisconnected("Codex Code Mode host has closed")
        frame = encode_frame(message)
        async with self._write_lock:
            self.process.stdin.write(frame)
            await self.process.stdin.drain()

    async def _read(self):
        try:
            while True:
                message = await read_frame(self.process.stdout)
                kind = message.get("type")
                if kind in {"operation/response", "execute/initialResponse"}:
                    mapping = self._pending if kind == "operation/response" else self._initial
                    future = mapping.pop(message["id"], None)
                    if future is not None:
                        _future_result(future, message["result"])
                    continue
                session = self.sessions.get(message.get("sessionId"))
                if kind == "delegate/cancel":
                    if owner := self._delegate_sessions.pop(message["id"], None):
                        owner.cancel_delegate(message["id"])
                elif session is not None:
                    if kind == "delegate/request":
                        self._delegate_sessions[message["id"]] = session
                    session.receive(message)
                elif kind == "delegate/request":
                    await self._write({"type": "delegate/response", "id": message["id"],
                        "result": {"status": "error", "message": "code-mode session has closed"}})
        except Exception as error:
            self.failure = CodeHostDisconnected(f"Codex Code Mode host connection closed: {error}")
        finally:
            self.closed.set()
            error = self.failure or CodeHostDisconnected("Codex Code Mode host has closed")
            for future in (*self._pending.values(), *self._initial.values()):
                if not future.done():
                    future.set_exception(error)
            self._pending.clear()
            self._initial.clear()
            for session in tuple(self.sessions.values()):
                session.connection_closed(error)

    async def request(self, request: dict, *, initial: asyncio.Future | None = None, runtime_timeout_ms=0, on_sent=None):
        self._next_id += 1
        request_id = self._next_id
        future = asyncio.get_running_loop().create_future()
        self._pending[request_id] = future
        if initial is not None:
            self._initial[request_id] = initial
        sent = False
        try:
            await self._write({"type": "operation/request", "id": request_id, "request": request})
            sent = True
            if on_sent is not None:
                on_sent(request_id)
            async with asyncio.timeout(DEFAULT_HOST_WAIT_TRANSPORT_TIMEOUT + runtime_timeout_ms / 1000):
                return await asyncio.shield(future)
        except asyncio.CancelledError:
            future.add_done_callback(_consume_exception)
            if sent and self.alive:
                await self._write({"type": "operation/cancel", "id": request_id})
            raise
        except TimeoutError:
            future.add_done_callback(_consume_exception)
            if self.alive:
                await self._write({"type": "operation/cancel", "id": request_id})
            raise CodeHostError("Codex Code Mode host request exceeded the source transport deadline") from None
        finally:
            if not sent:
                self._pending.pop(request_id, None)
                self._initial.pop(request_id, None)

    async def aclose(self):
        if not self._closing:
            self._closing = True
            self.process.stdin.close()
        try:
            async with asyncio.timeout(DEFAULT_HOST_WAIT_TRANSPORT_TIMEOUT):
                await asyncio.shield(self._reader)
                await self.process.wait()
        except TimeoutError:
            if not await terminate_process_tree(self.process):
                raise CodeHostError("Codex Code Mode host cleanup remains pending") from None
            await asyncio.shield(self._reader)
        await asyncio.gather(self._stderr_task, return_exceptions=True)


class NativeCodeHost:
    def __init__(self):
        self.sessions = set()
        self.connection = None
        self._connecting = None

    async def binding(self):
        if self.connection is not None and self.connection.alive:
            return self.connection
        if self._connecting is None or self._connecting.done():
            self._connecting = asyncio.create_task(NativeHostConnection.start(), name="native-code-host-start")
        try:
            self.connection = await asyncio.shield(self._connecting)
        except asyncio.CancelledError:
            self.connection = await await_task_despite_cancellation(self._connecting)
            raise
        return self.connection

    async def release(self, session):
        self.sessions.discard(session)
        if not self.sessions and self.connection is not None:
            connection = self.connection
            await connection.aclose()
            if self.connection is connection:
                self.connection = None


_hosts = WeakKeyDictionary()


class NativeCodeHostSession:
    def __init__(self, *, limits=None):
        self.id = "session_" + uuid4().hex
        self.limits = {}
        for name, value in (limits or {}).items():
            wire_name = {"max_yield_time_ms": "maxYieldTimeMs", "max_heap_size_bytes": "maxHeapSizeBytes"}.get(name)
            if wire_name is None or value is not None and (type(value) is not int or not 0 <= value < 2**64):
                raise ValueError("Code Mode session execution limits must use unsigned source fields")
            if value is not None:
                self.limits[wire_name] = value
        self.host = _hosts.setdefault(asyncio.get_running_loop(), NativeCodeHost())
        self.host.sessions.add(self)
        self.connection = None
        self.cells: dict[str, NativeCodeCell] = {}
        self._buffered = defaultdict(list)
        self._cancelled_delegates = set()
        self._lock = asyncio.Lock()
        self._close_task = None

    async def binding(self):
        async with self._lock:
            if self._close_task is not None:
                raise CodeHostError("Codex Code Mode session has closed")
            if self.connection is None:
                connection = await self.host.binding()
                request = {"method": "session/open", "sessionId": self.id}
                if self.limits:
                    if "session-cell-execution-resource-limits" not in connection.capabilities:
                        raise CodeHostError("code-mode session provider does not support resource limits")
                    request["cellExecutionLimits"] = dict(self.limits)
                connection.sessions[self.id] = self
                opening = asyncio.create_task(connection.request(request), name="native-code-session-open")
                try:
                    await asyncio.shield(opening)
                except asyncio.CancelledError:
                    await await_task_despite_cancellation(opening)
                    self.connection = connection
                    raise
                except Exception:
                    connection.sessions.pop(self.id, None)
                    raise
                self.connection = connection
            return self.connection

    def cell(self, *, invoke, notify, started=None):
        return NativeCodeCell(self, invoke=invoke, notify=notify, started=started)

    def register(self, cell):
        self.cells[cell.id] = cell
        for message in self._buffered.pop(cell.id, ()):
            self.receive(message)

    def receive(self, message):
        request = message.get("request") or {}
        invocation = request.get("invocation") or {}
        cell_id = message.get("cellId") or request.get("cellId") or invocation.get("cell_id")
        cell = self.cells.get(cell_id)
        if cell is None:
            self._buffered[cell_id].append(message)
        elif message["type"] == "cell/closed":
            cell.source_closed = True
            cell.closed.set()
            if cell._close_task is not None:
                self.cells.pop(cell.id, None)
        elif message["type"] == "delegate/request":
            cell.receive_delegate(message)

    def cancel_delegate(self, request_id):
        self._cancelled_delegates.add(request_id)
        for cell in self.cells.values():
            if task := cell.delegates.get(request_id):
                if not task.cancelling():
                    task.cancel()

    def connection_closed(self, error):
        for cell in self.cells.values():
            cell.failure = error
            cell.closed.set()

    async def _close(self):
        try:
            if self.connection is not None and self.connection.alive:
                await self.connection.request({"method": "session/shutdown", "sessionId": self.id})
        finally:
            if self.connection is not None:
                self.connection.sessions.pop(self.id, None)
            await self.host.release(self)
            self.cells.clear()
            self._buffered.clear()
            self._cancelled_delegates.clear()

    async def aclose(self):
        if self._close_task is None:
            self._close_task = asyncio.create_task(self._close(), name="native-code-session-close")
        try:
            await asyncio.shield(self._close_task)
        except asyncio.CancelledError:
            await await_task_despite_cancellation(self._close_task)
            raise


class NativeCodeCell:
    def __init__(self, session, *, invoke: Callable[..., Awaitable], notify: Callable, started=None):
        self.session = session
        self.invoke = invoke
        self.notify = notify
        self.started = started
        self.id = None
        self.closed = asyncio.Event()
        self.failure = None
        self.result_seen = False
        self.source_closed = False
        self.delegates: dict[int, asyncio.Task] = {}
        self._tools = {}
        self._observe_lock = asyncio.Lock()
        self._observation_task = None
        self._observation_request_id = None
        self._observation_started = asyncio.Event()
        self._execution_request_id = None
        self._execution_started = asyncio.Event()
        self._initial_observation = None
        self._close_task = None
        self._termination_observation = None

    async def execute(self, *, code, catalog, tool_call_id, yield_time_ms, max_output_tokens):
        try:
            return await self._execute(code=code, catalog=catalog, tool_call_id=tool_call_id,
                yield_time_ms=yield_time_ms, max_output_tokens=max_output_tokens)
        except Exception as error:
            if self._initial_observation is not None and not self._initial_observation.done():
                self._initial_observation.set_exception(error)
            self._execution_started.set()
            raise
        except asyncio.CancelledError:
            self._execution_started.set()
            raise

    async def _execute(self, *, code, catalog, tool_call_id, yield_time_ms, max_output_tokens):
        connection = await self.session.binding()
        tools = []
        for entry in catalog:
            name = {"name": entry.get("namespace_tool_name") or entry["name"], "namespace": entry.get("namespace")}
            self._tools[(name["namespace"], name["name"])] = entry
            tools.append({"name": entry["public_name"], "tool_name": name, "description": entry["description"],
                "kind": "freeform" if entry.get("freeform") else "function", "input_schema": entry.get("parameters"),
                "output_schema": entry.get("output_schema")})
        initial = asyncio.get_running_loop().create_future()
        self._initial_observation = initial
        initial.add_done_callback(_consume_exception)
        def sent(request_id):
            self._execution_request_id = request_id
            self._execution_started.set()
        opening = asyncio.create_task(connection.request({"method": "session/execute", "sessionId": self.session.id,
            "request": {"tool_call_id": tool_call_id, "enabled_tools": tools, "source": code,
                "yield_time_ms": yield_time_ms, "max_output_tokens": max_output_tokens}}, initial=initial,
                runtime_timeout_ms=yield_time_ms, on_sent=sent),
            name="native-code-execution-open")
        cancelled = False
        try:
            started = await asyncio.shield(opening)
        except asyncio.CancelledError:
            started = await await_task_despite_cancellation(opening)
            cancelled = True
        if started.get("type") != "execution/started":
            raise CodeHostError("Codex Code Mode host did not start the execution")
        self.id = started["cellId"]
        if self.started is not None:
            self.started(self.id)
        self.session.register(self)
        if cancelled:
            raise asyncio.CancelledError
        async with asyncio.timeout(DEFAULT_HOST_WAIT_TRANSPORT_TIMEOUT + yield_time_ms / 1000 + 1):
            result = await asyncio.shield(initial)
        self.result_seen = "Result" in result or "Terminated" in result
        return result

    async def observe(self, yield_time_ms):
        async def wait():
            def sent(request_id):
                self._observation_request_id = request_id
                self._observation_started.set()
            response = await self.session.connection.request({"method": "session/wait", "sessionId": self.session.id,
                "request": {"cell_id": self.id, "yield_time_ms": yield_time_ms}}, runtime_timeout_ms=yield_time_ms + 1000,
                on_sent=sent)
            outcome = response["outcome"]
            result = outcome.get("LiveCell") or outcome.get("MissingCell")
            self.result_seen = "Result" in result or "Terminated" in result
            return result
        async with self._observe_lock:
            if self.failure is not None:
                raise self.failure
            if self._observation_task is None or self._observation_task.done():
                self._observation_started.clear()
                self._observation_request_id = None
                self._observation_task = asyncio.create_task(wait(), name=f"native-code-observe:{self.id}")
                self._observation_task.add_done_callback(_consume_exception)
            observation = self._observation_task
        return await asyncio.shield(observation)

    async def yield_observation(self, *, initial=False):
        await (self._execution_started if initial else self._observation_started).wait()
        observation = self._initial_observation if initial else self._observation_task
        request_id = self._execution_request_id if initial else self._observation_request_id
        if observation is not None and not observation.done():
            if "yield-observation" not in self.session.connection.capabilities:
                raise CodeHostError("code-mode session provider does not support yielding observations")
            if request_id is None:
                return
            await self.session.connection._write({"type": "operation/yield", "id": request_id})
            await asyncio.shield(observation)

    async def _respond(self, request_id, response):
        if request_id in self.session._cancelled_delegates or not self.session.connection.alive:
            return
        result = ({"status": "error", "message": response["error"]} if "error" in response else
            {"status": "ok", "value": {"type": "tool/result", "result": response.get("value")}})
        await self.session.connection._write({"type": "delegate/response", "id": request_id, "result": result})

    def receive_delegate(self, message):
        request_id, request = message["id"], message["request"]
        if request_id in self.session._cancelled_delegates:
            self.session._cancelled_delegates.discard(request_id)
            self.session.connection._delegate_sessions.pop(request_id, None)
            return
        async def dispatch():
            if request["type"] == "notification/send":
                self.notify(request["text"])
                await self.session.connection._write({"type": "delegate/response", "id": request_id,
                    "result": {"status": "ok", "value": {"type": "notification/delivered"}}})
                return
            invocation = request["invocation"]
            name = invocation["tool_name"]
            entry = self._tools[(name.get("namespace"), name["name"])]
            args = invocation["input"]
            if entry.get("freeform"):
                args = {entry["freeform"].get("input_field", "input"): args}
            try:
                await self.invoke({"id": request_id, "kind": "tool", "name": entry["name"], "args": args,
                    "runtime_tool_call_id": invocation["runtime_tool_call_id"]},
                    lambda reply: self._respond(request_id, reply))
            except Exception as error:
                await self._respond(request_id, {"error": str(error)})
        task = asyncio.create_task(dispatch(), name=f"native-code-delegate:{request_id}")
        self.delegates[request_id] = task
        def finished(done):
            self.delegates.pop(request_id, None)
            self.session._cancelled_delegates.discard(request_id)
            self.session.connection._delegate_sessions.pop(request_id, None)
            if not done.cancelled() and (error := done.exception()) is not None:
                self.failure = error
                self.closed.set()
        task.add_done_callback(finished)

    @contextmanager
    def collect_termination(self):
        """Only an explicit wait(terminate=true) owns unobserved host output."""
        observation = {}
        self._termination_observation = observation
        try:
            yield observation
        finally:
            self._termination_observation = None

    async def _close(self):
        if self.id is not None and not self.source_closed and self.session.connection.alive:
            response = await self.session.connection.request({"method": "session/terminate", "sessionId": self.session.id,
                "cellId": self.id})
            if self._termination_observation is not None:
                live = response["outcome"].get("LiveCell", {})
                if "Terminated" in live:
                    self._termination_observation.update(live)
        if self._observation_task is not None:
            await asyncio.gather(self._observation_task, return_exceptions=True)
        if self.id is not None and (self.source_closed or not self.session.connection.alive):
            self.session.cells.pop(self.id, None)

    async def aclose(self):
        if self._close_task is None:
            self._close_task = asyncio.create_task(self._close(), name="native-code-cell-close")
        try:
            await asyncio.shield(self._close_task)
        except asyncio.CancelledError:
            await await_task_despite_cancellation(self._close_task)
            raise
