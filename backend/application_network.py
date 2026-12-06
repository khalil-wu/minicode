"""Managed application destinations and revocable HTTP/WebSocket operations.

This is independent of permissions.network and tool-process sandbox leases.
The configuration owner publishes policy; transports only acquire permits.
"""
from __future__ import annotations

import asyncio
from concurrent.futures import Future
from dataclasses import dataclass
from functools import lru_cache
import os
import ssl
import threading
from urllib.parse import urlsplit
from weakref import WeakSet

import httpx
import certifi

from backend.async_cleanup import to_thread_cancel_safe
from websockets.asyncio.client import connect as WebSocketConnect


def _destination_endpoint_key(destination: str | None) -> tuple[str, int | None] | None:
    if not destination or not isinstance(destination, str):
        return None
    url = urlsplit(destination.strip())
    host = (url.hostname or "").removesuffix(".").lower()
    if not host:
        return None
    scheme = url.scheme.lower()
    try:
        port = url.port
    except ValueError:
        return None
    if port is None:
        if scheme in {"https", "wss"}:
            port = 443
        elif scheme in {"http", "ws"}:
            port = 80
    return (host, port)


class ApplicationNetworkDenied(PermissionError):
    def __init__(self, reason: str):
        self.reason = reason
        messages = {
            "unavailable": "application network policy is unavailable",
            "destination": "destination denied by application network policy",
            "revoked": "application network permission was revoked",
            "unsupported_transport": "this SDK transport is disabled by application network restrictions",
        }
        super().__init__("provider_error_type=application_network: " + messages[reason])


@dataclass(frozen=True)
class DestinationPolicy:
    allowed_hosts: frozenset[str] | None = None

    def allows(self, destination: str | None) -> bool:
        if self.allowed_hosts is None:
            return True
        if destination is None:
            return False
        url = urlsplit(destination)
        return url.scheme in {"https", "wss"} and (url.hostname or "").removesuffix(".").lower() in self.allowed_hosts


class NetworkPermit:
    def __init__(self, destination: str | None):
        self.destination = destination
        self.revocation = Future()
        self.lock = threading.Lock()
        self.events = {}
        self.revocation.add_done_callback(self._notify)

    def _notify(self, _future):
        with self.lock:
            for loop, event in self.events.items():
                if not loop.is_closed():
                    loop.call_soon_threadsafe(event.set)

    def check(self):
        if self.revocation.done():
            raise ApplicationNetworkDenied("revoked")

    def _event(self):
        loop = asyncio.get_running_loop()
        with self.lock:
            if loop not in self.events:
                self.events[loop] = asyncio.Event()
            event = self.events[loop]
            if self.revocation.done():
                event.set()
        return event

    async def revoked(self):
        await self._event().wait()

    async def run(self, operation):
        self.check()
        event = self._event()
        task = asyncio.ensure_future(operation())
        revoked = asyncio.create_task(event.wait())
        try:
            await asyncio.wait((task, revoked), return_when=asyncio.FIRST_COMPLETED)
            self.check()
            return task.result()
        finally:
            if not task.done():
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)
            elif not task.cancelled():
                # Revocation can win after the operation has already failed.
                task.exception()
            revoked.cancel()
            await asyncio.gather(revoked, return_exceptions=True)


class ApplicationNetworkPolicy:
    def __init__(self, controller=None, generation=None):
        self.controller = controller
        self.generation = generation

    @property
    def managed(self):
        return self.controller is not None

    def for_current_generation(self):
        return ApplicationNetworkPolicy(self.controller, self.controller.revision if self.managed else None)

    def acquire(self, destination: str):
        return self._acquire(destination)

    def acquire_for_unsupported_sdk(self):
        return self._acquire(None)

    def _acquire(self, destination):
        permit = NetworkPermit(destination)
        if not self.managed:
            return permit
        with self.controller.lock:
            if self.generation is not None and self.generation != self.controller.revision:
                raise ApplicationNetworkDenied("revoked")
            policy = self.controller.destination_policy
            if policy is None:
                raise ApplicationNetworkDenied("unavailable")
            if not policy.allows(destination):
                raise ApplicationNetworkDenied("unsupported_transport" if destination is None else "destination")
            self.controller.permits.add(permit)
        return permit


