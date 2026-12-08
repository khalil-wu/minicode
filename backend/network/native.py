"""Owned RPC transport to the fixed Source network-policy/proxy runtime."""
from __future__ import annotations

import asyncio
import atexit
import base64
from collections.abc import Awaitable, Callable
from pathlib import Path
import json
import os
import queue
import signal
import subprocess
import sys
import threading
import time
from typing import Any
import httpx

from backend.environments.config import EnvironmentSpec
from backend.environments.errors import ExecutorClosed, ExecutorProtocolError, ExecutorRpcError
from backend.environments.rpc import RpcConnection
from backend.environments.transport import open_transport
from backend.permissions.native_execpolicy import packaged_execpolicy_directory


SOURCE_COMMIT = "37103d7f01e82162472c6fba7b4088d5a1303321"
NetworkDecider = Callable[[dict[str, Any]], Awaitable[dict[str, Any]]]


class SourceTransportError(httpx.HTTPError):
    """Exact Rust TransportError variant, carried as structured RPC error data."""

    def __init__(self, message: str, data: dict, *, request: httpx.Request | None = None):
        httpx.HTTPError.__init__(self, message)
        self.data = dict(data)
        self.variant = data["variant"]
        self.reason = data.get("reason")
        self.status_code = data.get("status")
        if request is not None:
            self.request = request
        self.response = None
        if self.variant == "Http" and request is not None:
            headers = [(name.encode("ascii"), base64.b64decode(value))
                for name, value in data.get("headers") or ()]
            self.response = httpx.Response(self.status_code, headers=headers,
                content=(data.get("body") or "").encode("utf-8"), request=request)
        remaining = data.get("retryAfterRemainingNanos")
        self.retry_deadline = time.monotonic() + int(remaining) / 1e9 if remaining is not None else None

    @property
    def retryable(self) -> bool:
        return self.variant in {"Timeout", "Connection", "Network"} or (
            self.variant == "Http" and 500 <= self.status_code < 600)


class SourceHttpStatusError(SourceTransportError, httpx.HTTPStatusError):
    pass


class SourceTimeoutError(SourceTransportError, httpx.TimeoutException):
    pass


class SourceConnectionError(SourceTransportError, httpx.ConnectError):
    pass


class SourceNetworkError(SourceTransportError, httpx.NetworkError):
    pass


def source_transport_error(error: ExecutorRpcError, *, request=None) -> SourceTransportError | None:
    data = error.data
    if (isinstance(data, dict) and data.get("source") == "codex-http-client::TransportError"
            and data.get("sourceCommit") == SOURCE_COMMIT
            and data.get("variant") in {"Policy", "Http", "RetryLimit", "Timeout", "Connection",
                "Network", "Build", "ResponseTooLarge"}):
        error_type = {"Http": SourceHttpStatusError, "Timeout": SourceTimeoutError,
            "Connection": SourceConnectionError, "Network": SourceNetworkError}.get(
                data["variant"], SourceTransportError)
        return error_type(str(error), data, request=request)
    return None


