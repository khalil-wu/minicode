"""Captured MCP connections shared by step views of one receiving thread."""
from __future__ import annotations

import asyncio
import logging
from copy import deepcopy
from dataclasses import dataclass
import time
import threading
import uuid
from collections import OrderedDict
from contextlib import suppress
from typing import Any, Awaitable, Callable

from backend.async_cleanup import (
    CANCELLATION_DRAIN_TIMEOUT_SECONDS,
    _consume_task_result,
    cancel_and_drain,
    raise_collected_errors,
)

logger = logging.getLogger(__name__)
NOTIFICATION_REFRESH_COOLDOWN = 5.0
LEASE_CAPABILITY = "codex/connection-lease"
LEASE_META_KEY = "codex/connectionLease"
LEASE_REQUEST_TIMEOUT = 5.0
CODEX_MCP_PROTOCOL_VERSION = "2026-07-28"


@dataclass(frozen=True)
class MCPStartupResult:
    client: Any
    tools: tuple
    instructions: str


class MCPToolCatalog:
    """The exact client's published catalog and ordinary notification refresh."""

    def __init__(self, client=None) -> None:
        self.client = client
        self.current_result: MCPStartupResult | None = None
        self.cache = None
        self.revision = 0
        self.notification_revision = 0
        self.listed_notification_revision = 0
        self._invalidated_notification_revision = 0
        self._refresh_lock = asyncio.Lock()
        self._refresh_waiters: set[asyncio.Task] = set()
        self.retry_after: float | None = None
        self.last_error: BaseException | None = None

    def initialize(self, tools, instructions: str) -> None:
        self.current_result = MCPStartupResult(self.client, tuple(tools), instructions)

    def notifications_current(self) -> bool:
        return self.notification_revision == self.listed_notification_revision

    def invalidate_notified_cache(self) -> None:
        if self.cache is not None and self._invalidated_notification_revision != self.notification_revision:
            self.cache.invalidate()
            self._invalidated_notification_revision = self.notification_revision

    def notify_tools_changed(self, *, invalidate_cache: bool) -> None:
        self.notification_revision += 1
        if invalidate_cache:
            self.invalidate_notified_cache()

    async def refresh_after_notifications(self, timeout: float) -> MCPStartupResult:
        if self.notifications_current():
            return self.current_result
        loop = asyncio.get_running_loop()
        deadline = loop.time() + timeout
        waiter = asyncio.current_task()
        self._refresh_waiters.add(waiter)
        attempted = False
        try:
            async with asyncio.timeout_at(deadline):
                async with self._refresh_lock:
                    if self.notifications_current() or self.retry_after is not None and loop.time() < self.retry_after:
                        return self.current_result
                    attempted = True
                    # Cancellation during fetching keeps this shared bound too.
                    self.retry_after = deadline + NOTIFICATION_REFRESH_COOLDOWN
                    self.invalidate_notified_cache()
                    for _ in range(2):
                        revision = self.notification_revision
                        ticket = self.cache.begin_fetch() if self.cache is not None else None
                        listing_error = None
                        try:
                            tools = await self.client.list_tools(publish=False)
                        except Exception as exc:
                            listing_error = exc
                        if revision != self.notification_revision:
                            continue
                        if listing_error is not None:
                            raise listing_error
                        # No await separates execution authority from its directory.
                        self.client.publish_tools(tools)
                        self.current_result = MCPStartupResult(self.client, tuple(tools), self.client.instructions)
                        self.revision += 1
                        self.listed_notification_revision = revision
                        if self.cache is not None:
                            self.cache.publish(ticket, tools, self.current_result.instructions)
                        self.retry_after = None
                        self.last_error = None
                        return self.current_result
                    raise ConnectionError("MCP tool list changed during catalog refresh")
        except asyncio.CancelledError as exc:
            if attempted:
                cooldown_until = loop.time() + NOTIFICATION_REFRESH_COOLDOWN
                self.retry_after = (
                    min(self.retry_after, cooldown_until)
                    if self.retry_after is not None
                    else cooldown_until
                )
                self.last_error = exc
            raise
        except Exception as exc:
            if attempted:
                self.retry_after = loop.time() + NOTIFICATION_REFRESH_COOLDOWN
                self.last_error = exc
            raise
        finally:
            self._refresh_waiters.remove(waiter)

    async def cancel_refresh(self) -> None:
        tasks = tuple(task for task in self._refresh_waiters if task is not asyncio.current_task())
        for task in tasks:
            task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)