class ApplicationNetworkController:
    def __init__(self):
        self.lock = threading.RLock()
        self.reload_lock = threading.Lock()
        self.revision = 0
        self.destination_policy = None
        self.permits = WeakSet()
        self.policy = ApplicationNetworkPolicy(self)

    def publish(self, generation: int, policy: DestinationPolicy):
        with self.lock:
            if generation != self.revision:
                return False
            self.destination_policy = policy
            for permit in self.permits:
                if not policy.allows(permit.destination) and not permit.revocation.done():
                    permit.revocation.set_result(None)
            return True

    def unavailable(self, generation: int):
        with self.lock:
            if generation == self.revision:
                self.destination_policy = None
                self._revoke()

    def invalidate(self):
        with self.lock:
            self.revision += 1
            self.destination_policy = None
            self._revoke()
            return self.revision

    def _revoke(self):
        for permit in self.permits:
            if not permit.revocation.done():
                permit.revocation.set_result(None)

    def revoke_destinations(self, destinations) -> int:
        targets = {
            key
            for destination in destinations
            if (key := _destination_endpoint_key(destination)) is not None
        }
        if not targets:
            return 0
        revoked = 0
        with self.lock:
            for permit in self.permits:
                if (
                    _destination_endpoint_key(permit.destination) in targets
                    and not permit.revocation.done()
                ):
                    permit.revocation.set_result(None)
                    revoked += 1
        return revoked

    def load_config(self, loader, *, invalidate=False, revoke_destinations=()):
        with self.reload_lock:
            generation = self.invalidate() if invalidate else self.revision
            try:
                config = loader()
                requirements = config.config_layer_stack.requirements if config.config_layer_stack is not None else None
                policy = requirements.application_network_policy if requirements is not None else DestinationPolicy()
                if not self.publish(generation, policy):
                    raise ApplicationNetworkDenied("revoked")
            except Exception:
                self.unavailable(generation)
                raise
            if revoke_destinations:
                self.revoke_destinations(revoke_destinations)
            config.application_network_policy = ApplicationNetworkPolicy(self, generation)
            return config


_owner: ApplicationNetworkController | None = None


def bind_application_network_owner(owner: ApplicationNetworkController | None):
    global _owner
    if _owner is not None and _owner is not owner:
        _owner.invalidate()
    _owner = owner


def release_application_network_owner(owner):
    global _owner
    if _owner is owner:
        _owner = None


def application_network_policy():
    return _owner.policy.for_current_generation() if _owner is not None else ApplicationNetworkPolicy()


def reload_application_config(loader, *, invalidate=False, revoke_destinations=()):
    try:
        from backend.llm.model_runtime_definitions import clear_api_key_cache

        clear_api_key_cache()
    except Exception:
        pass
    return _owner.load_config(loader, invalidate=invalidate, revoke_destinations=revoke_destinations) if _owner is not None else loader()


class _ResponseStream(httpx.AsyncByteStream):
    def __init__(self, response, permit):
        self.response, self.permit = response, permit

    async def __aiter__(self):
        chunks = self.response.aiter_raw().__aiter__()
        try:
            while True:
                try:
                    chunk = await self.permit.run(lambda: anext(chunks))
                except StopAsyncIteration:
                    return
                yield chunk
        finally:
            await self.response.aclose()

    async def aclose(self):
        await self.response.aclose()


