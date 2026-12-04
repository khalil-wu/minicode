"""Persistent cross-platform daemon pool for official Codex app-server subprocesses."""
from __future__ import annotations

import asyncio
import atexit
from contextlib import asynccontextmanager, suppress
from dataclasses import dataclass, field
import hashlib
import json
import os
import signal
import time
from typing import Any, Awaitable, Callable

from .transport import CodexClient, open_official_agent


def should_use_codex_pool(spec: dict[str, Any]) -> bool:
    """Return True when a Codex spec opts into persistent process reuse."""
    if spec.get("ephemeral_process") or spec.get("persistent") is False:
        return False
    if spec.get("persistent") is True:
        return True
    return bool(spec.get("connection_id") or spec.get("profile_path"))


def _env_digest(raw_env: Any) -> str:
    env = os.environ if raw_env is None else raw_env
    items = sorted((str(k), str(v)) for k, v in env.items())
    return hashlib.sha256(json.dumps(items, ensure_ascii=False).encode("utf-8")).hexdigest()


def _pool_key(spec: dict[str, Any], loop: asyncio.AbstractEventLoop) -> tuple[Any, ...]:
    owner_id = str(spec.get("connection_id") or spec.get("profile_path") or "default")
    command = str(spec.get("command") or "")
    args = tuple(str(arg) for arg in spec.get("args", ()))
    cwd = str(spec.get("cwd") or "")
    return (owner_id, command, args, cwd, _env_digest(spec.get("env")), id(loop))


_CRITICAL_CODEX_METHODS: frozenset[str] = frozenset({
    "_transport/closed",
    "turn/completed",
    "turn/started",
    "item/started",
    "item/completed",
    "error",
})


def _is_critical_codex_message(message: dict[str, Any]) -> bool:
    if not isinstance(message, dict):
        return False
    if "id" in message:
        return True
    return str(message.get("method") or "") in _CRITICAL_CODEX_METHODS


def _push_subscriber_message(queue: asyncio.Queue[dict[str, Any]], message: dict[str, Any]) -> None:
    try:
        queue.put_nowait(message)
        return
    except asyncio.QueueFull:
        pass
    is_critical = _is_critical_codex_message(message)
    internal = getattr(queue, "_queue", None)
    if internal is not None:
        # Prefer evicting the oldest non-critical delta frame so approvals,
        # item boundaries, and turn/completed are never silently lost.
        for idx, queued in enumerate(internal):
            if not _is_critical_codex_message(queued):
                del internal[idx]
                queue.put_nowait(message)
                return
        if not is_critical:
            # Queue contains only critical frames; shed this streaming delta.
            return
        # Both queue and incoming frame are critical: bypass soft cap by one
        # slot rather than deadlocking the turn on a dropped terminal/approval frame.
        internal.append(message)
        getters = getattr(queue, "_getters", None)
        while getters:
            waiter = getters.popleft()
            if not waiter.done():
                waiter.set_result(None)
                break
        return
    if not is_critical:
        return
    with suppress(asyncio.QueueEmpty):
        queue.get_nowait()
    queue.put_nowait(message)


@dataclass
class CodexSessionLease:
    """Turn-scoped lease over either a pooled or ephemeral CodexClient."""

    client: CodexClient
    notifications: asyncio.Queue[dict[str, Any]]
    pooled: bool
    _invalidate_cb: Callable[[bool], Awaitable[None]]
    _active_turns_cb: Callable[[], int] = field(default=lambda: 1)
    _bind_turn_cb: Callable[[str, str], None] = field(default=lambda _t, _u: None)

    def bind_turn(self, thread_id: str, turn_id: str) -> None:
        self._bind_turn_cb(thread_id, turn_id)

    def active_turn_count(self) -> int:
        return int(self._active_turns_cb())

    async def invalidate(self, *, force: bool = False) -> None:
        await self._invalidate_cb(force)