class _PersistentSyncHelper:
    """Thread-safe persistent NDJSON client reusing one `minicode-network` process."""

    def __init__(self, binary: Path, directory: Path) -> None:
        self.binary = binary
        self.directory = directory
        self._lock = threading.Lock()
        self._proc: subprocess.Popen[bytes] | None = None
        self._lines: queue.Queue[bytes | None] = queue.Queue()
        self._stderr_chunks: list[bytes] = []
        self._seq = 0

    def _kill_proc_locked(self, proc: subprocess.Popen[bytes] | None) -> None:
        if proc is None:
            return
        try:
            if proc.stdin is not None:
                proc.stdin.close()
        except OSError:
            pass
        if proc.poll() is None:
            try:
                if sys.platform != "win32":
                    os.killpg(proc.pid, signal.SIGKILL)
                else:
                    proc.kill()
            except OSError:
                pass
            try:
                proc.wait(timeout=2.0)
            except Exception:
                pass
        for stream in (proc.stdout, proc.stderr):
            try:
                if stream is not None:
                    stream.close()
            except OSError:
                pass

    def _start_locked(self) -> subprocess.Popen[bytes]:
        if self._proc is not None and self._proc.poll() is None:
            return self._proc
        self._kill_proc_locked(self._proc)
        self._proc = None
        self._lines = queue.Queue()
        self._stderr_chunks = []
        popen_kwargs: dict[str, Any] = {
            "cwd": self.directory,
            "stdin": subprocess.PIPE,
            "stdout": subprocess.PIPE,
            "stderr": subprocess.PIPE,
        }
        if sys.platform == "win32":
            popen_kwargs["creationflags"] = subprocess.CREATE_NO_WINDOW
        else:
            popen_kwargs["start_new_session"] = True
        proc = subprocess.Popen([str(self.binary)], **popen_kwargs)
        self._proc = proc
        lines_q = self._lines
        stderr_buf = self._stderr_chunks

        def _read_stdout() -> None:
            assert proc.stdout is not None
            try:
                while True:
                    line = proc.stdout.readline()
                    if not line:
                        break
                    lines_q.put(line)
            except Exception:
                pass
            finally:
                lines_q.put(None)

        def _read_stderr() -> None:
            assert proc.stderr is not None
            try:
                while True:
                    chunk = proc.stderr.read(4096)
                    if not chunk:
                        break
                    if len(stderr_buf) < 64:
                        stderr_buf.append(chunk)
            except Exception:
                pass

        threading.Thread(target=_read_stdout, name="minicode-network-sync-stdout", daemon=True).start()
        threading.Thread(target=_read_stderr, name="minicode-network-sync-stderr", daemon=True).start()
        return proc

    @property
    def pid(self) -> int | None:
        proc = self._proc
        return proc.pid if proc is not None and proc.poll() is None else None

    def request(self, method: str, params: dict, *, timeout: float = 15.0) -> dict:
        with self._lock:
            last_error: Exception | None = None
            for attempt in range(2):
                was_running = self._proc is not None and self._proc.poll() is None
                proc = self._start_locked()
                self._seq += 1
                req_id = self._seq
                payload = (json.dumps({"id": req_id, "method": method, "params": params}, ensure_ascii=False) + "\n").encode("utf-8")
                try:
                    assert proc.stdin is not None
                    proc.stdin.write(payload)
                    proc.stdin.flush()
                except OSError as exc:
                    self._kill_proc_locked(proc)
                    self._proc = None
                    last_error = exc
                    if was_running and attempt == 0:
                        continue
                    raise ExecutorProtocolError(f"Native network runtime write failed on `{method}`: {exc}") from exc

                deadline = __import__("time").monotonic() + max(0.05, float(timeout))
                while True:
                    remaining = deadline - __import__("time").monotonic()
                    if remaining <= 0:
                        self._kill_proc_locked(proc)
                        self._proc = None
                        raise ExecutorProtocolError(f"Native network runtime timed out after {timeout}s on `{method}`")
                    try:
                        raw = self._lines.get(timeout=remaining)
                    except queue.Empty as exc:
                        self._kill_proc_locked(proc)
                        self._proc = None
                        raise ExecutorProtocolError(f"Native network runtime timed out after {timeout}s on `{method}`") from exc
                    if raw is None:
                        rc = proc.wait(timeout=2.0) if proc.poll() is None else proc.returncode
                        stderr_text = b"".join(self._stderr_chunks).decode("utf-8", errors="replace").strip()
                        self._kill_proc_locked(proc)
                        self._proc = None
                        if was_running and attempt == 0:
                            last_error = subprocess.CalledProcessError(
                                rc if rc is not None else -1, [str(self.binary)], stderr=stderr_text
                            )
                            break
                        raise subprocess.CalledProcessError(
                            rc if rc is not None else -1, [str(self.binary)], output=b"", stderr=stderr_text
                        )
                    text = raw.decode("utf-8", errors="replace").strip()
                    if not text:
                        continue
                    response = json.loads(text)
                    if "id" not in response or response.get("id") != req_id:
                        continue
                    if "error" in response:
                        error = response["error"]
                        raise ExecutorRpcError(error["code"], error["message"], error.get("data"))
                    return response["result"]
            assert last_error is not None
            raise last_error

    def close(self) -> None:
        with self._lock:
            self._kill_proc_locked(self._proc)
            self._proc = None


_SYNC_HELPER_POOL_LOCK = threading.Lock()
_SYNC_HELPER_POOL: dict[tuple[str, str], _PersistentSyncHelper] = {}