class ApplicationResponse(httpx.Response):
    def __init__(self, response, permit):
        self.permit = permit
        super().__init__(response.status_code, headers=response.headers, request=response.request,
            stream=_ResponseStream(response, permit), extensions=response.extensions, history=response.history)
        self.next_request = response.next_request
        if response.is_stream_consumed:
            # Auth recovery and in-memory HTTP transports may already own the
            # decoded body. Preserve it; applying Content-Encoding twice is wrong.
            self._content = response.content
            self.is_stream_consumed = True
            self.is_closed = response.is_closed

    @property
    def content(self):
        self.permit.check()
        return super().content

    @property
    def text(self):
        self.permit.check()
        return super().text

    def json(self, **kwargs):
        self.permit.check()
        return super().json(**kwargs)

    def raise_for_status(self):
        self.permit.check()
        return super().raise_for_status()

    async def aread(self):
        self.permit.check()
        return await self.permit.run(super().aread)

    async def aiter_bytes(self, chunk_size=None):
        chunks = super().aiter_bytes(chunk_size).__aiter__()
        while True:
            try:
                yield await self.permit.run(lambda: anext(chunks))
            except StopAsyncIteration:
                return


class ApplicationHttpClient(httpx.AsyncClient):
    """Check each URL before lazily resolving its proxy/transport route."""
    def __init__(self, policy, factory, *, owns_clients=True, route_key_fn=None, **kwargs):
        # send() delegates to admitted route clients. A second TLS transport
        # here is unused and reloads the complete CA bundle on Windows.
        kwargs["transport"] = httpx.AsyncBaseTransport()
        super().__init__(trust_env=False, **kwargs)
        self.policy, self.factory = policy, factory
        self.owns_clients = owns_clients
        self._route_key_fn = route_key_fn
        self.routes = {}
        self._route_build_lock = asyncio.Lock()

    async def send(self, request, *, stream=False, auth=httpx.USE_CLIENT_DEFAULT, follow_redirects=httpx.USE_CLIENT_DEFAULT):
        if self.is_closed:
            raise RuntimeError("Cannot send a request, as the client has been closed.")
        follows = self.follow_redirects if follow_redirects is httpx.USE_CLIENT_DEFAULT else follow_redirects
        history = []
        while True:
            destination = str(request.url)
            permit = self.policy.acquire(destination)
            if self._route_key_fn is not None:
                route = await to_thread_cancel_safe(self._route_key_fn, destination)
            else:
                route = (request.url.scheme, request.url.netloc)
            # factory owns proxy resolution, so it must remain inside admission.
            if route not in self.routes:
                async with self._route_build_lock:
                    if self.is_closed:
                        raise RuntimeError("Cannot send a request, as the client has been closed.")
                    if route not in self.routes:
                        def build_route():
                            permit.check()
                            # The existing map owns the result even if cancellation
                            # arrives before the awaiting task resumes.
                            self.routes[route] = self.factory(destination)
                        await to_thread_cancel_safe(build_route)
            client = self.routes[route]
            raw = await permit.run(lambda: client.send(request, stream=True, auth=auth, follow_redirects=False))
            response = ApplicationResponse(raw, permit)
            response.history = list(history)
            if follows and response.next_request is not None:
                await response.aread()
                await response.aclose()
                history.append(response)
                if len(history) > self.max_redirects:
                    raise httpx.TooManyRedirects("Exceeded maximum allowed redirects", request=request)
                request = response.next_request
                continue
            if not stream:
                try:
                    await response.aread()
                except BaseException:
                    await response.aclose()
                    raise
            return response

    async def aclose(self):
        async with self._route_build_lock:
            if self.owns_clients:
                await asyncio.gather(*(client.aclose() for client in set(self.routes.values())))
            await super().aclose()

    async def __aexit__(self, exc_type=None, exc_value=None, traceback=None):
        # HTTPX's context exit closes only its own transport; admitted route
        # clients are owned here and must follow the same close boundary.
        await self.aclose()


_HTTP_SSL_CONTEXT_LOCK = threading.Lock()


@lru_cache(maxsize=1)
def _load_http_ssl_context(cafile: str, modified_ns: int, size: int) -> ssl.SSLContext:
    return ssl.create_default_context(cafile=cafile)