@dataclass
class _PooledCodexEntry:
    key: tuple[Any, ...]
    owner_id: str
    loop: asyncio.AbstractEventLoop
    client: CodexClient
    on_transport_closed: Callable[[_PooledCodexEntry], None]
    subscribers: list[asyncio.Queue[dict[str, Any]]] = field(default_factory=list)
    subscriber_bindings: dict[asyncio.Queue[dict[str, Any]], tuple[str, str]] = field(default_factory=dict)
    active_turns: int = 0
    last_used: float = field(default_factory=time.monotonic)
    pump_task: asyncio.Task[None] | None = None
    closing: bool = False
    _terminal_notified: bool = False

    def is_healthy(self) -> bool:
        proc = self.client.process
        return (
            not self.closing
            and not self.client.closed.is_set()
            and proc is not None
            and proc.returncode is None
            and (self.pump_task is None or not self.pump_task.done())
        )

    def start_pump(self) -> None:
        if self.pump_task is None:
            self.pump_task = asyncio.create_task(self._pump())

    def _notify_closed_once(self, message: dict[str, Any]) -> None:
        if self._terminal_notified:
            return
        self._terminal_notified = True
        for queue in list(self.subscribers):
            _push_subscriber_message(queue, message)

    def _route_server_request(self, message: dict[str, Any]) -> list[asyncio.Queue[dict[str, Any]]]:
        params = message.get("params") if isinstance(message.get("params"), dict) else {}
        req_thread = params.get("threadId")
        req_turn = params.get("turnId")
        subs = list(self.subscribers)
        if not subs:
            return []
        if req_thread is not None or req_turn is not None:
            matched: list[asyncio.Queue[dict[str, Any]]] = []
            for q in subs:
                bound = self.subscriber_bindings.get(q)
                if bound is None:
                    continue
                b_thread, b_turn = bound
                if (req_thread is None or b_thread == req_thread) and (req_turn is None or b_turn == req_turn):
                    matched.append(q)
            if matched:
                return matched
            # Fall back to unbound subscribers (e.g. during turn/start handoff)
            unbound = [q for q in subs if q not in self.subscriber_bindings]
            if unbound:
                return unbound
            return []
        # Server request lacks threadId/turnId: route only when a single subscriber owns the daemon
        return subs if len(subs) == 1 else []

    async def _pump(self) -> None:
        closed_payload = {"method": "_transport/closed", "params": {"message": "Codex daemon closed"}}
        try:
            while not self.closing:
                message = await self.client.notifications.get()
                if message.get("method") == "_transport/closed":
                    self._notify_closed_once(message)
                    break
                if "id" in message:
                    targets = self._route_server_request(message)
                    if targets:
                        for queue in targets:
                            _push_subscriber_message(queue, message)
                    else:
                        # No unambiguous turn owner on a shared daemon: reply once with -32601
                        # rather than broadcasting and causing concurrent turns to race.
                        with suppress(Exception):
                            await self.client.respond(
                                message["id"],
                                error={"code": -32601, "message": "Unsupported client request"},
                            )
                    continue
                for queue in list(self.subscribers):
                    _push_subscriber_message(queue, message)
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            closed_payload = {"method": "_transport/closed", "params": {"message": str(exc)}}
            self._notify_closed_once(closed_payload)
        finally:
            if not self.closing:
                self.closing = True
                self._notify_closed_once(closed_payload)
                self.on_transport_closed(self)

    async def close(self) -> None:
        if self.closing and self.client.closed.is_set() and (self.pump_task is None or self.pump_task.done()):
            return
        self.closing = True
        if self.pump_task is not None and not self.pump_task.done():
            self.pump_task.cancel()
            with suppress(asyncio.CancelledError):
                await self.pump_task
        self._notify_closed_once({"method": "_transport/closed", "params": {"message": "Codex daemon closed"}})
        with suppress(Exception):
            await self.client.close()