class MCPConnection:
    """One initialize/tools-list attempt; a view's timeout never owns that attempt."""

    def __init__(self, *, factory: Callable[[MCPConnection], Awaitable[Any]],
            close: Callable[[Any], Awaitable[None]], identity: Any) -> None:
        self.identity = identity
        self.factory = factory
        self.close_client = close
        self.client = None
        self.task: asyncio.Task[MCPStartupResult] | None = None
        self.views: set[MCPConnectionView] = set()
        self.retired = False
        self.closed = False
        self._startup_deadline: tuple[int, float] | None = None
        self._startup_slot: asyncio.Semaphore | None = None
        self._close_task: asyncio.Task[None] | None = None
        self.catalog_identity = None
        self.tool_catalog = MCPToolCatalog()
        self.startup_error: BaseException | None = None
        self._client_closed = False

    @property
    def current_result(self) -> MCPStartupResult | None:
        return self.tool_catalog.current_result

    @property
    def catalog_cache(self):
        return self.tool_catalog.cache

    @property
    def disconnected(self) -> bool:
        if self.closed or self.retired:
            return True
        if self.task is not None and self.task.done():
            if self.startup_error is not None or self.task.cancelled():
                return True
            if bool(getattr(self.client, "_http_recovering", False)):
                return False
            return self.client is None or not bool(getattr(self.client, "connected", False))
        return False

    def acquire(self, *, on_disconnect, on_tools_changed, on_release=None,
            refresh_tool_list=True, refresh_timeout=30.0) -> MCPConnectionView:
        view = MCPConnectionView(self, on_disconnect, on_tools_changed, on_release,
            refresh_tool_list=refresh_tool_list, refresh_timeout=refresh_timeout)
        self.views.add(view)
        if refresh_tool_list:
            self.tool_catalog.invalidate_notified_cache()
        return view

    def start(self, *, startup_slot: asyncio.Semaphore | None = None) -> asyncio.Task[MCPStartupResult]:
        if self.closed:
            raise RuntimeError("The captured MCP connection is closed")
        if self.task is None:
            self._startup_slot = startup_slot
            self.task = asyncio.create_task(self._start(), name="mcp-connection-startup")
            self.task.add_done_callback(_consume_task_result)
        return self.task

    async def _start(self) -> MCPStartupResult:
        try:
            if self._startup_slot is not None:
                async with self._startup_slot:
                    return await self._initialize()
            return await self._initialize()
        except BaseException as exc:
            self.startup_error = exc
            await self._close_client()
            raise

    async def _initialize(self) -> MCPStartupResult:
        ticket = self.catalog_cache.begin_fetch() if self.catalog_cache is not None else None
        factory, self.factory = self.factory, None
        self.client = await factory(self)
        self.tool_catalog.client = self.client
        await self.client.connect()
        if self.catalog_cache is not None and not self.client.tool_catalog_cacheable:
            self.catalog_cache.disable()
        tools = await self.client.list_tools()
        self.tool_catalog.initialize(tools, self.client.instructions)
        result = self.current_result
        if self.catalog_cache is not None:
            self.catalog_cache.publish(ticket, result.tools, result.instructions)
        return result

    def attach_catalog(self, cache, identity, *, context=None) -> None:
        if self.catalog_cache is not None:
            return
        self.tool_catalog.cache = context if context is not None else cache.context(identity)
        self.catalog_identity = identity

    async def ready(self) -> MCPStartupResult:
        result = await asyncio.shield(self.start())
        if not result.client.connected:
            raise ConnectionError("The captured MCP connection is no longer connected")
        return self.current_result or result

    async def refresh_catalog(self, timeout: float) -> MCPStartupResult:
        return await self.tool_catalog.refresh_after_notifications(timeout)

    def startup_deadline(self, grace_ms: int, default_deadline: float) -> float:
        if self._startup_deadline is None or self._startup_deadline[0] != grace_ms:
            self._startup_deadline = (grace_ms, default_deadline)
        return self._startup_deadline[1]

    async def notify_disconnect(self, server_name: str) -> None:
        for view in tuple(self.views):
            if not view.released:
                try:
                    await view.on_disconnect(server_name)
                except Exception:
                    logger.warning(
                        "MCP view on_disconnect callback failed for %s",
                        server_name,
                        exc_info=True,
                    )

    async def notify_tools_changed(self, server_name: str) -> None:
        self.tool_catalog.notify_tools_changed(invalidate_cache=any(
            view.refresh_tool_list for view in self.views if not view.released))
        for view in tuple(self.views):
            if not view.released:
                try:
                    await view.on_tools_changed(server_name)
                except Exception:
                    logger.warning(
                        "MCP view on_tools_changed callback failed for %s",
                        server_name,
                        exc_info=True,
                    )

    async def _close(self) -> None:
        self.retired = True
        await self.tool_catalog.cancel_refresh()
        tasks = [task for task in (self.task,) if task is not None and not task.done()]
        for task in tasks:
            task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        await self._close_client()
        self.factory = None
        self.closed = True

    async def _close_client(self) -> None:
        if not self._client_closed:
            await self.close_client(self.client)
            self._client_closed = True

    async def aclose(self) -> None:
        if self._close_task is None:
            self._close_task = asyncio.create_task(self._close(), name="mcp-connection-close")
        try:
            await asyncio.shield(self._close_task)
        except BaseException:
            if self._close_task is not None and self._close_task.done():
                self._close_task = None
            raise

    async def cancel_startup(self) -> None:
        if self.task is not None and not self.task.done():
            await self.aclose()

    def startup_pending(self) -> bool:
        return self.current_result is None and self.startup_error is None and (self.task is None or not self.task.done())


