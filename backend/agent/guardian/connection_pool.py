"""Source Luna Snapshot connection leases, background prewarm and HTTP selection."""
from __future__ import annotations

import asyncio
import time
from contextlib import aclosing
from dataclasses import dataclass

import httpx
from websockets.exceptions import WebSocketException
from websockets.protocol import State

from backend.application_network import (
    ApplicationNetworkDenied,
    application_network_policy,
    application_websocket_connect,
)
from backend.llm.base import emit_provider_lifecycle_response
from backend.ids import new_uuid7 as new_classification_id
from backend.llm.provider_contracts import ProviderRegistrationError
from backend.llm.responses_websocket import (
    RESPONSES_WEBSOCKET_MAX_FRAME_BYTES,
    RESPONSES_WEBSOCKET_MAX_MESSAGE_BYTES,
    WEBSOCKET_BETA,
    connect,
)


INITIAL_WEBSOCKET_CONNECTIONS = 8
MAX_CONCURRENT_REQUESTS = 16
MAX_CONCURRENT_OPENS = 4
REFILL_LOW_WATERMARK = INITIAL_WEBSOCKET_CONNECTIONS // 2
CONNECT_COOLDOWN = 5 * 60
MAX_WEBSOCKET_AGE = 55 * 60
WEBSOCKET_CONNECT_TIMEOUT = 15.0
STREAM_IDLE_TIMEOUT = 300.0


def _effective_low_watermark() -> int:
    return min(REFILL_LOW_WATERMARK, INITIAL_WEBSOCKET_CONNECTIONS // 2)


@dataclass
class GuardianClientSetup:
    adapter: object
    url: str
    proxy: str | None
    headers: dict
    key: tuple
    classifier_route: bool


@dataclass
class PooledConnection:
    socket: object
    thread_id: str
    key: tuple
    classifier_route: bool
    expires_at: float


class GuardianConnectionLease:
    def __init__(self, pool, setup, thread_id, connection):
        self.pool = pool
        self.setup = setup
        self.thread_id = thread_id
        self.connection = connection
        self.classifier_route = connection.classifier_route if connection is not None else setup.classifier_route
        self.completed = False
        self.closed = False
        self.stream_idle_timeout = pool.stream_idle_timeout
        pool.active.add(self)

    @property
    def mode(self):
        return "websocket" if self.connection is not None else "http"

    async def events(self, request, *, metadata, cancel_event):
        if self.connection is None:
            events = self.setup.adapter.guardian_classification_events(request,
                headers=self.setup.headers, metadata=metadata, cancel_event=cancel_event,
                stream_idle_timeout=self.stream_idle_timeout)
        else:
            events = self.setup.adapter.guardian_classification_websocket_events(request,
                socket=self.connection.socket, headers=self.setup.headers,
                metadata=metadata, cancel_event=cancel_event,
                stream_idle_timeout=self.stream_idle_timeout)
        async with aclosing(events):
            async for event in events:
                yield event

    async def aclose(self):
        if self.closed:
            return
        self.closed = True
        self.pool.active.discard(self)
        connection, self.connection = self.connection, None
        try:
            if connection is not None:
                can_reuse = (
                    self.completed
                    and not self.pool.closed
                    and connection.socket.state == State.OPEN
                    and self.pool.clock() < connection.expires_at
                    and len(self.pool.idle) < INITIAL_WEBSOCKET_CONNECTIONS
                )
                if can_reuse:
                    self.pool.idle.append(connection)
                else:
                    await self.pool.close_connection(connection)
        finally:
            self.pool.classifications.release()

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_):
        await self.aclose()


