"""Owned newline-delimited JSON-RPC subprocesses (Codex app-server and ACP).

Commands are argument vectors, never shell scripts. Both authentication and
turn execution use the launch specification supplied by the connection owner.
"""
from __future__ import annotations

import asyncio
import contextlib
from contextlib import asynccontextmanager
import json
import os
import signal
import subprocess
from typing import Any


class AgentProtocolError(RuntimeError):
    def __init__(self, message: str, *, code: int | None = None, safe: bool = False):
        super().__init__(message)
        self.code = code
        self.safe = safe


class ServerRequestResolved(AgentProtocolError):
    """The native request owner retired a pending host response."""


class AgentStartupError(AgentProtocolError):
    """The executable failed to start, before any account could be checked."""


def _startup_exit_error(returncode: int) -> AgentStartupError:
    return AgentStartupError(
        f"官方智能体程序无法启动（退出码 {returncode}），请检查可执行文件路径或环境依赖。",
        code=returncode,
        safe=True,
    )


class JsonRpcClient:
    def __init__(self, spec: dict[str, Any]):
        self.spec = spec
        self.notifications: asyncio.Queue[dict[str, Any]] = asyncio.Queue(maxsize=4096)
        self.initialize_result: dict[str, Any] = {}
        self.process: asyncio.subprocess.Process | None = None
        self._pending: dict[str, asyncio.Future] = {}
        self._tasks: list[asyncio.Task] = []
        self._counter = 0
        self._write_lock = asyncio.Lock()
        self._closed = False
        self._eof = False
        self._failure: AgentProtocolError | None = None
        self.closed = asyncio.Event()

    async def __aenter__(self):
        await self.start()
        return self

    async def __aexit__(self, *_):
        await self.close()

    async def start(self):
        if self.process is not None:
            return
        if self._closed:
            raise AgentProtocolError("Agent connection is closed")
        launch_kwargs: dict[str, Any] = {}
        if os.name == "nt":
            creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
            if creationflags:
                launch_kwargs["creationflags"] = creationflags
        else:
            launch_kwargs["start_new_session"] = True
        try:
            self.process = await asyncio.create_subprocess_exec(
                self.spec["command"], *self.spec.get("args", []),
                cwd=self.spec.get("cwd"), env=self.spec.get("env", dict(os.environ)),
                stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE, limit=8 * 1024 * 1024,
                **launch_kwargs,
            )
        except OSError as exc:
            message = ("找不到官方智能体程序，请安装或指定可执行文件。" if isinstance(exc, FileNotFoundError)
                       else "官方智能体程序无法启动，请检查可执行文件路径或环境依赖。")
            raise AgentStartupError(message, safe=True) from None
        self._tasks = [asyncio.create_task(self._read()), asyncio.create_task(self._drain_stderr())]

    async def _drain_stderr(self):
        # Agent stderr can include OAuth URLs or credentials. Never log it or
        # retain it in persisted connection state; drain to avoid pipe deadlock.
        assert self.process and self.process.stderr
        while await self.process.stderr.read(65536):
            pass

    def _fail_pending(self, exc: Exception):
        for future in list(self._pending.values()):
            if not future.done():
                future.set_exception(exc)
        self._pending.clear()

    def _observe_message(self, payload: dict[str, Any]) -> None:
        pass

    def _response_is_current(self, payload: dict[str, Any]) -> bool:
        return True

    async def _read(self):
        assert self.process and self.process.stdout
        failure = AgentProtocolError("Official agent exited before completing the request")
        try:
            while line := await self.process.stdout.readline():
                if not line.strip():
                    continue
                try:
                    payload = json.loads(line)
                except (ValueError, UnicodeDecodeError):
                    raise AgentProtocolError("Official agent returned invalid JSON") from None
                if not isinstance(payload, dict):
                    raise AgentProtocolError("Official agent returned an invalid protocol message")
                self._observe_message(payload)
                if "id" in payload and "method" not in payload:
                    future = self._pending.pop(str(payload["id"]), None)
                    if future is None or future.done():
                        continue
                    error = payload.get("error")
                    if error:
                        future.set_exception(AgentProtocolError(
                            str(error.get("message") or "Agent request failed"), code=error.get("code")))
                    else:
                        result = payload.get("result")
                        future.set_result({} if result is None else result)
                else:
                    # A bounded queue prevents a failed consumer from retaining
                    # unbounded tool output. Fail closed rather than drop events.
                    self.notifications.put_nowait(payload)
            returncode = self.process.returncode
            if returncode is None:
                with contextlib.suppress(TimeoutError, ProcessLookupError):
                    returncode = await asyncio.wait_for(self.process.wait(), 0.25)
            if returncode in (126, 127):
                failure = _startup_exit_error(returncode)
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            failure = exc if isinstance(exc, AgentProtocolError) else AgentProtocolError("Official agent protocol stream failed")
        finally:
            self._failure = failure
            self._eof = True
            self.closed.set()
            self._fail_pending(failure)
            try:
                self.notifications.put_nowait({"method": "_transport/closed", "params": {"message": str(failure)}})
            except asyncio.QueueFull:
                # Preserve an explicit failure terminal even after overflow;
                # otherwise a consumer can drain the queue and wait forever.
                self.notifications.get_nowait()
                self.notifications.put_nowait({"method": "_transport/closed", "params": {"message": str(failure)}})

    async def _write(self, payload: dict[str, Any]):
        if self._failure is not None and self._failure.code in (126, 127):
            raise self._failure
        if self.process is not None and self.process.returncode in (126, 127):
            raise _startup_exit_error(self.process.returncode)
        if self._closed or self._eof or self.process is None or self.process.returncode is not None:
            raise AgentProtocolError("Official agent is not running")
        assert self.process.stdin
        async with self._write_lock:
            if not self._response_is_current(payload):
                return
            try:
                self.process.stdin.write((json.dumps(payload, ensure_ascii=False) + "\n").encode())
                await self.process.stdin.drain()
            except (BrokenPipeError, ConnectionResetError):
                if self._failure is not None and self._failure.code in (126, 127):
                    raise self._failure from None
                returncode = self.process.returncode
                if returncode is None:
                    with contextlib.suppress(TimeoutError, ProcessLookupError):
                        returncode = await asyncio.wait_for(self.process.wait(), 0.25)
                if self._failure is not None and self._failure.code in (126, 127):
                    raise self._failure from None
                if returncode in (126, 127):
                    raise _startup_exit_error(returncode) from None
                raise AgentProtocolError("Official agent closed its input") from None

    async def request(self, method: str, params: dict | None = None, timeout: float | None = 30):
        self._counter += 1
        request_id = str(self._counter)
        future = asyncio.get_running_loop().create_future()
        self._pending[request_id] = future
        try:
            await self._write({"jsonrpc": "2.0", "id": request_id, "method": method, "params": params or {}})
            return await asyncio.wait_for(future, timeout)
        finally:
            self._pending.pop(request_id, None)
            if not future.done():
                future.cancel()

    async def notify(self, method: str, params: dict | None = None):
        await self._write({"jsonrpc": "2.0", "method": method, "params": params or {}})

    async def respond(self, request_id: Any, result: Any = None, error: dict | None = None):
        await self._write({"jsonrpc": "2.0", "id": request_id,
                           **({"error": error} if error is not None else {"result": result or {}})})

    async def close(self):
        if self._closed:
            return
        self._closed = True
        self.closed.set()
        process = self.process
        self._fail_pending(AgentProtocolError("Official agent connection closed"))
        if process is not None:
            if process.stdin:
                process.stdin.close()
            if process.returncode is None:
                self._signal(signal.SIGTERM)
                try:
                    await asyncio.wait_for(process.wait(), 3)
                except TimeoutError:
                    self._signal(signal.SIGKILL)
                    await process.wait()
            # Grandchildren may outlive a wrapper that exited independently.
            if os.name != "nt":
                self._signal(signal.SIGTERM)
        for task in self._tasks:
            if not task.done():
                task.cancel()
        await asyncio.gather(*self._tasks, return_exceptions=True)

    def _signal(self, sig: int):
        if self.process is None:
            return
        try:
            if os.name == "nt":
                try:
                    self.process.terminate() if sig == signal.SIGTERM else self.process.kill()
                except (ProcessLookupError, OSError):
                    pass
            else:
                os.killpg(self.process.pid, sig)
        except ProcessLookupError:
            pass
        except PermissionError:
            # macOS can reject a group signal while an exited group leader is
            # being reaped. Its owned child handle remains safe to signal.
            try:
                self.process.send_signal(sig)
            except ProcessLookupError:
                pass