@dataclass(eq=False)
class MCPConnectionView:
    connection: MCPConnection
    on_disconnect: Callable[[str], Awaitable[None]]
    on_tools_changed: Callable[[str], Awaitable[None]]
    on_release: Callable[[MCPConnection], Awaitable[None]] | None = None
    released: bool = False
    refresh_tool_list: bool = True
    refresh_timeout: float = 30.0

    @property
    def client(self):
        return self.connection.client

    async def wait_for_startup(self) -> MCPStartupResult:
        result = await self.connection.ready()
        if self.refresh_tool_list:
            try:
                result = await self.connection.refresh_catalog(self.refresh_timeout)
            except Exception:
                logger.warning("MCP tool catalog refresh failed; retaining the previous catalog", exc_info=True)
        return result

    async def aclose(self) -> bool:
        if not self.released:
            self.released = True
            self.connection.views.remove(self)
            if self.on_release is not None:
                await self.on_release(self.connection)
        return True


@dataclass(frozen=True)
class MCPCachedCatalog:
    tools: tuple
    instructions: str
    published_at: float
    generation: int
    revision: int

    def current(self) -> bool:
        return time.monotonic() - self.published_at <= 30 * 60

    def copy_tools(self):
        return list(deepcopy(self.tools))


@dataclass
class _CatalogEntry:
    snapshot: MCPCachedCatalog | None = None
    deadline: tuple[int, float] | None = None
    revision: int = 0
    disabled: bool = False


class MCPCatalogContext:
    def __init__(self, cache, entry):
        self.cache, self.entry = cache, entry

    def get(self, fallback=None) -> MCPCachedCatalog | None:
        with self.cache.lock:
            entry = self.entry
            snapshot = entry.snapshot
            if entry.disabled or snapshot is not None and snapshot.revision != entry.revision:
                return None
            return snapshot if snapshot is not None and snapshot.current() else fallback

    def deadline(self, grace_ms: int, default_deadline: float) -> float:
        with self.cache.lock:
            entry = self.entry
            if entry.disabled or entry.snapshot is not None and entry.snapshot.current() and entry.snapshot.revision == entry.revision:
                return default_deadline
            if entry.deadline is None or entry.deadline[0] != grace_ms:
                entry.deadline = (grace_ms, default_deadline)
            return entry.deadline[1]

    def begin_fetch(self):
        with self.cache.lock:
            self.cache.generation += 1
            return self.cache.generation, self.entry.revision

    def publish(self, ticket, tools, instructions: str) -> None:
        with self.cache.lock:
            entry = self.entry
            generation, revision = ticket
            if entry.disabled or entry.snapshot is not None and generation <= entry.snapshot.generation:
                return
            copied = deepcopy(tuple(tools))
            for tool in copied:
                tool.annotations = {}
            entry.snapshot = MCPCachedCatalog(copied, instructions, time.monotonic(), generation, revision)
            entry.deadline = None

    def invalidate(self) -> None:
        with self.cache.lock:
            self.entry.revision += 1

    def disable(self) -> None:
        with self.cache.lock:
            self.entry.disabled, self.entry.snapshot = True, None


class MCPToolCatalogCache:
    def __init__(self) -> None:
        self.entries: OrderedDict[Any, _CatalogEntry] = OrderedDict()
        self.generation = 0
        self.lock = threading.RLock()

    def _entry(self, identity):
        entry = self.entries.pop(identity, None) or _CatalogEntry()
        self.entries[identity] = entry
        while len(self.entries) > 32:
            self.entries.popitem(last=False)
        return entry

    def context(self, identity) -> MCPCatalogContext | None:
        if identity is None:
            return None
        with self.lock:
            return MCPCatalogContext(self, self._entry(identity))