class GuardianConnectionPool:
    def __init__(self, setup_source, *, clock=time.monotonic):
        self.setup_source = setup_source
        self.clock = clock
        self.idle = []
        self.active = set()
        self.classifications = asyncio.Semaphore(MAX_CONCURRENT_REQUESTS)
        self.sockets = asyncio.Semaphore(MAX_CONCURRENT_REQUESTS)
        self.replenishing = None
        self.retry_after = None
        self.connect_timeout = WEBSOCKET_CONNECT_TIMEOUT
        self.stream_idle_timeout = STREAM_IDLE_TIMEOUT
        self.closed = False
        self.audit = []

    def replenish(self, context):
        if self.closed or self.replenishing is not None:
            return None
        if self.retry_after is not None and self.clock() < self.retry_after:
            return None
        task = asyncio.create_task(self._replenish(context))
        self.replenishing = task
        task.add_done_callback(self._replenished)
        return task

    def _replenished(self, task):
        if self.replenishing is task:
            self.replenishing = None
        if not task.cancelled() and task.exception() is not None:
            self.audit.append({"operation": "prewarm", "status": "failed", "error": str(task.exception())})

    async def _open_one(self, context) -> bool:
        socket = None
        retained = False
        started = self.clock()
        try:
            thread_id = new_classification_id()
            setup = await self.setup_source(context, thread_id)
            policy = getattr(setup.adapter, "_network_policy", None) or application_network_policy()
            socket = await application_websocket_connect(
                setup.url,
                connect,
                policy=policy,
                proxy_resolver=lambda _url: setup.proxy,
                additional_headers={**setup.headers, "OpenAI-Beta": WEBSOCKET_BETA},
                max_size=(RESPONSES_WEBSOCKET_MAX_MESSAGE_BYTES, RESPONSES_WEBSOCKET_MAX_FRAME_BYTES),
                max_queue=1,
                open_timeout=self.connect_timeout,
                close_timeout=1,
            )
            await emit_provider_lifecycle_response(
                _context_metadata(context),
                socket.response.status_code,
                socket.response.headers,
            )
            if not self.closed and len(self.idle) < INITIAL_WEBSOCKET_CONNECTIONS:
                self.idle.append(
                    PooledConnection(
                        socket,
                        thread_id,
                        setup.key,
                        setup.classifier_route,
                        self.clock() + MAX_WEBSOCKET_AGE,
                    )
                )
                socket = None
                retained = True
            self.audit.append(
                {
                    "operation": "prewarm",
                    "status": "completed",
                    "duration_ms": int((self.clock() - started) * 1000),
                }
            )
            return True
        except (
            TimeoutError,
            httpx.TransportError,
            WebSocketException,
            ApplicationNetworkDenied,
            OSError,
            ProviderRegistrationError,
        ) as error:
            if isinstance(error, TimeoutError):
                self.retry_after = self.clock() + CONNECT_COOLDOWN
            self.audit.append(
                {
                    "operation": "prewarm",
                    "status": "failed",
                    "error": str(error),
                    "duration_ms": int((self.clock() - started) * 1000),
                }
            )
            return False
        finally:
            try:
                if socket is not None:
                    try:
                        await socket.close()
                    except BaseException:
                        pass
            finally:
                # Only an idle connection takes ownership of the socket permit.
                if not retained:
                    self.sockets.release()

    async def _replenish(self, context):
        self.retry_after = None
        opening: set[asyncio.Task[bool]] = set()
        failed = False
        try:
            while True:
                while (
                    not failed
                    and not self.closed
                    and len(self.idle) + len(opening) < INITIAL_WEBSOCKET_CONNECTIONS
                    and len(opening) < MAX_CONCURRENT_OPENS
                    and not self.sockets.locked()
                ):
                    await self.sockets.acquire()
                    try:
                        opening.add(asyncio.create_task(self._open_one(context)))
                    except BaseException:
                        self.sockets.release()
                        raise
                if not opening:
                    break
                done, opening = await asyncio.wait(opening, return_when=asyncio.FIRST_COMPLETED)
                for finished in done:
                    try:
                        ok = finished.result()
                    except Exception as error:
                        failed = True
                        self.audit.append({"operation": "prewarm", "status": "failed", "error": str(error)})
                    else:
                        if not ok:
                            failed = True
        finally:
            if opening:
                for task in opening:
                    if not task.done():
                        task.cancel()
                await asyncio.gather(*opening, return_exceptions=True)

    async def lease(self, context):
        if self.closed:
            raise RuntimeError("Guardian connection pool is closed")
        await self.classifications.acquire()
        try:
            if self.closed:
                raise RuntimeError("Guardian connection pool is closed")
            thread_id = new_classification_id()
            setup = await self.setup_source(context, thread_id)
            if self.closed:
                raise RuntimeError("Guardian connection pool is closed")
            while self.idle:
                connection = self.idle.pop()
                if (
                    connection.key == setup.key
                    and self.clock() < connection.expires_at
                    and connection.socket.state == State.OPEN
                ):
                    if len(self.idle) <= _effective_low_watermark():
                        self.replenish(context)
                    setup.headers.update(
                        {
                            "thread_id": connection.thread_id,
                            "x-codex-window-id": f"{connection.thread_id}:0",
                            "x-client-request-id": connection.thread_id,
                        }
                    )
                    return GuardianConnectionLease(self, setup, connection.thread_id, connection)
                await self.close_connection(connection)
            self.replenish(context)
            return GuardianConnectionLease(self, setup, thread_id, None)
        except BaseException:
            self.classifications.release()
            raise

    async def close_connection(self, connection):
        try:
            await connection.socket.close()
        except Exception:
            pass
        finally:
            self.sockets.release()

    async def prewarm(self, context):
        if self.closed:
            return
        existing = self.replenishing
        if existing is not None:
            await asyncio.shield(existing)
        task = self.replenish(context)
        if task is not None:
            await task

    async def aclose(self):
        self.closed = True
        task = self.replenishing
        if task is not None:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
        idle, self.idle = self.idle, []
        await asyncio.gather(
            *(lease.aclose() for lease in tuple(self.active)),
            *(self.close_connection(connection) for connection in idle),
            return_exceptions=True,
        )


def _context_metadata(context):
    turn = context.run_context.llm_turn_context if context.run_context is not None else None
    return turn.request_metadata() if turn is not None else {}
