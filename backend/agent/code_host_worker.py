"""Owned stdio host for V8 isolates. No workspace or tool implementations are loaded."""
from __future__ import annotations

import asyncio
from collections import OrderedDict
import json
from pathlib import Path
import sys
import threading

# -I excludes cwd, user site packages and PYTHON* injection. The installed
# backend (or this checkout) supplies the host's own modules explicitly.
if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from backend.agent.code_execution_vm import (
    CodeVM,
    DEFAULT_MAX_EXECUTION_SECONDS,
    DEFAULT_MAX_HEAP_SIZE_BYTES,
)
from backend.agent.code_host_protocol import PROTOCOL_VERSION, encode_frame, frame_length
from backend.async_cleanup import to_thread_cancel_safe

MAX_SEEN_SESSIONS = 4096
MAX_ACTIVE_CELLS = 2048
MAX_INCOMING_QUEUE = 512
SUPPORTED_CAPABILITIES = ["cancel", "session_isolation", "session_resource_limits"]


def _parse_cell_limits(raw: object) -> dict[str, float | int]:
    if raw is None:
        return {}
    if not isinstance(raw, dict):
        raise ValueError("Code host session limits must be an object")
    parsed: dict[str, float | int] = {}
    if "max_yield_time_ms" in raw and raw["max_yield_time_ms"] is not None:
        yield_ms = float(raw["max_yield_time_ms"])
        if yield_ms <= 0:
            raise ValueError("max_yield_time_ms must be positive")
        parsed["max_execution_seconds"] = yield_ms / 1000.0
    if "max_execution_seconds" in raw and raw["max_execution_seconds"] is not None:
        seconds = float(raw["max_execution_seconds"])
        if seconds <= 0:
            raise ValueError("max_execution_seconds must be positive")
        parsed["max_execution_seconds"] = seconds
    if "max_heap_size_bytes" in raw and raw["max_heap_size_bytes"] is not None:
        heap_bytes = int(raw["max_heap_size_bytes"])
        if heap_bytes <= 0:
            raise ValueError("max_heap_size_bytes must be positive")
        parsed["max_heap_size_bytes"] = heap_bytes
    return parsed