TOOL_CATALOG_CACHE = MCPToolCatalogCache()


class _LeasedMCPClientProxy:
    """Thread-scoped proxy over a shared 2026-07-28 MCPClient carrying a unique lease ID."""

    def __init__(self, client: Any, lease: "MCPServerLease") -> None:
        self._client = client
        self._lease = lease

    @property
    def lease_id(self) -> str:
        return self._lease.lease_id

    @property
    def underlying_client(self) -> Any:
        return self._client

    def _with_lease_meta(self, request_meta: dict[str, Any] | None) -> dict[str, Any] | None:
        if not self._lease.server_tracks_leases:
            if not request_meta or LEASE_META_KEY not in request_meta:
                return request_meta
            stripped = dict(request_meta)
            stripped.pop(LEASE_META_KEY, None)
            return stripped or None
        merged = dict(request_meta) if request_meta else {}
        # Host-reserved key: always overwrite any caller-supplied lease ID.
        merged[LEASE_META_KEY] = self._lease.lease_id
        return merged

    async def _run_scoped(self, awaitable: Awaitable[Any]) -> Any:
        task = asyncio.create_task(awaitable)
        self._lease.track_request_task(task)
        try:
            return await task
        finally:
            self._lease.untrack_request_task(task)

    async def call_tool(
        self,
        tool_name: str,
        arguments: dict[str, Any] | None = None,
        *,
        request_owner: dict[str, Any] | None = None,
        request_meta: dict[str, Any] | None = None,
    ) -> Any:
        return await self._run_scoped(
            self._client.call_tool(
                tool_name,
                arguments,
                request_owner=request_owner,
                request_meta=self._with_lease_meta(request_meta),
            )
        )

    async def read_resource(
        self,
        uri: str,
        *,
        request_owner: dict[str, Any] | None = None,
        request_meta: dict[str, Any] | None = None,
    ) -> Any:
        return await self._run_scoped(
            self._client.read_resource(
                uri,
                request_owner=request_owner,
                request_meta=self._with_lease_meta(request_meta),
            )
        )

    async def read_resource_result(
        self,
        uri: str,
        *,
        request_owner: dict[str, Any] | None = None,
        request_meta: dict[str, Any] | None = None,
    ) -> Any:
        return await self._run_scoped(
            self._client.read_resource_result(
                uri,
                request_owner=request_owner,
                request_meta=self._with_lease_meta(request_meta),
            )
        )

    async def close(self) -> bool:
        await self._lease.release()
        return True

    async def finish_pending_cleanup(self) -> bool:
        await self._lease.release()
        return True

    def __getattr__(self, name: str) -> Any:
        return getattr(self._client, name)


class _SharedPoolEntry:
    """Process-level shared stdio connection entry (1:1 with codex-mcp Entry)."""

    def __init__(
        self,
        *,
        pool: "SharedMCPConnectionPool",
        pool_key: tuple[int, Any],
        connection: MCPConnection,
    ) -> None:
        self.pool = pool
        self.pool_key = pool_key
        self.connection = connection
        self.owners: int = 1
        self.sharing_declined = asyncio.Event()
        self.sharing_negotiated = False
        self.private_owned_by_creator = False
        self.removed = False
        self.subscribers: set["_SharedMCPConnection"] = set()
        self._lock = threading.RLock()

    def remove_from_pool(self) -> None:
        self.removed = True
        self.pool._remove_entry(self)

    def try_add_owner(self) -> bool:
        with self._lock:
            if self.removed or self.owners <= 0 or self.sharing_declined.is_set():
                return False
            if self.connection.disconnected:
                return False
            self.owners += 1
            return True

    def release_owner(self) -> int:
        with self._lock:
            if self.owners > 0:
                self.owners -= 1
            return self.owners

    async def broadcast_disconnect(self, server_name: str) -> None:
        self.remove_from_pool()
        for subscriber in tuple(self.subscribers):
            await subscriber.notify_disconnect(server_name)

    async def broadcast_tools_changed(self, server_name: str) -> None:
        for subscriber in tuple(self.subscribers):
            await subscriber.notify_tools_changed(server_name)