def application_http_ssl_context() -> ssl.SSLContext:
    """Reuse HTTPX's verified, environment-independent default CA bundle."""
    with _HTTP_SSL_CONTEXT_LOCK:
        cafile = certifi.where()
        stat = os.stat(cafile)
        return _load_http_ssl_context(cafile, stat.st_mtime_ns, stat.st_size)


def application_http_client(url, *, policy=None, proxy_mode="inherit", **kwargs):
    from backend.llm.proxy_policy import (
        has_active_pac_proxy,
        provider_httpx_proxy_kwargs,
        provider_proxy_url_for_base_url,
    )
    policy = policy if policy is not None else application_network_policy()
    has_custom_transport = kwargs.get("transport") is not None

    def create(destination):
        options = dict(kwargs)
        # Explicit TLS contexts/roots and client certificates keep their own
        # ownership. HTTPX may mutate a context when loading a client identity.
        if options.get("transport") is None and options.get("verify", True) is True and not options.get("cert"):
            options["verify"] = application_http_ssl_context()
        return httpx.AsyncClient(**options, **provider_httpx_proxy_kwargs(destination, proxy_mode=proxy_mode))

    def route_key(destination):
        parsed = urlsplit(destination)
        if not has_custom_transport and has_active_pac_proxy(proxy_mode=proxy_mode):
            resolved_proxy = provider_proxy_url_for_base_url(destination, proxy_mode=proxy_mode)
            return (parsed.scheme, parsed.netloc, resolved_proxy)
        return (parsed.scheme, parsed.netloc)

    if policy.managed:
        return ApplicationHttpClient(policy, create, route_key_fn=route_key, **kwargs)
    if not has_custom_transport and has_active_pac_proxy(proxy_mode=proxy_mode):
        return ApplicationHttpClient(policy, create, route_key_fn=route_key, **kwargs)
    return create(url)


class ApplicationWebSocket:
    def __init__(self, socket, permit):
        self.socket, self.permit = socket, permit
        # websockets owns an autonomous ping task even while a pooled socket is
        # idle. Revocation must close that original transport immediately.
        self.revocation_task = asyncio.create_task(self._close_when_revoked())

    async def _close_when_revoked(self):
        await self.permit.revoked()
        await self.socket.close()

    def __getattr__(self, name):
        return getattr(self.socket, name)

    async def _run(self, operation):
        try:
            return await self.permit.run(operation)
        except ApplicationNetworkDenied:
            await self.close()
            raise

    async def send(self, message, **kwargs):
        return await self._run(lambda: self.socket.send(message, **kwargs))

    async def recv(self, **kwargs):
        return await self._run(lambda: self.socket.recv(**kwargs))

    def __aiter__(self):
        return self

    async def __anext__(self):
        return await self._run(lambda: anext(self.socket.__aiter__()))

    async def close(self, **kwargs):
        self.revocation_task.cancel()
        try:
            await self.revocation_task
        except asyncio.CancelledError:
            pass
        await self.socket.close(**kwargs)


async def application_websocket_connect(url, connector, *, policy, proxy_resolver, **kwargs):
    permit = policy.acquire(url)
    if policy.managed and (not isinstance(connector, type) or not issubclass(connector, WebSocketConnect)):
        raise ApplicationNetworkDenied("unsupported_transport")
    final_permit = permit
    async def open_connection():
        opening = connector(url, proxy=proxy_resolver(url), **kwargs)
        if policy.managed:
            # Python's connector follows upgrade redirects itself. Admit each
            # actual URI before its proxy/DNS/TCP work and guard that handshake.
            create = opening.create_connection
            async def create_connection():
                nonlocal final_permit
                hop = policy.acquire(opening.uri)
                opening.proxy = proxy_resolver(opening.uri)
                connection = await hop.run(create)
                handshake = connection.handshake
                async def admitted_handshake(*args, **options):
                    return await hop.run(lambda: handshake(*args, **options))
                connection.handshake = admitted_handshake
                final_permit = hop
                return connection
            opening.create_connection = create_connection
        return await opening
    socket = await permit.run(open_connection)
    return ApplicationWebSocket(socket, final_permit) if policy.managed else socket