class CodexDaemonPool:
    """Manages persistent CodexClient instances reused across turns."""

    def __init__(self, *, idle_timeout_seconds: float = 600.0) -> None:
        self.idle_timeout_seconds = max(1.0, float(idle_timeout_seconds))
        self._entries: dict[tuple[Any, ...], _PooledCodexEntry] = {}
        self._loop_locks: dict[int, asyncio.Lock] = {}
        self._reapers: dict[int, asyncio.Task[None]] = {}

    def _lock_for_loop(self, loop: asyncio.AbstractEventLoop) -> asyncio.Lock:
        lid = id(loop)
        lock = self._loop_locks.get(lid)
        if lock is None:
            lock = asyncio.Lock()
            self._loop_locks[lid] = lock
        return lock

    def _ensure_reaper(self, loop: asyncio.AbstractEventLoop) -> None:
        lid = id(loop)
        task = self._reapers.get(lid)
        if task is None or task.done():
            self._reapers[lid] = asyncio.create_task(self._reaper_loop(lid))

    def _detach_closed_entry(self, entry: _PooledCodexEntry) -> None:
        if self._entries.get(entry.key) is entry:
            self._entries.pop(entry.key, None)

    async def _reaper_loop(self, lid: int) -> None:
        interval = min(30.0, max(1.0, self.idle_timeout_seconds / 2.0))
        try:
            while True:
                await asyncio.sleep(interval)
                now = time.monotonic()
                expired: list[_PooledCodexEntry] = []
                for key, entry in list(self._entries.items()):
                    if id(entry.loop) != lid:
                        continue
                    if not entry.is_healthy() or (
                        entry.active_turns <= 0 and now - entry.last_used >= self.idle_timeout_seconds
                    ):
                        self._entries.pop(key, None)
                        expired.append(entry)
                for entry in expired:
                    await entry.close()
                if not any(id(e.loop) == lid for e in self._entries.values()):
                    break
        except asyncio.CancelledError:
            raise

    @asynccontextmanager
    async def acquire(self, spec: dict[str, Any]):
        """Acquire a persistent CodexSessionLease or fall back to an ephemeral client."""
        if not should_use_codex_pool(spec):
            invalidated = False
            async with open_official_agent(spec) as client:
                async def _invalidate_ephemeral(_force: bool = False) -> None:
                    nonlocal invalidated
                    invalidated = True
                    await client.close()

                lease = CodexSessionLease(
                    client=client,
                    notifications=client.notifications,
                    pooled=False,
                    _invalidate_cb=_invalidate_ephemeral,
                )
                try:
                    yield lease
                finally:
                    if invalidated:
                        with suppress(Exception):
                            await client.close()
            return

        loop = asyncio.get_running_loop()
        key = _pool_key(spec, loop)
        owner_id = str(key[0])
        lock = self._lock_for_loop(loop)
        stale_entry: _PooledCodexEntry | None = None

        async with lock:
            entry = self._entries.get(key)
            if entry is not None and not entry.is_healthy():
                stale_entry = self._entries.pop(key, None)
                entry = None
            if entry is None:
                client = CodexClient(spec)
                try:
                    await client.start()
                    await client.initialize()
                except Exception:
                    with suppress(Exception):
                        await client.close()
                    raise
                entry = _PooledCodexEntry(
                    key=key,
                    owner_id=owner_id,
                    loop=loop,
                    client=client,
                    on_transport_closed=self._detach_closed_entry,
                )
                entry.start_pump()
                self._entries[key] = entry
                self._ensure_reaper(loop)

            subscriber: asyncio.Queue[dict[str, Any]] = asyncio.Queue(maxsize=4096)
            entry.subscribers.append(subscriber)
            entry.active_turns += 1
            entry.last_used = time.monotonic()

        if stale_entry is not None:
            await stale_entry.close()

        invalidated = False
        force_close = False

        async def _invalidate_pooled(force: bool = False) -> None:
            nonlocal invalidated, force_close
            invalidated = True
            if force:
                force_close = True
            # Never tear down a shared daemon while other concurrent turns are active,
            # unless the underlying transport itself died (force=True).
            if not force and entry.active_turns > 1:
                with suppress(ValueError):
                    entry.subscribers.remove(subscriber)
                entry.subscriber_bindings.pop(subscriber, None)
                return
            if self._entries.get(key) is entry:
                self._entries.pop(key, None)
            await entry.close()

        def _bind_turn(thread_id: str, turn_id: str) -> None:
            entry.subscriber_bindings[subscriber] = (str(thread_id), str(turn_id))

        lease = CodexSessionLease(
            client=entry.client,
            notifications=subscriber,
            pooled=True,
            _invalidate_cb=_invalidate_pooled,
            _active_turns_cb=lambda: entry.active_turns,
            _bind_turn_cb=_bind_turn,
        )
        try:
            yield lease
        finally:
            with suppress(ValueError):
                entry.subscribers.remove(subscriber)
            entry.subscriber_bindings.pop(subscriber, None)
            entry.active_turns = max(0, entry.active_turns - 1)
            entry.last_used = time.monotonic()
            should_close = force_close or not entry.is_healthy() or (invalidated and entry.active_turns == 0)
            if should_close:
                if self._entries.get(key) is entry:
                    self._entries.pop(key, None)
                await entry.close()

    async def invalidate(self, owner_id: str) -> None:
        """Close all pooled Codex daemons owned by `owner_id` (connection_id or profile_path)."""
        target = str(owner_id or "")
        matching: list[_PooledCodexEntry] = []
        for key, entry in list(self._entries.items()):
            if entry.owner_id == target:
                self._entries.pop(key, None)
                matching.append(entry)
        for entry in matching:
            await entry.close()

    async def invalidate_all(self) -> None:
        """Close every pooled Codex daemon across all keys."""
        entries = list(self._entries.values())
        self._entries.clear()
        for reaper in list(self._reapers.values()):
            if not reaper.done():
                reaper.cancel()
        if self._reapers:
            await asyncio.gather(*self._reapers.values(), return_exceptions=True)
        self._reapers.clear()
        for entry in entries:
            await entry.close()

    async def aclose(self) -> None:
        await self.invalidate_all()

    def close_sync_best_effort(self) -> None:
        """Best-effort interpreter-exit cleanup for remaining daemon subprocesses."""
        entries = list(self._entries.values())
        self._entries.clear()
        self._reapers.clear()
        for entry in entries:
            entry.closing = True
            entry.client._signal(signal.SIGTERM)


_DEFAULT_POOL: CodexDaemonPool | None = None


def default_codex_pool() -> CodexDaemonPool:
    global _DEFAULT_POOL
    if _DEFAULT_POOL is None:
        _DEFAULT_POOL = CodexDaemonPool()
        atexit.register(_DEFAULT_POOL.close_sync_best_effort)
    return _DEFAULT_POOL


@asynccontextmanager
async def acquire_codex_session(spec: dict[str, Any]):
    """Borrow a persistent or ephemeral CodexClient session matching `spec`."""
    async with default_codex_pool().acquire(spec) as lease:
        yield lease