class MCPServerLease:
    """One thread/conversation lease on a shared 2026-07-28 stdio MCP process."""

    def __init__(self, *, entry: _SharedPoolEntry, role: str) -> None:
        self.lease_id: str = str(uuid.uuid4())
        self.entry = entry
        self.role = role
        self.server_tracks_leases = False
        self.released = False
        self._owner_held = True
        self._opened_task: asyncio.Task[None] | None = None
        self._opened_ok = False
        self._inflight_tasks: set[asyncio.Task[Any]] = set()
        self._release_task: asyncio.Task[None] | None = None

    def track_request_task(self, task: asyncio.Task[Any]) -> None:
        self._inflight_tasks.add(task)

    def untrack_request_task(self, task: asyncio.Task[Any]) -> None:
        self._inflight_tasks.discard(task)

    async def cancel_inflight_requests(self) -> None:
        current = asyncio.current_task()
        pending = [t for t in tuple(self._inflight_tasks) if not t.done() and t is not current]
        if pending:
            await cancel_and_drain(
                pending,
                timeout=CANCELLATION_DRAIN_TIMEOUT_SECONDS,
                label=f"MCP lease {self.lease_id} requests",
            )

    async def open_on_server(self, client: Any) -> None:
        """Register this lease with the server via codex/connection/open (5s timeout)."""
        if self.released:
            raise asyncio.CancelledError("MCP lease was already released")
        if self._opened_task is None:
            async def _open() -> None:
                await client.send_custom_request(
                    "codex/connection/open",
                    {"leaseId": self.lease_id},
                    timeout=LEASE_REQUEST_TIMEOUT,
                )
                self._opened_ok = True

            self._opened_task = asyncio.create_task(_open(), name=f"mcp-lease-open-{self.lease_id}")
        try:
            await asyncio.wait_for(asyncio.shield(self._opened_task), timeout=LEASE_REQUEST_TIMEOUT)
        except BaseException:
            self.entry.remove_from_pool()
            raise

    async def detach_joiner(self) -> None:
        """Detach a joiner that fell back to a private connection after sharing_declined."""
        if self.released:
            return
        self.released = True
        if self._owner_held:
            self._owner_held = False
            remaining = self.entry.release_owner()
            if remaining == 0 and not self.entry.private_owned_by_creator:
                self.entry.remove_from_pool()
                await self.entry.connection.aclose()

    async def release_private_creator(self) -> None:
        """Close a creator's privately retained physical connection after sharing_declined."""
        if self.released:
            return
        self.released = True
        await self.cancel_inflight_requests()
        if self._owner_held:
            self._owner_held = False
            self.entry.release_owner()
        self.entry.remove_from_pool()
        await self.entry.connection.aclose()

    async def release(self) -> None:
        """Release this thread's lease, sending codex/connection/release or shutting down last owner."""
        if self._release_task is None:
            self._release_task = asyncio.create_task(self._release_impl(), name=f"mcp-lease-release-{self.lease_id}")
        await asyncio.shield(self._release_task)

    async def _release_impl(self) -> None:
        if self.released:
            return
        self.released = True
        await self.cancel_inflight_requests()
        if not self._owner_held:
            return
        self._owner_held = False
        remaining_owners = self.entry.release_owner()
        client = self.entry.connection.client

        if remaining_owners > 0:
            # Other threads still own the shared stdio process: wait for any in-flight
            # open to finish ordering, then release ONLY this server-side lease.
            if self._opened_task is not None and not self._opened_task.done():
                with suppress(Exception):
                    await asyncio.wait_for(asyncio.shield(self._opened_task), timeout=LEASE_REQUEST_TIMEOUT)
            if (
                self.server_tracks_leases
                and self._opened_ok
                and client is not None
                and bool(getattr(client, "connected", False))
            ):
                try:
                    await asyncio.wait_for(
                        client.send_custom_request(
                            "codex/connection/release",
                            {"leaseId": self.lease_id},
                            timeout=LEASE_REQUEST_TIMEOUT,
                        ),
                        timeout=LEASE_REQUEST_TIMEOUT,
                    )
                except Exception:
                    self.entry.remove_from_pool()
                    logger.warning(
                        "Failed to release server-side MCP lease %s; evicted shared entry",
                        self.lease_id,
                        exc_info=True,
                    )
            return

        # Last owner: evict from shared pool and close the underlying physical process.
        self.entry.remove_from_pool()
        await self.entry.connection.aclose()