class Host:
    def __init__(self, *, max_active_cells: int = MAX_ACTIVE_CELLS, max_seen_sessions: int = MAX_SEEN_SESSIONS):
        self.sessions: dict[str, dict[str, CodeVM]] = {}
        self.session_limits: dict[str, dict[str, float | int]] = {}
        self.seen_sessions: OrderedDict[str, None] = OrderedDict()
        self.max_active_cells = max(1, int(max_active_cells))
        self.max_seen_sessions = max(1, int(max_seen_sessions))
        self.requests: dict[int, tuple[dict, asyncio.Task]] = {}
        self.output_lock = asyncio.Lock()
        self.disconnected = False

    def _record_seen_session(self, session_id: str) -> None:
        self.seen_sessions[session_id] = None
        while len(self.seen_sessions) > self.max_seen_sessions:
            self.seen_sessions.popitem(last=False)

    async def send(self, message: dict) -> None:
        if self.disconnected:
            return
        frame = encode_frame(message)
        def write():
            sys.stdout.buffer.write(frame)
            sys.stdout.buffer.flush()
        async with self.output_lock:
            await to_thread_cancel_safe(write)

    async def close_cells(self, session_id: str, cell_id: str | None = None) -> None:
        cells = self.sessions[session_id]
        if cell_id is not None:
            selected = {cell_id: cells.pop(cell_id)}
        else:
            selected = self.sessions.pop(session_id)
            self.session_limits.pop(session_id, None)
        tasks = [task for request, task in self.requests.values()
                 if request.get("session") == session_id and request.get("cell") in selected
                 and request["method"] == "step" and task is not asyncio.current_task()]
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        for vm in selected.values():
            vm.close()

    async def handle(self, request: dict) -> None:
        request_id = request["id"]
        try:
            session_id = request["session"]
            match request["method"]:
                case "open":
                    if session_id in self.seen_sessions or session_id in self.sessions:
                        raise ValueError("Code host session ID has already been used")
                    limits = _parse_cell_limits(request.get("limits"))
                    self._record_seen_session(session_id)
                    self.sessions[session_id] = {}
                    self.session_limits[session_id] = limits
                    result = None
                case "create":
                    cells = self.sessions[session_id]
                    cell_id = request["cell"]
                    if cell_id in cells:
                        raise ValueError("Code cell has already started")
                    if sum(map(len, self.sessions.values())) >= self.max_active_cells:
                        raise ValueError("Code host has too many active cells")
                    merged_limits = dict(self.session_limits.get(session_id) or {})
                    merged_limits.update(_parse_cell_limits(request.get("limits")))
                    cells[cell_id] = CodeVM(
                        max_execution_seconds=merged_limits.get(
                            "max_execution_seconds", DEFAULT_MAX_EXECUTION_SECONDS
                        ),
                        max_heap_size_bytes=merged_limits.get(
                            "max_heap_size_bytes", DEFAULT_MAX_HEAP_SIZE_BYTES
                        ),
                    )
                    result = None
                case "step":
                    result = await self.sessions[session_id][request["cell"]].step(request["operation"], request["payload"])
                case "close":
                    await self.close_cells(session_id, request["cell"])
                    result = None
                case "shutdown":
                    await self.close_cells(session_id)
                    result = None
                case _:
                    raise ValueError(f"Unknown code host method: {request['method']}")
            response = {"id": request_id, "result": result}
        except asyncio.CancelledError:
            response = {"id": request_id, "error": "Code host request cancelled"}
        except Exception as error:
            response = {"id": request_id, "error": f"{type(error).__name__}: {error}"}
        try:
            await self.send(response)
        finally:
            self.requests.pop(request_id, None)

    async def run(self) -> None:
        loop = asyncio.get_running_loop()
        incoming: asyncio.Queue = asyncio.Queue(maxsize=MAX_INCOMING_QUEUE)
        stop_reading = threading.Event()

        def enqueue_from_reader(item: object) -> bool:
            if stop_reading.is_set() or loop.is_closed():
                return False
            try:
                future = asyncio.run_coroutine_threadsafe(incoming.put(item), loop)
                while not stop_reading.is_set():
                    try:
                        future.result(timeout=0.1)
                        return True
                    except TimeoutError:
                        continue
                future.cancel()
                return False
            except Exception:
                return False

        def read_input():
            try:
                while not stop_reading.is_set() and (header := sys.stdin.buffer.read(4)):
                    length = frame_length(header)
                    payload = sys.stdin.buffer.read(length)
                    if len(payload) != length:
                        raise EOFError("Truncated code host frame")
                    if not enqueue_from_reader(json.loads(payload)):
                        return
            except Exception as error:
                enqueue_from_reader(error)
            finally:
                enqueue_from_reader(None)

        threading.Thread(target=read_input, name="code-host-input", daemon=True).start()
        hello = await incoming.get()
        if hello != {"hello": PROTOCOL_VERSION}:
            stop_reading.set()
            raise ValueError("Unsupported code host handshake")
        await self.send({"ready": PROTOCOL_VERSION, "capabilities": list(SUPPORTED_CAPABILITIES)})
        try:
            while (message := await incoming.get()) is not None:
                if isinstance(message, Exception):
                    raise message
                if "cancel" in message:
                    pending = self.requests.get(message["cancel"])
                    if pending is not None and pending[0]["method"] == "step":
                        pending[1].cancel()
                else:
                    request_id = message["id"]
                    if request_id in self.requests:
                        raise ValueError("Duplicate code host request ID")
                    if len(self.requests) >= 256:
                        await self.send({"id": request_id, "error": "Code host has too many in-flight requests"})
                        continue
                    task = asyncio.create_task(self.handle(message), name=f"code-host:{request_id}")
                    self.requests[request_id] = (message, task)
                    def finished(done):
                        if not done.cancelled() and (error := done.exception()) is not None:
                            try:
                                incoming.put_nowait(error)
                            except asyncio.QueueFull:
                                pass
                    task.add_done_callback(finished)
                    # Enter the request before a queued cancellation can stop
                    # it; even cancelled V8 operations must send their receipt.
                    await asyncio.sleep(0)
        finally:
            self.disconnected = True
            stop_reading.set()
            while not incoming.empty():
                try:
                    incoming.get_nowait()
                except asyncio.QueueEmpty:
                    break
            tasks = [task for _, task in self.requests.values()]
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
            for cells in self.sessions.values():
                for vm in cells.values():
                    vm.close()
            self.sessions.clear()
            self.session_limits.clear()


if __name__ == "__main__":
    asyncio.run(Host().run())