def _get_sync_helper(binary: Path, directory: Path) -> _PersistentSyncHelper:
    key = (str(binary.resolve()), str(directory.resolve()))
    with _SYNC_HELPER_POOL_LOCK:
        helper = _SYNC_HELPER_POOL.get(key)
        if helper is None:
            helper = _PersistentSyncHelper(binary, directory)
            _SYNC_HELPER_POOL[key] = helper
        return helper


def close_sync_helpers() -> None:
    with _SYNC_HELPER_POOL_LOCK:
        helpers = list(_SYNC_HELPER_POOL.values())
        _SYNC_HELPER_POOL.clear()
    for helper in helpers:
        helper.close()


atexit.register(close_sync_helpers)


def packaged_network_directory() -> Path:
    import os

    override = str(os.environ.get("MINICODE_NETWORK_DIR") or "").strip()
    if override:
        return Path(override).expanduser()
    return Path(__file__).with_name("resources") / packaged_execpolicy_directory().name


class _NetworkExecution:
    def __init__(self, runtime, execution_id: str, prepared: dict, *, remote: bool, observer):
        self.runtime = runtime
        self.execution_id = execution_id
        self.remote = remote
        if remote:
            self.remote_launch = prepared["remoteLaunch"]
        else:
            self.env = prepared["env"]
            self.sandbox_context = prepared["sandboxContext"]
            self.restricting_sid = prepared["restrictingSid"]
            self.provisioning_settings = prepared["provisioningSettings"]
        self.network_audit: list[dict] = []
        self.observer = observer
        self.borrowers = 1
        self.close_task: asyncio.Task | None = None

    def record(self, audit: dict) -> None:
        self.network_audit.append(audit)
        if self.observer is not None:
            self.observer(audit)

    async def _close(self) -> None:
        try:
            connection = await self.runtime.connection()
            await connection.request("network/release", {"executionId": self.execution_id}, cleanup=True)
        finally:
            self.runtime.leases.pop(self.execution_id, None)
            self.runtime.deciders.pop(self.execution_id, None)

    async def aclose(self) -> None:
        if self.close_task is None:
            self.close_task = asyncio.create_task(self._close(), name=f"network-execution-close-{self.execution_id}")
        await asyncio.shield(self.close_task)


class PreparedNetworkLease:
    """A borrower of one actual native execution, never an ID lookup."""

    def __init__(self, execution: _NetworkExecution):
        self._execution = execution
        self.runtime = execution.runtime
        self.execution_id = execution.execution_id
        self.network_audit = execution.network_audit
        if execution.remote:
            self.remote_launch = execution.remote_launch
        else:
            self.env = execution.env
            self.sandbox_context = execution.sandbox_context
            self.restricting_sid = execution.restricting_sid
            self.provisioning_settings = execution.provisioning_settings
        self.closed = False

    def clone(self) -> PreparedNetworkLease:
        if self.closed or self._execution.close_task is not None:
            raise ExecutorClosed("Native network execution lease is closed")
        self._execution.borrowers += 1
        return PreparedNetworkLease(self._execution)

    async def decide(self, request: dict) -> dict:
        connection = await self.runtime.connection()
        return await connection.request("network/decideRemote", {"executionId": self.execution_id, "request": request})

    async def apply_amendment(self, host: str, protocol: str, action: str) -> dict:
        connection = await self.runtime.connection()
        return await connection.request("network/applyAmendment", {"executionId": self.execution_id,
            "host": host, "protocol": protocol, "action": action})

    async def flush_audit(self) -> None:
        connection = await self.runtime.connection()
        await connection.request("network/flushAudit", {"executionId": self.execution_id}, cleanup=True)

    async def aclose(self) -> None:
        if not self.closed:
            self.closed = True
            self._execution.borrowers -= 1
        if self._execution.borrowers == 0:
            await self._execution.aclose()