class _SharedMCPConnection(MCPConnection):
    """Per-thread connection facade backed by a process-wide SharedMCPConnectionPool entry."""

    def __init__(
        self,
        *,
        identity: Any,
        entry: _SharedPoolEntry,
        lease: MCPServerLease,
        fallback_capture: Callable[[], tuple[Callable[[MCPConnection], Awaitable[Any]], Callable[[Any], Awaitable[None]]]],
        catalog_cache: Any = None,
        catalog_identity: Any = None,
    ) -> None:
        async def _noop_factory(_conn: MCPConnection) -> Any:
            return None

        async def _noop_close(_client: Any) -> None:
            return None

        super().__init__(factory=_noop_factory, close=_noop_close, identity=identity)
        self.entry = entry
        self.lease = lease
        self._fallback_capture = fallback_capture
        self._private_fallback: MCPConnection | None = None
        self._private_owned = False
        if catalog_cache is not None:
            self.attach_catalog(catalog_cache, catalog_identity)
        self.entry.subscribers.add(self)

    @property
    def disconnected(self) -> bool:
        if self.closed or self.retired:
            return True
        if self._private_fallback is not None:
            return self._private_fallback.disconnected
        if self.task is not None and self.task.done():
            if self.startup_error is not None or self.task.cancelled():
                return True
            return self.entry.connection.disconnected
        return False

    def retire_from_shared_pool(self) -> None:
        self.entry.remove_from_pool()

    async def _initialize(self) -> MCPStartupResult:
        if self.lease.role == "creator":
            try:
                base_result = await self.entry.connection.ready()
            except BaseException:
                self.entry.sharing_declined.set()
                self.entry.remove_from_pool()
                raise
            raw_client = base_result.client
            negotiated_version = getattr(raw_client, "negotiated_protocol_version", None)
            startup_elicited = bool(getattr(raw_client, "startup_elicitation_occurred", False))
            if negotiated_version == CODEX_MCP_PROTOCOL_VERSION and not startup_elicited:
                self.entry.sharing_negotiated = True
                self.lease.server_tracks_leases = bool(getattr(raw_client, "supports_connection_lease", False))
                if self.lease.server_tracks_leases:
                    await self.lease.open_on_server(raw_client)
                proxy = _LeasedMCPClientProxy(raw_client, self.lease)
                self.client = proxy
                self.tool_catalog.client = proxy
                self.tool_catalog.initialize(base_result.tools, base_result.instructions)
                return self.current_result
            # Server declined sharing (legacy protocol or elicited during startup):
            # wake any waiting joiners so they spawn private connections while
            # creator keeps this physical connection privately.
            self.entry.private_owned_by_creator = True
            self.entry.sharing_declined.set()
            self.entry.remove_from_pool()
            self._private_owned = True
            self.client = raw_client
            self.tool_catalog.client = raw_client
            self.tool_catalog.initialize(base_result.tools, base_result.instructions)
            return self.current_result

        # Joiner path: race shared startup against sharing_declined.
        ready_task = asyncio.create_task(self.entry.connection.ready())
        declined_task = asyncio.create_task(self.entry.sharing_declined.wait())
        try:
            done, pending = await asyncio.wait(
                (ready_task, declined_task),
                return_when=asyncio.FIRST_COMPLETED,
            )
            for p in pending:
                p.cancel()
            await asyncio.gather(*pending, return_exceptions=True)

            can_share = False
            base_result: MCPStartupResult | None = None
            if ready_task in done and not ready_task.cancelled() and ready_task.exception() is None:
                base_result = ready_task.result()
                raw_client = base_result.client
                negotiated_version = getattr(raw_client, "negotiated_protocol_version", None)
                startup_elicited = bool(getattr(raw_client, "startup_elicitation_occurred", False))
                can_share = (
                    not self.entry.sharing_declined.is_set()
                    and negotiated_version == CODEX_MCP_PROTOCOL_VERSION
                    and not startup_elicited
                )
        finally:
            for t in (ready_task, declined_task):
                if not t.done():
                    t.cancel()
            await asyncio.gather(ready_task, declined_task, return_exceptions=True)

        if can_share and base_result is not None:
            raw_client = base_result.client
            self.entry.sharing_negotiated = True
            self.lease.server_tracks_leases = bool(getattr(raw_client, "supports_connection_lease", False))
            if self.lease.server_tracks_leases:
                await self.lease.open_on_server(raw_client)
            proxy = _LeasedMCPClientProxy(raw_client, self.lease)
            self.client = proxy
            self.tool_catalog.client = proxy
            # Each chat owns an independent catalog snapshot without mutating other chats.
            tools = await raw_client.list_tools(publish=False)
            self.tool_catalog.initialize(tools, raw_client.instructions)
            if self.catalog_cache is not None:
                ticket = self.catalog_cache.begin_fetch()
                self.catalog_cache.publish(ticket, self.current_result.tools, self.current_result.instructions)
            return self.current_result

        # Legacy or failed creator: detach from shared entry and spawn a private connection.
        self.entry.subscribers.discard(self)
        await self.lease.detach_joiner()
        factory, close = self._fallback_capture()
        private_conn = MCPConnection(factory=factory, close=close, identity=self.identity)
        if self.catalog_cache is not None:
            private_conn.attach_catalog(None, self.catalog_identity, context=self.catalog_cache)
        self._private_fallback = private_conn
        private_result = await private_conn.ready()
        self.client = private_result.client
        self.tool_catalog.client = private_result.client
        self.tool_catalog.initialize(private_result.tools, private_result.instructions)
        return self.current_result

    async def _close_client(self) -> None:
        if self._client_closed:
            return
        self._client_closed = True
        self.entry.subscribers.discard(self)
        if self._private_fallback is not None:
            await self._private_fallback.aclose()
            return
        if self._private_owned:
            await self.lease.release_private_creator()
            return
        await self.lease.release()