async def await_client_response(client, response, *, terminal=None, resolved=None):
    """Release a pending host approval when its native request owner exits."""
    answer = asyncio.ensure_future(response)
    closed = asyncio.create_task(client.closed.wait())
    try:
        watched = {answer, closed}
        if terminal is not None:
            watched.add(terminal)
        if resolved is not None:
            watched.add(resolved)
        done, _ = await asyncio.wait(watched, return_when=asyncio.FIRST_COMPLETED)
        if client.closed.is_set() or closed in done or terminal is not None and terminal in done:
            raise AgentProtocolError("Official agent ended while awaiting a response")
        if resolved is not None and resolved in done:
            raise ServerRequestResolved("Native server request was resolved")
        return answer.result()
    finally:
        for task in (answer, closed):
            if not task.done():
                task.cancel()
        await asyncio.gather(answer, closed, return_exceptions=True)


class CodexClient(JsonRpcClient):
    def __init__(self, spec: dict[str, Any]):
        super().__init__(spec)
        self._server_requests: dict[tuple[type, str | int], tuple[str, asyncio.Future]] = {}

    @staticmethod
    def _server_request_key(request_id: Any):
        # RequestId is string | int64; native strict equality keeps 7 and "7" distinct.
        if type(request_id) not in (str, int):
            return None
        return (type(request_id), request_id)

    def _observe_message(self, payload: dict[str, Any]) -> None:
        params = payload.get("params")
        if not isinstance(params, dict) or not isinstance(params.get("threadId"), str):
            return
        method = payload.get("method")
        if method in {"item/commandExecution/requestApproval", "item/fileChange/requestApproval",
                      "item/permissions/requestApproval", "item/tool/requestUserInput"}:
            key = self._server_request_key(payload.get("id"))
            if key is not None:
                self._server_requests[key] = (params["threadId"], asyncio.get_running_loop().create_future())
        elif method == "serverRequest/resolved":
            key = self._server_request_key(params.get("requestId"))
            pending = self._server_requests.get(key)
            if pending is not None and pending[0] == params["threadId"] and not pending[1].done():
                pending[1].set_result(None)

    def server_request_lifetime(self, request: dict[str, Any]):
        pending = self._server_requests.get(self._server_request_key(request.get("id")))
        params = request.get("params") or {}
        return pending[1] if pending is not None and pending[0] == params.get("threadId") else None

    def release_server_request(self, request: dict[str, Any]) -> None:
        key = self._server_request_key(request.get("id"))
        pending = self._server_requests.get(key)
        params = request.get("params") or {}
        if pending is not None and pending[0] == params.get("threadId"):
            self._server_requests.pop(key, None)
            if not pending[1].done():
                pending[1].cancel()

    def _response_is_current(self, payload: dict[str, Any]) -> bool:
        if "id" in payload and "method" not in payload:
            pending = self._server_requests.get(self._server_request_key(payload["id"]))
            return pending is None or not pending[1].done()
        return True

    async def respond(self, request_id: Any, result: Any = None, error: dict | None = None):
        key = self._server_request_key(request_id)
        pending = self._server_requests.get(key)
        try:
            if pending is not None and pending[1].done():
                return
            await super().respond(request_id, result, error)
        finally:
            if pending is not None and self._server_requests.get(key) is pending:
                self._server_requests.pop(key, None)
                if not pending[1].done():
                    pending[1].cancel()

    def _fail_pending(self, exc: Exception):
        super()._fail_pending(exc)
        for _, future in self._server_requests.values():
            if not future.done():
                future.cancel()
        self._server_requests.clear()

    async def initialize(self):
        self.initialize_result = await self.request("initialize", {
            "clientInfo": {"name": "minicode", "title": "MiniCode", "version": "0.1.0"},
            "capabilities": {"experimentalApi": True},
        })
        await self.notify("initialized")


class AcpClient(JsonRpcClient):
    async def initialize(self):
        self.initialize_result = await self.request("initialize", {
            "protocolVersion": 1,
            "clientInfo": {"name": "minicode", "version": "0.1.0"},
            # Agents own their tools. Do not advertise client filesystem or
            # terminal execution until those request handlers are installed.
            "clientCapabilities": {"fs": {"readTextFile": False, "writeTextFile": False}, "terminal": False,
                **({"elicitation": {"url": {}}} if self.spec.get("auth_setup") else {})},
        })


@asynccontextmanager
async def open_official_agent(spec: dict[str, Any]):
    protocol = spec.get("protocol") or ("codex" if spec.get("provider") == "codex" else "acp")
    if protocol not in {"codex", "acp"}:
        raise AgentProtocolError(f"{protocol} uses a dedicated agent transport")
    client = CodexClient(spec) if protocol == "codex" else AcpClient(spec)
    async with client:
        await client.initialize()
        yield client