class NativeNetworkRuntime:
    """One native proxy service, with Source's shared ingress and real routes."""

    def __init__(self, directory: Path | None = None):
        self.directory = Path(directory) if directory is not None else packaged_network_directory()
        self.binary = self.directory / ("minicode-network.exe" if sys.platform == "win32" else "minicode-network")
        self.connect_task: asyncio.Task | None = None
        self.close_task: asyncio.Task | None = None
        self.rpc: RpcConnection | None = None
        self.failure: Exception | None = None
        self.closed = False
        self.leases: dict[str, _NetworkExecution] = {}
        self.deciders: dict[str, NetworkDecider] = {}
        self.pending_cleanup: set[asyncio.Task] = set()
        self.cleanup_errors: list[Exception] = []
        self.notifications: list[tuple[str, dict]] = []
        self.local_prerequisite = None

    async def _inbound(self, method: str, params: dict) -> dict:
        if method != "network/policyRequest":
            raise ExecutorRpcError(-32601, f"Unknown native network request `{method}`")
        decider = self.deciders.get(params["executionId"])
        if decider is None:
            raise ExecutorRpcError(-32000, "Network execution no longer has a policy decision owner")
        return await decider(params)

    def _notification(self, method: str, params: dict) -> None:
        if method == "network/policyDecision":
            execution = self.leases.get(params["executionId"])
            if execution is not None:
                execution.record(dict(params))
        else:
            self.notifications.append((method, params))

    def is_available(self) -> bool:
        return self.binary.is_file() and os.access(self.binary, os.X_OK)

    def _disconnect(self, _connection, error: Exception) -> None:
        self.failure = error
        self.rpc = None
        self.connect_task = None

    async def _connect(self) -> RpcConnection:
        if not self.is_available():
            raise FileNotFoundError(f"Native network runtime is unavailable for this platform: {self.binary}")
        transport = await open_transport(EnvironmentSpec("minicode-network-runtime", program=str(self.binary),
            cwd=self.directory))
        rpc = RpcConnection(transport, on_notification=self._notification, on_disconnect=self._disconnect,
            inbound_request=self._inbound)
        self.rpc = rpc
        self.failure = None
        try:
            identity = await rpc.request("identity", {})
            if identity != {"identity": "minicode-network", "protocol": 1, "sourceCommit": SOURCE_COMMIT}:
                raise ExecutorProtocolError("Native network runtime does not match the pinned Source identity")
            return rpc
        except BaseException:
            self.rpc = None
            self.connect_task = None
            await rpc.close()
            raise

    async def connection(self) -> RpcConnection:
        if self.closed:
            raise ExecutorClosed("Native network runtime is closed")
        if self.connect_task is None or self.connect_task.done():
            if self.connect_task is not None and not self.connect_task.cancelled():
                exc = self.connect_task.exception()
                if exc is None and self.rpc is not None and self.failure is None:
                    return self.rpc
            self.failure = None
            self.connect_task = asyncio.create_task(self._connect(), name="source-network-connect")
        return await asyncio.shield(self.connect_task)

    async def inspect(self, policy: dict) -> dict:
        connection = await self.connection()
        return await connection.request("network/inspect", policy)

    async def application_http(self, method: str, params: dict, *, request=None) -> dict:
        connection = await self.connection()
        try:
            return await connection.request("applicationHttp/" + method, params,
                cleanup=method in {"closeRequest", "closeClient"})
        except ExecutorRpcError as error:
            typed = source_transport_error(error, request=request)
            if typed is not None:
                raise typed from error
            raise

    @staticmethod
    def _fallback_media_result(method: str, params: dict) -> dict | None:
        if method == "media/audioTokens":
            url = str(params.get("audioUrl") or "")
            raw_bytes = 0
            if url.startswith("data:") and "," in url:
                header, data = url.split(",", 1)
                if ";base64" in header.lower():
                    try:
                        raw_bytes = len(base64.b64decode(data, validate=False))
                    except Exception:
                        raw_bytes = len(data) * 3 // 4
                else:
                    raw_bytes = len(data.encode("utf-8"))
            else:
                raw_bytes = len(url.encode("utf-8"))
            # Conservative fallback matching ~32 tokens/sec at typical ~16 KB/sec audio bitrate.
            tokens = max(1, (raw_bytes + 499) // 500)
            return {"tokens": tokens}
        if method == "media/originalImageBytes":
            url = str(params.get("imageUrl") or "")
            if url.startswith("data:") and "," in url:
                header, data = url.split(",", 1)
                if ";base64" in header.lower():
                    try:
                        return {"bytes": len(base64.b64decode(data, validate=False))}
                    except Exception:
                        return {"bytes": len(data) * 3 // 4}
                return {"bytes": len(data.encode("utf-8"))}
            return {"bytes": None}
        return None

    def invoke_sync(self, method: str, params: dict, *, timeout: float = 15.0) -> dict:
        if not self.is_available():
            fallback = self._fallback_media_result(method, params)
            if fallback is not None:
                return fallback
            raise FileNotFoundError(f"Native network runtime is unavailable for this platform: {self.binary}")
        helper = _get_sync_helper(self.binary, self.directory)
        return helper.request(method, params, timeout=timeout)

    def inspect_sync(self, policy: dict) -> dict:
        return self.invoke_sync("network/inspect", policy)

    def append_network_amendment(self, *, path: Path, host: str, protocol: str, action: str) -> dict:
        return self.invoke_sync("network/appendAmendment", {"path": str(path), "host": host,
            "protocol": protocol, "action": action})

    async def _prepare(self, method: str, policy: dict, env: dict[str, str], *, environment_id: str,
            execution_id: str, attribution_token: str, decider: NetworkDecider | None, remote: bool,
            observer=None) -> PreparedNetworkLease:
        connection = await self.connection()
        if decider is not None:
            self.deciders[execution_id] = decider
        operation = asyncio.create_task(connection.request(method, {"policy": policy,
            "env": env, "environmentId": environment_id, "executionId": execution_id,
            "attributionToken": attribution_token, "enableApprovalFlow": decider is not None}),
            name=f"source-network-prepare-{execution_id}")
        try:
            prepared = await asyncio.shield(operation)
        except asyncio.CancelledError:
            # The actual native request still owns a possible route. Settle
            # and close it rather than losing it with the cancelled borrower.
            async def close_after_prepare():
                try:
                    result = await operation
                except BaseException:
                    self.deciders.pop(execution_id, None)
                    raise
                execution = _NetworkExecution(self, execution_id, result, remote=remote, observer=observer)
                self.leases[execution_id] = execution
                await execution.aclose()

            cleanup = asyncio.create_task(close_after_prepare(), name=f"cancelled-network-prepare-{execution_id}")
            self.pending_cleanup.add(cleanup)

            def settled(done):
                self.pending_cleanup.discard(done)
                if not done.cancelled() and (error := done.exception()) is not None:
                    self.cleanup_errors.append(error)

            cleanup.add_done_callback(settled)
            raise
        except BaseException:
            self.deciders.pop(execution_id, None)
            raise
        execution = _NetworkExecution(self, execution_id, prepared, remote=remote, observer=observer)
        self.leases[execution_id] = execution
        return PreparedNetworkLease(execution)

    async def prepare_local(self, policy: dict, env: dict[str, str], *, environment_id: str,
            execution_id: str, attribution_token: str, decider: NetworkDecider | None = None,
            observer=None) -> PreparedNetworkLease:
        return await self._prepare("network/prepareLocal", policy, env, environment_id=environment_id,
            execution_id=execution_id, attribution_token=attribution_token, decider=decider, remote=False, observer=observer)

    async def prepare_remote(self, policy: dict, *, environment_id: str, execution_id: str,
            attribution_token: str, decider: NetworkDecider | None = None, observer=None) -> PreparedNetworkLease:
        return await self._prepare("network/prepareRemote", policy, {}, environment_id=environment_id,
            execution_id=execution_id, attribution_token=attribution_token, decider=decider, remote=True, observer=observer)

    async def _close(self) -> None:
        recorded_errors = tuple(self.cleanup_errors)
        results = await asyncio.gather(*(lease.aclose() for lease in tuple(self.leases.values())),
            *tuple(self.pending_cleanup), return_exceptions=True)
        results.extend(recorded_errors)
        if self.connect_task is not None:
            await asyncio.gather(asyncio.shield(self.connect_task), return_exceptions=True)
        if self.rpc is not None:
            receipt = await self.rpc.close()
            if receipt.exit_code != 0 or receipt.forced:
                results.append(RuntimeError(f"Native network runtime did not close normally: {receipt}"))
        self.closed = True
        errors = [result for result in results if isinstance(result, Exception)]
        if errors:
            raise ExceptionGroup("Native network ownership did not close", errors)

    async def aclose(self) -> None:
        if self.close_task is None:
            self.close_task = asyncio.create_task(self._close(), name="source-network-runtime-close")
        await asyncio.shield(self.close_task)