class SharedMCPConnectionPool:
    """Process-owned registry sharing MCP 2026-07-28 local stdio servers across threads."""

    def __init__(self) -> None:
        self._entries: dict[tuple[int, Any], _SharedPoolEntry] = {}
        self._lock = threading.RLock()

    def _remove_entry(self, entry: _SharedPoolEntry) -> None:
        with self._lock:
            if self._entries.get(entry.pool_key) is entry:
                self._entries.pop(entry.pool_key, None)

    def active_entries(self) -> int:
        with self._lock:
            return len(self._entries)

    def acquire_connection(
        self,
        *,
        share_key: Any,
        identity: Any,
        catalog_cache: Any,
        catalog_identity: Any,
        capture: Callable[[], tuple[Callable[[MCPConnection], Awaitable[Any]], Callable[[Any], Awaitable[None]]]],
    ) -> _SharedMCPConnection:
        try:
            loop_id = id(asyncio.get_running_loop())
        except RuntimeError:
            loop_id = 0
        pool_key = (loop_id, share_key)
        with self._lock:
            existing = self._entries.get(pool_key)
            if existing is not None and existing.try_add_owner():
                lease = MCPServerLease(entry=existing, role="joiner")
                return _SharedMCPConnection(
                    identity=identity,
                    entry=existing,
                    lease=lease,
                    fallback_capture=capture,
                    catalog_cache=catalog_cache,
                    catalog_identity=catalog_identity,
                )
            # Create a new shared entry; wire disconnect/tools_changed broadcasts to all leases.
            factory, close = capture()
            entry_holder: list[_SharedPoolEntry] = []

            class _BroadcastingMCPConnection(MCPConnection):
                async def notify_disconnect(self, server_name: str) -> None:
                    if entry_holder:
                        await entry_holder[0].broadcast_disconnect(server_name)

                async def notify_tools_changed(self, server_name: str) -> None:
                    if entry_holder:
                        await entry_holder[0].broadcast_tools_changed(server_name)

            shared_conn = _BroadcastingMCPConnection(factory=factory, close=close, identity=share_key)
            if catalog_cache is not None:
                shared_conn.attach_catalog(catalog_cache, catalog_identity)
            entry = _SharedPoolEntry(pool=self, pool_key=pool_key, connection=shared_conn)
            entry_holder.append(entry)
            self._entries[pool_key] = entry
            lease = MCPServerLease(entry=entry, role="creator")
            return _SharedMCPConnection(
                identity=identity,
                entry=entry,
                lease=lease,
                fallback_capture=capture,
                catalog_cache=catalog_cache,
                catalog_identity=catalog_identity,
            )


SHARED_MCP_CONNECTION_POOL = SharedMCPConnectionPool()


class MCPConnectionPool:
    """The thread owns producers; per-step MCP managers own borrowed views."""

    def __init__(self, *, shared_pool: SharedMCPConnectionPool | None = None) -> None:
        self.connections: dict[Any, MCPConnection] = {}
        self.active: dict[str, MCPConnection] = {}
        self.catalog_cache = TOOL_CATALOG_CACHE
        self.shared_pool: SharedMCPConnectionPool = (
            shared_pool if shared_pool is not None else SHARED_MCP_CONNECTION_POOL
        )
        self._retired: set[MCPConnection] = set()
        self._retirement_tasks: set[asyncio.Task] = set()
        self.closed = False

    def acquire(
        self,
        *,
        name: str,
        identity: Any,
        catalog_identity: Any,
        capture,
        on_disconnect,
        on_tools_changed,
        refresh_tool_list=False,
        refresh_timeout=30.0,
        share_key: Any = None,
    ) -> MCPConnectionView:
        if self.closed:
            raise RuntimeError("The receiving thread's MCP connection owner is closed")
        previous = self.active.get(name)
        connection = self.connections.get(identity)
        if connection is not None and connection.disconnected:
            self._retire(connection)
            connection = None
        if connection is None or connection.closed or connection.retired:
            if share_key is not None:
                connection = self.shared_pool.acquire_connection(
                    share_key=share_key,
                    identity=identity,
                    catalog_cache=self.catalog_cache,
                    catalog_identity=catalog_identity,
                    capture=capture,
                )
            else:
                factory, close = capture()
                connection = MCPConnection(factory=factory, close=close, identity=identity)
                connection.attach_catalog(self.catalog_cache, catalog_identity)
            self.connections[identity] = connection
        self.active[name] = connection
        view = connection.acquire(
            on_disconnect=on_disconnect,
            on_tools_changed=on_tools_changed,
            on_release=self._release,
            refresh_tool_list=refresh_tool_list,
            refresh_timeout=refresh_timeout,
        )
        if previous is not None and previous is not connection:
            self._retire(previous)
        return view

    def _retire(self, connection) -> None:
        connection.retired = True
        self._retired.add(connection)
        if self.connections.get(connection.identity) is connection:
            self.connections.pop(connection.identity)
        if not connection.views:
            task = asyncio.create_task(self._release(connection), name="mcp-connection-retire")
            self._retirement_tasks.add(task)
            task.add_done_callback(self._retirement_tasks.discard)
            task.add_done_callback(_consume_task_result)

    async def _release(self, connection) -> None:
        if connection.retired and not connection.views:
            await connection.aclose()
            self._retired.discard(connection)

    def catalog(self, identity: Any) -> MCPCachedCatalog | None:
        context = self.catalog_cache.context(identity)
        return context.get() if context is not None else None

    async def restart(self, name: str) -> bool:
        connection = self.active.get(name)
        if connection is None:
            return False
        if isinstance(connection, _SharedMCPConnection):
            connection.retire_from_shared_pool()
        client = connection.client
        if client is not None and callable(getattr(client, "close", None)):
            closed = await client.close()
            if not closed:
                self.active.pop(name, None)
                self._retire(connection)
                status = getattr(client, "cleanup_status", None) or {}
                reason = str(status.get("reason") or "cleanup_pending")
                raise RuntimeError(
                    f"MCP server '{name}' is still shutting down and cannot restart ({reason})"
                )
        self.active.pop(name, None)
        connection.retired = True
        if self.connections.get(connection.identity) is connection:
            self.connections.pop(connection.identity)
        self._retired.add(connection)
        await connection.aclose()
        if not connection.views:
            self._retired.discard(connection)
        return True

    async def reconnect(self, name: str, failed: MCPConnection) -> None:
        """All observers of one dead transport join one replacement generation."""
        if isinstance(failed, _SharedMCPConnection):
            failed.retire_from_shared_pool()
        if self.active.get(name) is failed:
            self.active.pop(name)
            self._retire(failed)
        await failed.aclose()

    def reconcile(self, names) -> None:
        retiring = [connection for name, connection in self.active.items() if name not in names]
        self.active = {name: connection for name, connection in self.active.items() if name in names}
        for connection in retiring:
            self._retire(connection)

    async def cancel_startup(self) -> None:
        connections = set(self.connections.values()) | self._retired
        await asyncio.gather(
            *(connection.cancel_startup() for connection in connections),
            return_exceptions=True,
        )

    async def aclose(self) -> None:
        self.closed = True
        connections = tuple(set(self.connections.values()) | self._retired)
        results = await asyncio.gather(*(connection.aclose() for connection in connections), return_exceptions=True)
        errors: list[BaseException] = []
        failed_connections: set[MCPConnection] = set()
        for connection, result in zip(connections, results):
            if isinstance(result, BaseException):
                errors.append(result)
                failed_connections.add(connection)
                self._retired.add(connection)
            else:
                self._retired.discard(connection)
        for key, connection in list(self.connections.items()):
            if connection not in failed_connections:
                self.connections.pop(key, None)
        for name, connection in list(self.active.items()):
            if connection not in failed_connections:
                self.active.pop(name, None)
        retirement_tasks = tuple(self._retirement_tasks)
        if retirement_tasks:
            retire_results = await asyncio.gather(*retirement_tasks, return_exceptions=True)
            for result in retire_results:
                if isinstance(result, BaseException):
                    errors.append(result)
        raise_collected_errors("Failed to close one or more MCP connections", errors)
