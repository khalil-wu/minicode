"""MiniCode's product-facing MCP client.

The official ``mcp`` Python SDK owns MCP protocol framing. This module owns the
single MiniCode client lifecycle, transport selection, OAuth wiring, request
ownership and product projections.
"""

from __future__ import annotations

import asyncio
import copy
import inspect
import itertools
import json
import logging
import math
import os
import sys
import time
from collections.abc import AsyncGenerator, Mapping
from contextlib import ExitStack, asynccontextmanager, contextmanager, nullcontext, suppress
from contextvars import ContextVar
from dataclasses import dataclass, field, replace
from datetime import timedelta
from enum import Enum
from pathlib import Path
from typing import Any, Awaitable, Callable

import anyio
import httpx
from mcp import ClientSession, StdioServerParameters, types
from mcp.client.session import (
    SUPPORTED_PROTOCOL_VERSIONS as _SDK_SUPPORTED_PROTOCOL_VERSIONS,
    _default_elicitation_callback,
    _default_list_roots_callback,
    _default_sampling_callback,
)
from mcp.client.sse import sse_client
from mcp.client.stdio import stdio_client
from mcp.client.streamable_http import streamablehttp_client
from mcp.shared._httpx_utils import create_mcp_http_client
from mcp.shared.message import ServerMessageMetadata, SessionMessage
from mcp.shared.exceptions import McpError
from anyio.streams.memory import MemoryObjectReceiveStream, MemoryObjectSendStream
from pydantic import AnyUrl, RootModel
from pydantic import ValidationError
from websockets.asyncio.client import connect as ws_connect
from websockets.typing import Subprotocol

from backend.agent.elicitation import ElicitationService
from backend.feature_flags import feature_enabled
from backend.async_cleanup import (
    CANCELLATION_DRAIN_TIMEOUT_SECONDS,
    cancel_and_drain,
    cancel_and_drain_receipt,
)
from backend.mcp.oauth import MCPAuthenticationRequired, MCPOAuthLoginFlow
from backend.runtime_env import mcp_subprocess_env, sanitized_subprocess_env, vault_subprocess_env
from backend.security.unicode_sanitizer import (
    UnsafeUnicodeMetadataKey,
    sanitize_untrusted_metadata,
    sanitize_untrusted_unicode,
    unicode_identifier_is_safe,
)
from backend.subprocesses import communicate_bounded, spawn_shell

logger = logging.getLogger(__name__)

_MAX_PAGES = 100
_MAX_CATALOG_ITEMS = 2_048
_MAX_PAGINATION_CURSOR_BYTES = 64 * 1024
_MAX_MCP_RESPONSE_BYTES = 8 * 1024 * 1024

# MiniCode's own contract with a user-configured `headers_helper`: the helper is
# told which server it is being asked to authenticate.
_HEADERS_HELPER_ENV = ("MINICODE_MCP_SERVER_NAME", "MINICODE_MCP_SERVER_URL")

_request_owner: ContextVar[dict[str, Any] | None] = ContextVar("mcp_request_owner", default=None)
sample_interaction_handler: ContextVar[Any] = ContextVar("mcp_sample_interaction_handler", default=None)
_NativeCallToolResult = RootModel[dict[str, Any]]
_CustomClientRequest = RootModel[dict[str, Any]]
_CustomClientResult = RootModel[Any]
_callback_owner: ContextVar[tuple[bool, dict[str, Any] | None] | None] = ContextVar("mcp_callback_owner", default=None)
_active_server_request: ContextVar["_ConcurrentServerRequest | None"] = ContextVar("mcp_active_server_request", default=None)
_current_request_id_sink: ContextVar[list[Any] | None] = ContextVar("mcp_current_request_id_sink", default=None)

CODEX_MCP_PROTOCOL_VERSION = "2026-07-28"
LEGACY_MCP_PROTOCOL_VERSION = "2025-06-18"
LEASE_CAPABILITY = "codex/connection-lease"
LEASE_META_KEY = "codex/connectionLease"
STREAMABLE_HTTP_RETRY_DELAYS: tuple[float, ...] = (0.25, 1.0)
JSON_RPC_INTERNAL_ERROR_CODE = -32603
_RETRYABLE_HTTP_STATUS_CODES = frozenset({408, 429, 500, 502, 503, 504})
_NON_RETRYABLE_HTTP_STATUS_CODES = frozenset({400, 401, 403, 404, 405, 422})
_SUPPORTED_INITIALIZE_PROTOCOL_VERSIONS = frozenset(
    (*_SDK_SUPPORTED_PROTOCOL_VERSIONS, CODEX_MCP_PROTOCOL_VERSION)
)


class MCPProtocolMode(str, Enum):
    """MCP protocol compatibility policy (1:1 with codex-rs/rmcp-client/src/protocol_mode.rs)."""

    LEGACY = "legacy"
    V20260728 = "2026-07-28"
    DISCOVER_LOCAL_STDIO = "discover_local_stdio"

    def preferred_protocol_version(self) -> str:
        if self is MCPProtocolMode.LEGACY:
            return LEGACY_MCP_PROTOCOL_VERSION
        return CODEX_MCP_PROTOCOL_VERSION

    def stdio_mode(self, requested_version: str | None) -> "MCPProtocolMode":
        """Select the stdio handshake mode from client policy and server opt-in marker."""
        if self is MCPProtocolMode.LEGACY:
            return MCPProtocolMode.LEGACY
        if requested_version is None or requested_version == "":
            if self is MCPProtocolMode.DISCOVER_LOCAL_STDIO:
                return MCPProtocolMode.DISCOVER_LOCAL_STDIO
            return MCPProtocolMode.LEGACY
        if requested_version == CODEX_MCP_PROTOCOL_VERSION:
            return MCPProtocolMode.V20260728
        raise ValueError(
            f"unsupported CODEX_MCP_PROTOCOL_VERSION `{requested_version}` for stdio MCP server; "
            f"expected `{CODEX_MCP_PROTOCOL_VERSION}`"
        )


class _ServerRequestCancelled(BaseException):
    """Signal that an active server-initiated request (e.g. elicitation) was cancelled."""

    def __init__(self, reason: str = "mcp_elicitation_cancelled") -> None:
        super().__init__(reason)
        self.reason = reason


@dataclass(eq=False)
class _ConcurrentServerRequest:
    """In-flight server request tracked independently of the SDK receive loop."""

    request_id: Any
    normalized_id: Any
    responder: Any
    owner_request_id: Any | None = None
    task: asyncio.Task[Any] | None = None
    cancelled: bool = False
    cancel_reason: str = ""
    cancel_event: asyncio.Event = field(default_factory=asyncio.Event)

    async def cancel(
        self,
        reason: str = "mcp_elicitation_server_cancelled",
        *,
        force_task_cancel: bool = False,
    ) -> None:
        if not self.cancelled:
            self.cancelled = True
            self.cancel_reason = reason
            self.cancel_event.set()
            if not getattr(self.responder, "_entered", False):
                self.responder._completed = True
        if force_task_cancel and self.task is not None and not self.task.done():
            self.task.cancel()


@contextmanager
def mcp_request_owner(owner: dict[str, Any]):
    token = _request_owner.set(owner)
    try:
        yield
    finally:
        _request_owner.reset(token)


def build_mcp_request_owner(
    context: Any | None,
    *,
    manager: Any | None = None,
    approval_config: Any | None = None,
    permission_scope: Any | None = None,
    environment_id: str = "local",
) -> dict[str, Any] | None:
    """Capture turn, session, cancellation, and permission ownership for one MCP call."""
    request_owner: dict[str, Any] | None = None
    if context is not None:
        metadata = getattr(context, "metadata", {}) or {}
        run_context = getattr(context, "run_context", None)
        resolved_manager = manager if manager is not None else getattr(run_context, "mcp_manager", None)
        sandbox_policy = getattr(context, "sandbox_policy", None)
        permission_provider = (
            run_context.permission_context_provider
            if run_context is not None and getattr(run_context, "permission_context_provider", None) is not None
            else lambda: getattr(context, "permission", None)
        )
        request_owner = {
            "session_id": str(
                getattr(run_context, "mcp_owner_session_id", "")
                or getattr(context, "session_id", "")
                or ""
            ),
            "conversation_id": str(getattr(context, "conversation_id", "") or ""),
            "tool_call_id": str(getattr(context, "tool_call_id", "") or ""),
            "turn_id": str(getattr(context, "turn_id", "") or metadata.get("turn_id") or ""),
            "task_id": str(getattr(context, "task_id", "") or ""),
            "run_id": str(metadata.get("run_id") or ""),
            "conversation_run_generation": metadata.get("conversation_run_generation"),
            "mcp_manager": resolved_manager,
            "hook_manager": run_context.hook_manager if run_context is not None else None,
            "rollout_budget": metadata.get("_rollout_budget"),
            "deadline_monotonic": getattr(context, "deadline_monotonic", None),
            # Server-initiated MCP requests inherit the exact invoking request owner.
            "cancel_event": getattr(context, "cancel_event", None),
            "elicitation_service": run_context.elicitations if run_context is not None else None,
            "permission_context_provider": permission_provider,
            # Publish actual sandbox authority without preapproving interactive prompts on Never alone.
            "mcp_permission_profile": (
                sandbox_policy.resolve(cwd=getattr(context, "workspace_root", None))
                if environment_id == "local" and permission_scope is None and sandbox_policy is not None
                else None
            ),
            "mcp_permission_scope": permission_scope,
        }
        request_owner.update({key: metadata[key] for key in ("message_id",) if key in metadata})
        window_id = metadata.get("window_id") or metadata.get("window_instance_id")
        if window_id:
            request_owner["window_id"] = str(window_id)
    if approval_config is not None:
        from backend.mcp.manager import _mcp_tool_timeout_seconds

        request_owner = {
            **(request_owner or {}),
            "mcp_tool_timeout_sec": _mcp_tool_timeout_seconds(approval_config),
        }
    return request_owner


def _compact_tool_input_schema(schema: dict[str, Any], max_bytes: int) -> dict[str, Any]:
    """Compact oversized MCP tool input schemas by stripping verbose metadata while keeping wire structure."""
    try:
        if len(json.dumps(schema, ensure_ascii=False, separators=(",", ":")).encode("utf-8")) <= max_bytes:
            return schema
    except (TypeError, ValueError):
        return schema

    def _strip_verbose(node: Any, *, drop_descriptions: bool) -> Any:
        if isinstance(node, list):
            return [_strip_verbose(item, drop_descriptions=drop_descriptions) for item in node]
        if not isinstance(node, dict):
            return node
        out: dict[str, Any] = {}
        for k, v in node.items():
            if k in {"$comment", "examples", "example"}:
                continue
            if drop_descriptions and k in {"description", "title"}:
                continue
            out[k] = _strip_verbose(v, drop_descriptions=drop_descriptions)
        return out

    pass1 = _strip_verbose(schema, drop_descriptions=False)
    try:
        if len(json.dumps(pass1, ensure_ascii=False, separators=(",", ":")).encode("utf-8")) <= max_bytes:
            return pass1
    except (TypeError, ValueError):
        return pass1
    return _strip_verbose(pass1, drop_descriptions=True)


def _sanitize_tool_schema_descriptions(schema: Any) -> None:
    """Project prose only; schema constraints and data literals are wire values."""
    if isinstance(schema, list):
        for child in schema:
            _sanitize_tool_schema_descriptions(child)
        return
    if not isinstance(schema, dict):
        return
    for key, value in schema.items():
        if sanitize_untrusted_unicode(key) != key:
            raise UnsafeUnicodeMetadataKey("schema key contains unsafe Unicode")
        if key in {"title", "description", "$comment"} and isinstance(value, str):
            schema[key] = sanitize_untrusted_unicode(value)
        elif key in {
            "properties", "patternProperties", "$defs", "definitions",
            "dependentSchemas", "dependencies",
        } and isinstance(value, dict):
            for name, child in value.items():
                if sanitize_untrusted_unicode(name) != name:
                    raise UnsafeUnicodeMetadataKey("schema identifier contains unsafe Unicode")
                _sanitize_tool_schema_descriptions(child)
        elif key in {
            "items", "prefixItems", "additionalItems", "additionalProperties",
            "unevaluatedItems", "unevaluatedProperties", "contains", "propertyNames",
            "allOf", "anyOf", "oneOf", "not", "if", "then", "else", "contentSchema",
        }:
            _sanitize_tool_schema_descriptions(value)


class _LifecycleClientSession(ClientSession):
    """Expose the SDK receive-loop close as a transport lifecycle event."""

    def __init__(
        self,
        *args: Any,
        transport_closed: asyncio.Event,
        cancellation_tasks: set[asyncio.Task[Any]],
        initialization_timeout: timedelta | None = None,
        default_read_timeout_seconds: float | None = None,
        protocol_mode: MCPProtocolMode = MCPProtocolMode.LEGACY,
        advertise_connection_lease: bool = False,
        on_startup_elicitation: Callable[[], None] | None = None,
        **kwargs: Any,
    ) -> None:
        kwargs["read_timeout_seconds"] = None
        super().__init__(*args, **kwargs)
        self._transport_closed = transport_closed
        self._cancellation_tasks = cancellation_tasks
        self._initialization_timeout = initialization_timeout
        self._default_read_timeout_seconds = default_read_timeout_seconds
        self._protocol_mode = protocol_mode
        self._advertise_connection_lease = advertise_connection_lease
        self._on_startup_elicitation = on_startup_elicitation
        self._initialized_complete = False
        self._request_owners: dict[Any, dict[str, Any]] = {}
        self._inflight_request_tasks: dict[Any, asyncio.Task[Any]] = {}
        self._retired_request_ids: dict[Any, float] = {}
        self._cancelled_tool_request_ids = self._retired_request_ids
        self._concurrent_server_requests: dict[Any, _ConcurrentServerRequest] = {}
        self._server_request_tasks: set[asyncio.Task[Any]] = set()
        self._spawned_responder_ids: set[int] = set()
        self._request_elicitation_clocks: dict[Any, ElicitationService] = {}
        self._owner_server_requests: dict[Any, set[_ConcurrentServerRequest]] = {}
        self._shield_response_drain = False

    def _build_initialize_capabilities(self, *, advertise_lease: bool) -> types.ClientCapabilities:
        from backend.mcp.app_ui import MCP_APP_EXTENSION, MCP_APP_MIME_TYPES

        sampling = (
            (self._sampling_capabilities or types.SamplingCapability())
            if self._sampling_callback is not _default_sampling_callback
            else None
        )
        elicitation = (
            types.ElicitationCapability(
                form=types.FormElicitationCapability(),
                url=types.UrlElicitationCapability(),
            )
            if self._elicitation_callback is not _default_elicitation_callback
            else None
        )
        roots = (
            types.RootsCapability(listChanged=True)
            if self._list_roots_callback is not _default_list_roots_callback
            else None
        )
        extensions: dict[str, Any] = {
            MCP_APP_EXTENSION: {"mimeTypes": list(MCP_APP_MIME_TYPES)},
        }
        if advertise_lease:
            extensions[LEASE_CAPABILITY] = {}
        return types.ClientCapabilities(
            sampling=sampling,
            elicitation=elicitation,
            experimental=None,
            roots=roots,
            tasks=self._task_handlers.build_capability(),
        ).model_copy(update={"extensions": extensions})

    async def initialize(self) -> types.InitializeResult:
        """Negotiate MCP 2026-07-28 with automatic fallback to 2025-06-18 when configured."""
        auto_negotiate = self._protocol_mode in (
            MCPProtocolMode.V20260728,
            MCPProtocolMode.DISCOVER_LOCAL_STDIO,
        )
        versions_to_try: tuple[tuple[str, bool], ...] = (
            (
                (CODEX_MCP_PROTOCOL_VERSION, self._advertise_connection_lease),
                (LEGACY_MCP_PROTOCOL_VERSION, False),
            )
            if auto_negotiate
            else ((LEGACY_MCP_PROTOCOL_VERSION, False),)
        )

        last_error: BaseException | None = None
        result: types.InitializeResult | None = None
        for idx, (requested_version, advertise_lease) in enumerate(versions_to_try):
            capabilities = self._build_initialize_capabilities(advertise_lease=advertise_lease)
            try:
                candidate = await self.send_request(
                    types.ClientRequest(
                        types.InitializeRequest(
                            params=types.InitializeRequestParams(
                                protocolVersion=requested_version,
                                capabilities=capabilities,
                                clientInfo=self._client_info,
                            ),
                        )
                    ),
                    types.InitializeResult,
                )
            except McpError as exc:
                # Only fall back from 2026-07-28 to 2025-06-18 on protocol/param rejection
                # (never swallow auth, HTTP 404 Session terminated, or internal server errors).
                has_fallback = idx + 1 < len(versions_to_try)
                is_http_404_terminated = (
                    exc.error.code == 32600
                    or exc.error.message == "Session terminated"
                )
                if (
                    has_fallback
                    and not _is_authentication_error(exc)
                    and not is_http_404_terminated
                    and exc.error.code not in {JSON_RPC_INTERNAL_ERROR_CODE, types.CONNECTION_CLOSED, 408}
                ):
                    last_error = exc
                    continue
                raise

            if candidate.protocolVersion not in _SUPPORTED_INITIALIZE_PROTOCOL_VERSIONS:
                has_fallback = idx + 1 < len(versions_to_try)
                if has_fallback:
                    last_error = RuntimeError(
                        f"Unsupported protocol version from the server: {candidate.protocolVersion}"
                    )
                    continue
                raise RuntimeError(
                    f"Unsupported protocol version from the server: {candidate.protocolVersion}"
                )
            result = candidate
            break

        if result is None:
            if last_error is not None:
                raise last_error
            raise RuntimeError("MCP initialize did not produce a result")

        self._server_capabilities = result.capabilities
        self._initialized_complete = True
        await self.send_notification(types.ClientNotification(types.InitializedNotification()))
        return result

    async def send_custom_request(
        self,
        method: str,
        params: dict[str, Any] | None = None,
        *,
        active_timeout_seconds: float | None = None,
    ) -> Any:
        payload: dict[str, Any] = {"method": method}
        if params is not None:
            payload["params"] = params
        result = await self.send_request(
            _CustomClientRequest(payload),
            _CustomClientResult,
            active_timeout_seconds=active_timeout_seconds,
        )
        return result.root if isinstance(result, RootModel) else result

    def _in_flight_keys(self, request_id: Any) -> tuple[Any, ...]:
        normalized = self._normalize_request_id(request_id)
        keys: list[Any] = [request_id]
        if normalized not in keys:
            keys.append(normalized)
        if isinstance(normalized, int) and str(normalized) not in keys:
            keys.append(str(normalized))
        return tuple(keys)

    def _signal_cancel_server_requests(
        self,
        handles: list[_ConcurrentServerRequest],
        *,
        reason: str,
        force_task_cancel: bool = False,
    ) -> list[asyncio.Task[Any]]:
        tasks: list[asyncio.Task[Any]] = []
        for handle in handles:
            if not handle.cancelled:
                handle.cancelled = True
                handle.cancel_reason = reason
                handle.cancel_event.set()
                if not getattr(handle.responder, "_entered", False):
                    handle.responder._completed = True
            if force_task_cancel and handle.task is not None and not handle.task.done():
                handle.task.cancel()
            if handle.task is not None and not handle.task.done():
                tasks.append(handle.task)
        return tasks

    async def _await_server_request_cleanup(
        self,
        tasks: list[asyncio.Task[Any]],
        *,
        force_after_grace: bool = False,
    ) -> None:
        if not tasks:
            return
        pending = {t for t in tasks if t is not asyncio.current_task() and not t.done()}
        if not pending:
            return

        async def drain() -> None:
            _done, still_pending = await asyncio.wait(pending, timeout=0.5)
            if still_pending and force_after_grace:
                await cancel_and_drain(
                    still_pending,
                    timeout=CANCELLATION_DRAIN_TIMEOUT_SECONDS,
                    label="MCP server interaction tasks",
                )

        waiter = asyncio.create_task(drain(), name="mcp-server-request-drain")
        while not waiter.done():
            try:
                await asyncio.shield(waiter)
            except asyncio.CancelledError:
                continue
        waiter.result()

    async def _cancel_server_requests_for_owner(
        self,
        owner_request_id: Any,
        *,
        reason: str,
    ) -> None:
        handles = list(self._owner_server_requests.get(owner_request_id, ()))
        if not handles:
            return
        tasks = self._signal_cancel_server_requests(handles, reason=reason, force_task_cancel=False)
        await self._await_server_request_cleanup(tasks, force_after_grace=True)

    async def cancel_all_server_requests(
        self,
        *,
        reason: str = "mcp_elicitation_connection_closed",
    ) -> None:
        handles = list(self._concurrent_server_requests.values())
        self._signal_cancel_server_requests(handles, reason=reason, force_task_cancel=True)
        tasks = [t for t in tuple(self._server_request_tasks) if not t.done()]
        if tasks:
            receipt = await cancel_and_drain_receipt(
                tasks,
                timeout=CANCELLATION_DRAIN_TIMEOUT_SECONDS,
                label="MCP concurrent elicitation tasks",
            )
            if receipt.pending:
                logger.warning("Timed out draining %d concurrent MCP elicitation task(s)", receipt.pending)

    def _retire_request_id(self, request_id: Any) -> None:
        normalized = self._normalize_request_id(request_id)
        now = time.monotonic()
        self._retired_request_ids.pop(normalized, None)
        self._retired_request_ids[normalized] = now
        if len(self._retired_request_ids) > 256:
            expired = [
                rid for rid, retired_at in self._retired_request_ids.items()
                if now - retired_at > 300.0
            ]
            for rid in expired:
                self._retired_request_ids.pop(rid, None)
            while len(self._retired_request_ids) > 2048:
                oldest = next(iter(self._retired_request_ids))
                self._retired_request_ids.pop(oldest, None)

    async def send_request(
        self,
        request: Any,
        result_type: Any,
        *args: Any,
        active_timeout_seconds: float | None = None,
        **kwargs: Any,
    ) -> Any:
        if isinstance(request.root, types.InitializeRequest):
            from backend.mcp.app_ui import MCP_APP_EXTENSION, MCP_APP_MIME_TYPES

            existing_extensions = getattr(request.root.params.capabilities, "extensions", None)
            merged_extensions: dict[str, Any] = (
                dict(existing_extensions) if isinstance(existing_extensions, dict) else {}
            )
            merged_extensions.setdefault(MCP_APP_EXTENSION, {"mimeTypes": list(MCP_APP_MIME_TYPES)})
            request.root.params.capabilities = request.root.params.capabilities.model_copy(
                update={"extensions": merged_extensions}
            )
            if self._initialization_timeout is not None:
                kwargs["request_read_timeout_seconds"] = self._initialization_timeout
        elif active_timeout_seconds is not None:
            kwargs.pop("request_read_timeout_seconds", None)
        elif kwargs.get("request_read_timeout_seconds") is None and self._default_read_timeout_seconds is not None:
            kwargs["request_read_timeout_seconds"] = timedelta(seconds=self._default_read_timeout_seconds)

        request_id = self._request_id
        normalized_id = self._normalize_request_id(request_id)
        id_sink = _current_request_id_sink.get()
        if id_sink is not None:
            id_sink.append(normalized_id)
        cancellable_request = not isinstance(request.root, types.InitializeRequest)
        current_task = asyncio.current_task()
        if cancellable_request and current_task is not None:
            self._inflight_request_tasks[normalized_id] = current_task
        owner = _request_owner.get()
        if owner is not None:
            self._request_owners[normalized_id] = owner

        request_clock = ElicitationService() if active_timeout_seconds is not None else None
        if request_clock is not None:
            self._request_elicitation_clocks[normalized_id] = request_clock

        watchdog_done: asyncio.Event | None = None
        watchdog_task: asyncio.Task[None] | None = None
        timed_out_by_watchdog = False
        watchdog_cancelled = False
        watchdog_uncancelled = False
        cancel_reason = ""
        try:
            try:
                if request_clock is not None and current_task is not None:
                    watchdog_done = asyncio.Event()

                    async def _watchdog() -> None:
                        nonlocal timed_out_by_watchdog, watchdog_cancelled
                        waiter = asyncio.create_task(watchdog_done.wait())
                        try:
                            completed, _pending = await request_clock.wait_any({waiter}, active_timeout_seconds)
                        finally:
                            if not waiter.done():
                                waiter.cancel()
                                await asyncio.gather(waiter, return_exceptions=True)
                        if not watchdog_done.is_set() and not completed and not current_task.done():
                            timed_out_by_watchdog = True
                            watchdog_cancelled = True
                            current_task.cancel()

                    watchdog_task = asyncio.create_task(_watchdog(), name=f"mcp-timeout-{normalized_id}")
                    try:
                        return await super().send_request(request, result_type, *args, **kwargs)
                    except asyncio.CancelledError as exc:
                        if timed_out_by_watchdog:
                            remaining_cancels = current_task.uncancel()
                            watchdog_uncancelled = True
                            if remaining_cancels == 0:
                                req_name = type(request.root).__name__
                                raise TimeoutError(
                                    f"Timed out while waiting for response to {req_name} after {active_timeout_seconds} seconds."
                                ) from exc
                        raise
                return await super().send_request(request, result_type, *args, **kwargs)
            except BaseException as exc:
                timed_out = _is_timeout_error(exc)
                if isinstance(exc, asyncio.CancelledError):
                    cancel_reason = "mcp_elicitation_owner_cancelled"
                elif timed_out:
                    cancel_reason = "mcp_elicitation_tool_timeout"
                else:
                    cancel_reason = "mcp_elicitation_owner_failed"
                if cancellable_request and (isinstance(exc, asyncio.CancelledError) or timed_out):
                    if normalized_id in self._inflight_request_tasks:
                        self._retire_request_id(normalized_id)
                    if timed_out:
                        reason = "The MCP request timed out"
                    elif isinstance(request.root, types.CallToolRequest):
                        reason = "The owning MCP tool invocation was cancelled"
                    else:
                        reason = "The MCP request was cancelled"
                    notification = asyncio.create_task(self.send_notification(types.ClientNotification(types.CancelledNotification(
                        params=types.CancelledNotificationParams(requestId=request_id, reason=reason)))))
                    self._cancellation_tasks.add(notification)

                    def settled(completed: asyncio.Task[Any]) -> None:
                        self._cancellation_tasks.discard(completed)
                        try:
                            completed.result()
                        except asyncio.CancelledError:
                            pass
                        except Exception:
                            logger.warning("MCP cancellation notification failed for request %s", request_id, exc_info=True)

                    notification.add_done_callback(settled)
                raise
        finally:
            try:
                if watchdog_done is not None:
                    watchdog_done.set()
                if watchdog_task is not None:
                    if not watchdog_task.done():
                        watchdog_task.cancel()
                    while not watchdog_task.done():
                        try:
                            await asyncio.shield(watchdog_task)
                        except asyncio.CancelledError:
                            if watchdog_task.cancelled():
                                break
                            continue
                        except Exception:
                            break
                if watchdog_cancelled and not watchdog_uncancelled and current_task is not None and current_task.cancelling() > 0:
                    current_task.uncancel()
                if not cancel_reason:
                    cancel_reason = "mcp_elicitation_owner_completed"
                await self._cancel_server_requests_for_owner(normalized_id, reason=cancel_reason)
            finally:
                self._request_elicitation_clocks.pop(normalized_id, None)
                self._owner_server_requests.pop(normalized_id, None)
                self._request_owners.pop(normalized_id, None)
                self._inflight_request_tasks.pop(normalized_id, None)

    async def _handle_response(self, message: SessionMessage) -> None:
        request_id = self._normalize_request_id(message.message.root.id)
        owner = self._inflight_request_tasks.get(request_id)
        if request_id in self._retired_request_ids or (owner is not None and owner.cancelling()):
            # A server may acknowledge cancellation or finish the original
            # request after its local SDK response stream has been retired.
            self._retired_request_ids.pop(request_id, None)
            self._inflight_request_tasks.pop(request_id, None)
            return
        await super()._handle_response(message)

    async def _run_concurrent_elicitation(
        self,
        responder: Any,
        handle: _ConcurrentServerRequest,
        correlated: tuple[bool, dict[str, Any] | None] | None,
    ) -> None:
        callback_token = _callback_owner.set(correlated)
        handle_token = _active_server_request.set(handle)
        try:
            if handle.cancelled:
                responder._completed = True
                return
            await super()._received_request(responder)
        except (_ServerRequestCancelled, asyncio.CancelledError):
            responder._completed = True
        except Exception:
            responder._completed = True
            logger.warning("Concurrent MCP elicitation handler failed for request %s", handle.request_id, exc_info=True)
        finally:
            _active_server_request.reset(handle_token)
            _callback_owner.reset(callback_token)
            for key in self._in_flight_keys(handle.request_id):
                if self._in_flight.get(key) is handle:
                    self._in_flight.pop(key, None)
            if self._concurrent_server_requests.get(handle.normalized_id) is handle:
                self._concurrent_server_requests.pop(handle.normalized_id, None)
            if handle.owner_request_id is not None:
                owned = self._owner_server_requests.get(handle.owner_request_id)
                if owned is not None:
                    owned.discard(handle)
                    if not owned:
                        self._owner_server_requests.pop(handle.owner_request_id, None)
            self._spawned_responder_ids.discard(id(responder))

    async def _handle_incoming(self, req: Any) -> None:
        if id(req) in self._spawned_responder_ids:
            return
        await super()._handle_incoming(req)

    async def _received_request(self, responder: Any) -> None:
        metadata = responder.message_metadata
        related_raw = (
            metadata.related_request_id
            if isinstance(metadata, ServerMessageMetadata) and metadata.related_request_id is not None
            else None
        )
        related_norm = self._normalize_request_id(related_raw) if related_raw is not None else None
        correlated = (
            (True, self._request_owners.get(related_norm))
            if related_norm is not None
            else None
        )
        if isinstance(responder.request.root, types.ElicitRequest):
            if not self._initialized_complete and self._on_startup_elicitation is not None:
                with suppress(Exception):
                    self._on_startup_elicitation()
            owner_request_id = (
                related_norm
                if related_norm is not None
                else (
                    next(iter(self._inflight_request_tasks))
                    if len(self._inflight_request_tasks) == 1
                    else None
                )
            )
            normalized_id = self._normalize_request_id(responder.request_id)
            handle = _ConcurrentServerRequest(
                request_id=responder.request_id,
                normalized_id=normalized_id,
                responder=responder,
                owner_request_id=owner_request_id,
            )
            for key in self._in_flight_keys(responder.request_id):
                self._in_flight[key] = handle
            self._concurrent_server_requests[normalized_id] = handle
            if owner_request_id is not None:
                self._owner_server_requests.setdefault(owner_request_id, set()).add(handle)
            self._spawned_responder_ids.add(id(responder))
            task = asyncio.create_task(
                self._run_concurrent_elicitation(responder, handle, correlated),
                name=f"mcp-elicitation-{responder.request_id}",
            )
            handle.task = task
            self._server_request_tasks.add(task)
            task.add_done_callback(self._server_request_tasks.discard)
            return

        token = _callback_owner.set(correlated)
        try:
            await super()._received_request(responder)
        finally:
            _callback_owner.reset(token)

    async def _receive_loop(self) -> None:
        try:
            await super()._receive_loop()
        finally:
            if self._shield_response_drain and self._response_streams:
                with anyio.CancelScope(shield=True):
                    for rid, stream in list(self._response_streams.items()):
                        error = types.ErrorData(code=types.CONNECTION_CLOSED, message="Connection closed")
                        try:
                            await stream.send(types.JSONRPCError(jsonrpc="2.0", id=rid, error=error))
                            await stream.aclose()
                        except Exception:
                            pass
                    self._response_streams.clear()
            await self.cancel_all_server_requests(reason="mcp_elicitation_connection_closed")
            self._transport_closed.set()


@asynccontextmanager
async def _websocket_client_with_headers(
    url: str,
    headers: dict[str, str],
) -> AsyncGenerator[
    tuple[
        MemoryObjectReceiveStream[SessionMessage | Exception],
        MemoryObjectSendStream[SessionMessage],
    ],
    None,
]:
    """Open one MiniCode-owned MCP WebSocket transport."""

    read_stream_writer, read_stream = anyio.create_memory_object_stream[SessionMessage | Exception](0)
    write_stream, write_stream_reader = anyio.create_memory_object_stream[SessionMessage](0)
    async with ws_connect(
        url,
        subprotocols=[Subprotocol("mcp")],
        additional_headers=headers or None,
    ) as websocket:

        async def ws_reader() -> None:
            async with read_stream_writer:
                async for raw_text in websocket:
                    try:
                        message = types.JSONRPCMessage.model_validate_json(raw_text)
                        await read_stream_writer.send(SessionMessage(message))
                    except ValidationError as exc:
                        await read_stream_writer.send(exc)

        async def ws_writer() -> None:
            async with write_stream_reader:
                async for session_message in write_stream_reader:
                    payload = session_message.message.model_dump(
                        by_alias=True,
                        mode="json",
                        exclude_none=True,
                    )
                    await websocket.send(json.dumps(payload))

        async with anyio.create_task_group() as task_group:
            task_group.start_soon(ws_reader)
            task_group.start_soon(ws_writer)
            yield read_stream, write_stream
            task_group.cancel_scope.cancel()


class MCPTransport(Enum):
    STDIO = "stdio"
    SSE = "sse"
    HTTP = "http"
    WEBSOCKET = "ws"


@dataclass
class MCPToolDef:
    name: str
    description: str
    input_schema: dict[str, Any] = field(default_factory=dict)
    annotations: dict[str, Any] = field(default_factory=dict)
    meta: dict[str, Any] = field(default_factory=dict)
    title: str | None = None
    output_schema: dict[str, Any] | None = None
    icons: list[dict[str, Any]] = field(default_factory=list)


@dataclass
class MCPResourceDef:
    uri: str
    name: str
    description: str = ""
    mime_type: str = "text/plain"


@dataclass
class MCPResourceTemplateDef:
    uri_template: str
    name: str
    description: str = ""
    mime_type: str = "text/plain"


@dataclass
class MCPPromptArgDef:
    name: str
    description: str = ""
    required: bool = False


@dataclass
class MCPPromptDef:
    name: str
    description: str = ""
    arguments: list[MCPPromptArgDef] = field(default_factory=list)


@dataclass
class MCPCallResult:
    content: list[dict[str, Any]] = field(default_factory=list)
    is_error: bool = False
    structured_content: dict[str, Any] | None = None
    meta: dict[str, Any] = field(default_factory=dict)
    wire_result: dict[str, Any] | None = field(default=None, repr=False)
    transport_error: bool = False

    def public_result(self) -> dict[str, Any]:
        from copy import deepcopy

        result = (deepcopy(self.wire_result) if self.wire_result is not None
            else {"content": deepcopy(self.content), "isError": self.is_error})
        if self.wire_result is None and self.structured_content is not None:
            result["structuredContent"] = deepcopy(self.structured_content)
        # Source ToolOutput::code_mode_result removes only client-private
        # result metadata. Content-block metadata remains part of its contract.
        result.pop("_meta", None)
        return result

    @property
    def text(self) -> str:
        return "\n".join(
            str(item.get("text") or "")
            for item in self.content
            if isinstance(item, dict) and item.get("type") == "text"
            and (item.get("_meta") or {}).get("codex/encryptedContent") is not True
        )

    @property
    def summary_text(self) -> str:
        text = self.text.strip()
        if text:
            return text
        if self.structured_content is not None:
            return json.dumps(self.structured_content, ensure_ascii=False)
        parts: list[str] = []
        for item in self.content:
            if not isinstance(item, dict):
                continue
            block_type = str(item.get("type") or "").strip().lower()
            if block_type in {"image", "audio"}:
                mime = str(item.get("mimeType") or item.get("media_type") or block_type)
                parts.append(f"[{block_type} content: {mime}]")
            elif block_type == "resource":
                resource = item.get("resource")
                if isinstance(resource, dict):
                    label = str(
                        resource.get("uri")
                        or resource.get("mimeType")
                        or resource.get("media_type")
                        or "resource"
                    )
                    parts.append(f"[resource content: {label}]")
                else:
                    parts.append("[resource content]")
            elif block_type == "resource_link":
                uri = str(item.get("uri") or "").strip()
                if uri:
                    parts.append(f"[resource link: {item.get('name') or uri}] {uri}")
            elif block_type:
                parts.append(f"[{block_type} content]")
        return "\n".join(parts)


@dataclass
class MCPServerCapabilities:
    tools: bool = False
    resources: bool = False
    resources_subscribe: bool = False
    resources_list_changed: bool = False
    prompts: bool = False
    logging: bool = False


class MCPAuthenticationError(ConnectionError):
    def __init__(self, message: str = "authentication required", *, expired: bool = False) -> None:
        super().__init__(message)
        self.mcp_auth_required = True
        self.mcp_auth_expired = bool(expired)


def _model_dict(value: Any) -> dict[str, Any]:
    if isinstance(value, dict):
        return dict(value)
    dump = getattr(value, "model_dump", None)
    if callable(dump):
        return dump(by_alias=True, mode="json", exclude_none=True)
    return {}


def _payload_size_bytes(value: dict[str, Any]) -> int:
    return len(
        json.dumps(
            value,
            ensure_ascii=False,
            separators=(",", ":"),
        ).encode("utf-8")
    )


def _bounded_response(server_name: str, method: str, value: Any) -> dict[str, Any]:
    payload = _model_dict(value)
    size = _payload_size_bytes(payload)
    if size > _MAX_MCP_RESPONSE_BYTES:
        raise ConnectionError(
            f"MCP server '{server_name}' returned {size} bytes for {method}, "
            f"exceeding the {_MAX_MCP_RESPONSE_BYTES}-byte response limit"
        )
    return payload


def _prompt_content_to_text(content: Any) -> str:
    if not isinstance(content, (str, dict, list)):
        content = _model_dict(content) or content
    if isinstance(content, str):
        return content
    if isinstance(content, dict):
        if content.get("type") == "text" or "text" in content:
            return str(content.get("text") or "")
        resource = content.get("resource")
        if isinstance(resource, dict):
            return str(resource.get("text") or resource.get("uri") or "")
        return json.dumps(content, ensure_ascii=False)
    if isinstance(content, list):
        return "\n".join(filter(None, (_prompt_content_to_text(item).strip() for item in content)))
    return "" if content is None else str(content)


def _iter_exceptions(exc: BaseException):
    yield exc
    if isinstance(exc, BaseExceptionGroup):
        for nested in exc.exceptions:
            yield from _iter_exceptions(nested)
    cause = exc.__cause__ or exc.__context__
    if cause is not None and cause is not exc:
        yield from _iter_exceptions(cause)


def _is_authentication_error(exc: BaseException) -> bool:
    for item in _iter_exceptions(exc):
        if isinstance(item, (MCPAuthenticationRequired, MCPAuthenticationError)):
            return True
        response = getattr(item, "response", None)
        if getattr(response, "status_code", None) in {401, 403}:
            return True
        if isinstance(item, McpError) and item.error.code in {401, 403, -32001}:
            return True
    return False


def _is_timeout_error(exc: BaseException) -> bool:
    for item in _iter_exceptions(exc):
        if isinstance(item, (TimeoutError, asyncio.TimeoutError)):
            return True
        if isinstance(item, McpError):
            if item.error.code == 408 or "timed out" in item.error.message.lower():
                return True
        if "timeout" in type(item).__name__.lower():
            return True
    return False


def _is_benign_shutdown_stream_error(exc: BaseException) -> bool:
    """Return True when closing transport tears down only closed-stream errors."""
    if isinstance(exc, BaseExceptionGroup):
        return bool(exc.exceptions) and all(_is_benign_shutdown_stream_error(child) for child in exc.exceptions)
    return isinstance(exc, (anyio.BrokenResourceError, anyio.ClosedResourceError))


def is_retryable_streamable_http_initialize_error(
    exc: BaseException,
    *,
    last_http_status: int | None = None,
) -> bool:
    """Classify retryable Streamable HTTP initialize failures (1:1 with streamable_http_retry.rs)."""
    if isinstance(exc, asyncio.CancelledError):
        return False
    if _is_authentication_error(exc):
        return False
    if last_http_status is not None:
        if last_http_status in _NON_RETRYABLE_HTTP_STATUS_CODES:
            return False
        if last_http_status in _RETRYABLE_HTTP_STATUS_CODES:
            return True

    for item in _iter_exceptions(exc):
        if isinstance(item, (MCPAuthenticationError, MCPAuthenticationRequired, asyncio.CancelledError)):
            return False
        if isinstance(item, httpx.HTTPStatusError):
            code = getattr(item.response, "status_code", None)
            if code in _RETRYABLE_HTTP_STATUS_CODES:
                return True
            if code in _NON_RETRYABLE_HTTP_STATUS_CODES:
                return False
        if isinstance(item, McpError):
            if item.error.code == JSON_RPC_INTERNAL_ERROR_CODE:
                return True
            if item.error.code == types.CONNECTION_CLOSED:
                return last_http_status is None or last_http_status in _RETRYABLE_HTTP_STATUS_CODES
            return False
        if isinstance(
            item,
            (
                httpx.ConnectError,
                httpx.ReadError,
                httpx.WriteError,
                httpx.RemoteProtocolError,
                httpx.PoolTimeout,
                httpx.ConnectTimeout,
                httpx.ReadTimeout,
                anyio.BrokenResourceError,
                anyio.ClosedResourceError,
                anyio.EndOfStream,
                ConnectionResetError,
                BrokenPipeError,
                ConnectionRefusedError,
            ),
        ):
            return True
        text = str(item)
        if text.startswith("HTTP "):
            digits = ""
            for ch in text[5:]:
                if ch.isdigit():
                    digits += ch
                else:
                    break
            if digits.isdigit():
                code = int(digits)
                if code in _RETRYABLE_HTTP_STATUS_CODES:
                    return True
                if code in _NON_RETRYABLE_HTTP_STATUS_CODES:
                    return False
    return False


def _positive_timeout(value: Any, field: str) -> float:
    if (
        not isinstance(value, (int, float))
        or isinstance(value, bool)
        or not math.isfinite(float(value))
        or float(value) <= 0
    ):
        raise ValueError(f"{field} must be a positive number")
    return float(value)


@dataclass
class MCPAppConnectionLease:
    client: Any
    borrow_released: bool = False

    async def aclose(self) -> None:
        client = self.client
        if client is not None:
            if not self.borrow_released:
                client._app_borrowers -= 1
                self.borrow_released = True
            if client._app_borrowers == 0 and client._app_close_requested:
                if not await client._close_transport():
                    if not await client.finish_pending_cleanup():
                        raise ConnectionError(f"MCP App source {client.server_name} cleanup is still pending")
            self.client = None


class MCPClient:
    """Stable MiniCode facade over the official MCP SDK client session."""

    CLIENT_INFO = {"name": "MiniCode", "version": "0.2.0"}
    PROTOCOL_VERSION = types.LATEST_PROTOCOL_VERSION

    def __init__(
        self,
        server_name: str,
        command: str = "python",
        args: list[str] | None = None,
        env: dict[str, str] | None = None,
        cwd: str | None = None,
        transport: MCPTransport = MCPTransport.STDIO,
        url: str | None = None,
        token_store: Any = None,
        oauth_login: MCPOAuthLoginFlow | None = None,
        elicitation_handler: Callable[[dict[str, Any]], Awaitable[dict[str, Any]]] | None = None,
        on_disconnect: Callable[[str], Awaitable[None]] | None = None,
        *,
        headers: dict[str, str] | None = None,
        headers_helper: str = "",
        oauth_client_id: str = "",
        oauth_client_secret: str = "",
        oauth_callback_port: int | None = None,
        oauth_callback_url: str = "",
        oauth_resource: str = "",
        oauth_scopes: tuple[str, ...] = (),
        on_tools_changed: Callable[[str], Awaitable[None]] | None = None,
        on_progress: Callable[[str, dict[str, Any]], Awaitable[None] | None] | None = None,
        on_server_notification: Callable[[str, str, dict[str, Any]], Awaitable[None] | None] | None = None,
        on_elicitation_abandoned: Callable[[dict[str, Any]], Awaitable[None] | None] | None = None,
        tool_input_schema_max_bytes: int | None = None,
        startup_timeout: float | None = None,
        request_timeout: float | None = None,
        tool_timeout: float | None = None,
        workspace_root: Path | None = None,
        execution_binding=None,
        bearer_token_env_var: str | None = None,
        oauth_credential_name: str | None = None,
        feature_flags=None,
        requires_read_only_tools: bool = False,
        protocol_mode: MCPProtocolMode | None = None,
    ) -> None:
        self.server_name = server_name
        self._command = command
        self._args = list(args or [])
        self._env = dict(env or {})
        self._headers = dict(headers or {})
        self._headers_helper = str(headers_helper or "").strip()
        self._oauth_client_id = str(oauth_client_id or "").strip()
        self._oauth_client_secret = str(oauth_client_secret or "").strip()
        self._oauth_callback_port = oauth_callback_port
        self._oauth_callback_url = str(oauth_callback_url or "").strip()
        self._oauth_resource = str(oauth_resource or "").strip()
        self._oauth_scopes = tuple(str(scope).strip() for scope in oauth_scopes if str(scope).strip())
        self._cwd = cwd
        self._execution_binding = execution_binding
        self._execution_lease_released = False
        self._feature_flags = feature_flags
        self._requires_read_only_tools = requires_read_only_tools
        self._requested_protocol_mode = (
            protocol_mode
            if isinstance(protocol_mode, MCPProtocolMode)
            else MCPProtocolMode.V20260728
        )
        self._bearer_token_env_var = bearer_token_env_var
        self._oauth_credential_name = oauth_credential_name if oauth_credential_name is not None else server_name
        # Roots are owned by the client instance.  A client must never resolve
        # the process-global "active" workspace because reconnects and
        # concurrent sessions can otherwise expose another conversation's tree.
        self._workspace_root = (
            Path(workspace_root).expanduser().resolve()
            if workspace_root is not None
            else None
        )
        self._transport = transport
        self._url = (url or "").strip() or None
        self._startup_timeout = _positive_timeout(
            startup_timeout if startup_timeout is not None else 30.0,
            "startup_timeout",
        )
        self._request_timeout = _positive_timeout(
            request_timeout if request_timeout is not None else 60.0,
            "request_timeout",
        )
        self._tool_timeout = _positive_timeout(
            tool_timeout if tool_timeout is not None else 300.0,
            "tool_timeout",
        )
        self._token_store = token_store
        self._tokens = (
            token_store.for_server(self._url or "", self._oauth_client_id).get(self._oauth_credential_name)
            if token_store is not None else None
        )
        self._oauth_login = oauth_login
        self._elicitation_handler = elicitation_handler
        self._on_disconnect = on_disconnect
        self._on_tools_changed = on_tools_changed
        self._on_progress = on_progress
        self._on_server_notification = on_server_notification
        self._on_elicitation_abandoned = on_elicitation_abandoned
        self._tool_input_schema_max_bytes = (
            int(tool_input_schema_max_bytes)
            if isinstance(tool_input_schema_max_bytes, int)
            and not isinstance(tool_input_schema_max_bytes, bool)
            and tool_input_schema_max_bytes > 0
            else None
        )

        self._session: ClientSession | None = None
        self._lifecycle_task: asyncio.Task[None] | None = None
        self._close_event: asyncio.Event | None = None
        self._loop: asyncio.AbstractEventLoop | None = None
        self._oauth_callback: Any = None
        self._closing = False
        self._connected = False
        self._server_capabilities = MCPServerCapabilities()
        self._raw_server_capabilities: dict[str, Any] | None = None
        self._negotiated_protocol_version: str | None = None
        self._supports_connection_lease = False
        self._startup_elicitation_occurred = False
        self._server_info: dict[str, Any] = {}
        self._instructions = ""
        self._subscribed_resources: set[str] = set()
        self._resource_notifications: list[dict[str, Any]] = []
        self._read_only_tools: set[str] = set()
        self.tool_catalog_cacheable = True
        self._tool_owner_seq = itertools.count(1)
        self._active_tool_request_owners: dict[int, dict[str, Any]] = {}
        self._progress_token_owners: dict[str, dict[str, Any]] = {}
        self._active_request_tasks: set[asyncio.Task[Any]] = set()
        self._app_request_tasks: set[asyncio.Task[Any]] = set()
        self._app_borrowers = 0
        self._app_close_requested = False
        self._disconnect_notified = False
        self._disconnect_error: BaseException | None = None
        self._disconnect_drained_tasks: set[asyncio.Task[Any]] = set()
        self._cleanup_pending = False
        self._cleanup_reason = ""
        self._cleanup_requested_at: float | None = None
        self._cleanup_completed_at: float | None = None
        self._http_generation_seq = itertools.count(1)
        self._http_session_generation = 0
        self._pending_http_generation: int | None = None
        self._http_get_session_id: Callable[[], str | None] | None = None
        self._http_expired_generations: set[int] = set()
        self._http_404_requests: set[tuple[int, Any]] = set()
        self._http_error_responses: dict[tuple[int, Any], str] = {}
        self._http_init_last_status_code: dict[int, int] = {}
        self._preflight_oauth_provider: Any = None
        self._http_dispatched_requests: set[tuple[int, Any]] = set()
        self._http_counted_inflight: set[tuple[int, Any]] = set()
        self._http_inflight_post_counts: dict[int, int] = {}
        self._http_inflight_settled: dict[int, asyncio.Event] = {}
        self._http_session_recovery_lock = asyncio.Lock()
        self._http_recovering = False
        self._subscription_restore_errors: dict[str, str] = {}
        if execution_binding is not None:
            self._execution_binding = replace(execution_binding, lease=execution_binding.lease.clone())

    @property
    def connected(self) -> bool:
        return self._connected

    @property
    def http_session_id(self) -> str | None:
        getter = self._http_get_session_id
        if getter is None or not self._connected:
            return None
        try:
            return getter()
        except Exception:
            return None

    def _feature_enabled(self, name: str) -> bool:
        return self._feature_flags.enabled(name) if self._feature_flags is not None else feature_enabled(name)

    @property
    def cleanup_status(self) -> dict[str, Any]:
        """Expose bounded shutdown evidence without leaking task ownership."""
        return {
            "pending": self._cleanup_pending,
            "reason": self._cleanup_reason,
            "requested_at": self._cleanup_requested_at,
            "completed_at": self._cleanup_completed_at,
        }

    @property
    def server_capabilities(self) -> MCPServerCapabilities:
        return self._server_capabilities

    @property
    def raw_server_capabilities(self) -> dict[str, Any] | None:
        return copy.deepcopy(self._raw_server_capabilities) if isinstance(self._raw_server_capabilities, dict) else None

    @property
    def negotiated_protocol_version(self) -> str | None:
        return self._negotiated_protocol_version

    @property
    def supports_connection_lease(self) -> bool:
        return self._supports_connection_lease

    @property
    def startup_elicitation_occurred(self) -> bool:
        return self._startup_elicitation_occurred

    @property
    def protocol_mode(self) -> MCPProtocolMode:
        return self._resolve_effective_protocol_mode()

    def _resolve_effective_protocol_mode(self) -> MCPProtocolMode:
        if self._transport == MCPTransport.STDIO:
            return self._requested_protocol_mode.stdio_mode(
                self._env.get("CODEX_MCP_PROTOCOL_VERSION")
            )
        return self._requested_protocol_mode

    @property
    def server_info(self) -> dict[str, Any]:
        return dict(self._server_info)

    @property
    def instructions(self) -> str:
        return self._instructions

    @property
    def has_valid_token(self) -> bool:
        return self._tokens is not None and not self._tokens.is_expired()

    def _set_server_instructions(self, value: Any) -> None:
        raw = str(value or "")
        sanitized = sanitize_untrusted_unicode(raw)
        self._instructions = sanitized
        if sanitized != raw:
            logger.warning(
                "[MCP:%s] Removed unsafe Unicode from server instructions",
                self.server_name,
            )

    async def connect(self) -> None:
        if self._connected:
            return
        if self._cleanup_pending:
            raise RuntimeError(f"MCP server '{self.server_name}' still owns pending cleanup")
        # Validate stdio CODEX_MCP_PROTOCOL_VERSION marker before spawning.
        self._resolve_effective_protocol_mode()
        self._closing = False
        self._disconnect_notified = False
        self._startup_elicitation_occurred = False
        await self._start_sdk_lifecycle(timeout=self._startup_timeout)

    def _make_oauth_refresh_client_factory(self) -> Callable[[], httpx.AsyncClient]:
        binding = self._execution_binding
        if binding is not None and binding.environment_id != "local":
            from backend.mcp.executor_http import executor_mcp_http_client_factory

            base_factory = executor_mcp_http_client_factory(
                binding.lease,
                bearer_token_env_var=binding.bearer_token_env_var,
            )
        else:
            base_factory = create_mcp_http_client

        def _create() -> httpx.AsyncClient:
            return base_factory(timeout=httpx.Timeout(45.0))

        return _create

    async def _start_sdk_lifecycle(self, *, timeout: float) -> None:
        if self._transport != MCPTransport.HTTP:
            await self._start_sdk_lifecycle_once(timeout=timeout)
            return

        retry_deadline = time.monotonic() + timeout
        schedule: tuple[float | None, ...] = (*STREAMABLE_HTTP_RETRY_DELAYS, None)
        max_attempts = len(schedule)
        for attempt, retry_delay in enumerate(schedule):
            self._closing = False
            if self._token_store is not None and self._url and self._oauth_login is None:
                provider = await self._http_oauth_auth()
                if provider is not None and hasattr(provider, "refresh_if_needed"):
                    if hasattr(provider, "set_refresh_client_factory"):
                        provider.set_refresh_client_factory(self._make_oauth_refresh_client_factory())
                    self._preflight_oauth_provider = provider
                    try:
                        # OAuth refresh has its own lock and provider request bounds.
                        # Exclude its duration from the MCP handshake timeout budget.
                        _, refresh_elapsed = await provider.refresh_if_needed()
                        if refresh_elapsed > 0:
                            retry_deadline += refresh_elapsed
                    except asyncio.CancelledError:
                        self._preflight_oauth_provider = None
                        await self._close_oauth_callback()
                        raise
                    except Exception:
                        logger.warning(
                            "[MCP:%s] pre-handshake OAuth refresh failed; continuing to initialize",
                            self.server_name,
                            exc_info=True,
                        )
            remaining = retry_deadline - time.monotonic()
            if remaining <= 0:
                self._preflight_oauth_provider = None
                await self._close_oauth_callback()
                raise TimeoutError(
                    f"Timed out handshaking with MCP server '{self.server_name}' after {timeout:.2f}s"
                )
            attempt_generation_before = self._pending_http_generation
            try:
                await self._start_sdk_lifecycle_once(timeout=remaining)
                return
            except asyncio.CancelledError:
                self._preflight_oauth_provider = None
                await self._close_oauth_callback()
                raise
            except BaseException as exc:
                self._preflight_oauth_provider = None
                attempt_gen = self._pending_http_generation
                last_status = (
                    self._http_init_last_status_code.get(attempt_gen)
                    if attempt_gen is not None and attempt_gen != attempt_generation_before
                    else (
                        self._http_init_last_status_code.get(attempt_gen)
                        if attempt_gen is not None
                        else None
                    )
                )
                if (
                    retry_delay is not None
                    and not self._cleanup_pending
                    and is_retryable_streamable_http_initialize_error(
                        exc,
                        last_http_status=last_status,
                    )
                ):
                    logger.warning(
                        "[MCP:%s] Streamable HTTP initialize attempt %d/%d failed with retryable error (%s); retrying in %.2fs",
                        self.server_name,
                        attempt + 1,
                        max_attempts,
                        exc,
                        retry_delay,
                    )
                    sleep_remaining = retry_deadline - time.monotonic()
                    if sleep_remaining <= 0:
                        raise TimeoutError(
                            f"Timed out handshaking with MCP server '{self.server_name}' after {timeout:.2f}s"
                        ) from exc
                    if retry_delay >= sleep_remaining:
                        await asyncio.sleep(sleep_remaining)
                        raise TimeoutError(
                            f"Timed out handshaking with MCP server '{self.server_name}' after {timeout:.2f}s"
                        ) from exc
                    await asyncio.sleep(retry_delay)
                    continue
                raise

    async def _start_sdk_lifecycle_once(self, *, timeout: float) -> None:
        self._loop = asyncio.get_running_loop()
        self._disconnect_error = None
        ready: asyncio.Future[None] = self._loop.create_future()
        self._close_event = asyncio.Event()
        self._pending_http_generation = (
            next(self._http_generation_seq) if self._transport == MCPTransport.HTTP else None
        )
        lifecycle_task = asyncio.create_task(
            self._run_sdk_lifecycle(ready, self._close_event),
            name=f"mcp-session-{self.server_name}",
        )
        self._lifecycle_task = lifecycle_task
        try:
            await asyncio.wait_for(
                asyncio.shield(ready),
                timeout=timeout,
            )
        except BaseException:
            if ready.done():
                if not ready.cancelled():
                    ready.exception()
            else:
                ready.add_done_callback(lambda fut: fut.exception() if not fut.cancelled() else None)
            was_recovering = self._http_recovering
            if not was_recovering:
                self._closing = True
            if self._close_event is not None:
                self._close_event.set()
            receipt = await cancel_and_drain_receipt(
                [lifecycle_task], timeout=CANCELLATION_DRAIN_TIMEOUT_SECONDS,
                label=f"MCP {self.server_name} startup lifecycle",
            )
            self._cleanup_pending = not receipt.completed
            if receipt.pending:
                self._cleanup_reason = "startup_lifecycle_pending"
            if receipt.completed and self._lifecycle_task is lifecycle_task:
                self._lifecycle_task = None
                self._close_event = None
                self._http_get_session_id = None
            raise

    async def _run_sdk_lifecycle(
        self,
        ready: asyncio.Future[None],
        close_event: asyncio.Event,
    ) -> None:
        current_task = asyncio.current_task()
        http_generation = self._pending_http_generation
        try:
            transport_context = await self._sdk_transport_context()
            async with transport_context as streams:
                read_stream, write_stream = streams[0], streams[1]
                if self._transport == MCPTransport.HTTP and len(streams) > 2 and callable(streams[2]):
                    self._http_get_session_id = streams[2]
                transport_closed = asyncio.Event()
                elicitation_callback = (
                    self._sdk_elicitation_callback
                    if self._feature_enabled("mcp_elicitation") and self._elicitation_handler is not None
                    else None
                )
                roots_callback = self._sdk_list_roots if self._feature_enabled("mcp_roots") else None
                effective_protocol_mode = self._resolve_effective_protocol_mode()
                advertise_lease = (
                    self._transport == MCPTransport.STDIO
                    and (self._execution_binding is None or self._execution_binding.environment_id == "local")
                    and effective_protocol_mode in (MCPProtocolMode.V20260728, MCPProtocolMode.DISCOVER_LOCAL_STDIO)
                )

                def _mark_startup_elicitation() -> None:
                    self._startup_elicitation_occurred = True

                async with _LifecycleClientSession(
                    read_stream,
                    write_stream,
                    transport_closed=transport_closed,
                    cancellation_tasks=self._active_request_tasks,
                    initialization_timeout=timedelta(seconds=self._startup_timeout) if self._oauth_login is not None else None,
                    default_read_timeout_seconds=self._request_timeout,
                    protocol_mode=effective_protocol_mode,
                    advertise_connection_lease=advertise_lease,
                    on_startup_elicitation=_mark_startup_elicitation,
                    elicitation_callback=elicitation_callback,
                    list_roots_callback=roots_callback,
                    message_handler=self._sdk_message_handler,
                    client_info=types.Implementation(**self.CLIENT_INFO),
                ) as session:
                    self._session = session
                    initialized = await session.initialize()
                    self._apply_initialize_result(initialized)
                    if http_generation is not None:
                        self._http_session_generation = http_generation
                    self._connected = True
                    if not ready.done():
                        ready.set_result(None)
                    close_waiter = asyncio.create_task(close_event.wait())
                    transport_waiter = asyncio.create_task(transport_closed.wait())
                    try:
                        await asyncio.wait(
                            (close_waiter, transport_waiter),
                            return_when=asyncio.FIRST_COMPLETED,
                        )
                        if transport_closed.is_set() and not close_event.is_set():
                            raise ConnectionError(
                                f"MCP server '{self.server_name}' transport closed"
                            )
                    finally:
                        for waiter in (close_waiter, transport_waiter):
                            if not waiter.done():
                                waiter.cancel()
                        await asyncio.gather(
                            close_waiter,
                            transport_waiter,
                            return_exceptions=True,
                        )
        except asyncio.CancelledError:
            if not ready.done():
                ready.cancel()
            raise
        except BaseException as exc:
            mapped = self._map_connection_error(exc)
            if not ready.done():
                ready.set_exception(mapped)
            elif self._closing or self._http_recovering:
                if _is_benign_shutdown_stream_error(exc):
                    logger.debug("[MCP:%s] absorbed late transport stream error during close: %s", self.server_name, exc)
                    return
                # Transport cleanup belongs to the close acknowledgement.
                # Its real failure must reach the original resource owner.
                raise
            else:
                self._connected = False
                self._disconnect_error = mapped
                logger.warning("[MCP:%s] session ended: %s", self.server_name, mapped)
                await self._notify_disconnect()
        finally:
            if self._lifecycle_task is current_task:
                self._connected = False
                self._session = None
                self._http_get_session_id = None
            await self._close_oauth_callback()

    async def _close_oauth_callback(self) -> bool:
        callback = self._oauth_callback
        if callback is None:
            return True
        try:
            await callback.close()
        except Exception:
            self._cleanup_pending = True
            self._cleanup_reason = "oauth_callback_close_failed"
            return False
        self._oauth_callback = None
        return True

    @staticmethod
    def _extract_post_request_id(request: Any) -> Any:
        if request is None or request.method.upper() != "POST":
            return None
        try:
            payload = json.loads(request.content)
        except Exception:
            return None
        if not isinstance(payload, dict) or payload.get("id") is None:
            return None
        rid = payload["id"]
        if isinstance(rid, str):
            try:
                return int(rid)
            except ValueError:
                return rid
        return rid

    @staticmethod
    def _extract_session_post_request_id(request: Any) -> Any:
        if request is None or not bool(request.headers.get("mcp-session-id")):
            return None
        return MCPClient._extract_post_request_id(request)

    def _wrap_http_client_factory(
        self,
        generation: int | None,
        base_factory: Callable[..., httpx.AsyncClient],
    ) -> Callable[..., httpx.AsyncClient]:
        def create_client(*, headers=None, timeout=None, auth=None) -> httpx.AsyncClient:
            if auth is not None and hasattr(auth, "set_refresh_client_factory"):
                auth.set_refresh_client_factory(lambda: base_factory(timeout=httpx.Timeout(45.0)))
            http_client = base_factory(headers=headers, timeout=timeout, auth=auth)
            if generation is not None and generation > 0:
                async def _observe_http_request(request: httpx.Request) -> None:
                    rid = self._extract_session_post_request_id(request)
                    if rid is None:
                        return
                    key = (generation, rid)
                    self._http_dispatched_requests.add(key)
                    if key not in self._http_counted_inflight:
                        self._http_counted_inflight.add(key)
                        self._http_inflight_post_counts[generation] = (
                            self._http_inflight_post_counts.get(generation, 0) + 1
                        )
                        settled = self._http_inflight_settled.setdefault(generation, asyncio.Event())
                        settled.clear()

                async def _observe_http_response(response: httpx.Response) -> None:
                    if not self._connected and response.status_code >= 400:
                        self._http_init_last_status_code[generation] = int(response.status_code)
                    rid = self._extract_session_post_request_id(response.request)
                    post_rid = rid if rid is not None else self._extract_post_request_id(response.request)
                    if response.status_code == 404 and (
                        response.request is not None
                        and response.request.method.upper() == "POST"
                        and bool(response.request.headers.get("mcp-session-id"))
                    ):
                        self._http_expired_generations.add(generation)
                        if rid is not None:
                            self._http_404_requests.add((generation, rid))
                    elif (
                        post_rid is not None
                        and response.status_code >= 400
                        and response.status_code not in {401, 403, 404}
                    ):
                        summary = f"HTTP {response.status_code}"
                        reason = str(response.reason_phrase or "").strip()
                        if reason:
                            summary = f"{summary} {reason}"
                        chunks: list[bytes] = []
                        total = 0
                        with suppress(Exception):
                            async for chunk in response.aiter_bytes():
                                if not chunk:
                                    continue
                                remaining = 2048 - total
                                if remaining <= 0:
                                    break
                                chunks.append(chunk[:remaining])
                                total += min(len(chunk), remaining)
                                if total >= 2048:
                                    break
                        if chunks:
                            body_text = sanitize_untrusted_unicode(
                                b"".join(chunks).decode("utf-8", errors="replace").strip()
                            )
                            if len(body_text) > 512:
                                body_text = body_text[:512] + "..."
                            if body_text:
                                summary = f"{summary}: {body_text}"
                        self._http_error_responses[(generation, post_rid)] = summary
                    if rid is not None:
                        key = (generation, rid)
                        if key in self._http_counted_inflight:
                            self._http_counted_inflight.discard(key)
                            remaining = max(0, self._http_inflight_post_counts.get(generation, 0) - 1)
                            self._http_inflight_post_counts[generation] = remaining
                            if remaining == 0:
                                settled = self._http_inflight_settled.setdefault(generation, asyncio.Event())
                                settled.set()

                req_hooks = list(http_client.event_hooks.get("request") or [])
                req_hooks.append(_observe_http_request)
                http_client.event_hooks["request"] = req_hooks

                resp_hooks = list(http_client.event_hooks.get("response") or [])
                resp_hooks.append(_observe_http_response)
                http_client.event_hooks["response"] = resp_hooks
            return http_client

        return create_client

    async def _sdk_transport_context(self) -> Any:
        http_generation = self._pending_http_generation
        binding = self._execution_binding
        if binding is not None and binding.environment_id != "local":
            if self._transport == MCPTransport.STDIO:
                from backend.mcp.executor_stdio import executor_stdio_client

                return executor_stdio_client(binding.lease, [self._command, *self._args], binding.cwd_uri,
                    env=self._env, env_policy=binding.remote_env_policy)
            if self._transport != MCPTransport.HTTP:
                raise ConnectionError("executor MCP servers require stdio or Streamable HTTP transport")
            from backend.mcp.executor_http import executor_mcp_http_client_factory

            return streamablehttp_client(self._url, headers=await self._resolved_http_headers(),
                timeout=self._request_timeout, sse_read_timeout=max(self._request_timeout, self._tool_timeout),
                auth=await self._http_oauth_auth(),
                httpx_client_factory=self._wrap_http_client_factory(
                    http_generation,
                    executor_mcp_http_client_factory(binding.lease, bearer_token_env_var=binding.bearer_token_env_var),
                ))
        if self._transport == MCPTransport.STDIO:
            command = sys.executable if self._command == "python" else self._command
            # Local MCP processes receive the platform core plus variables and
            # values explicitly selected by the MiniCode server config.
            server_env = {**vault_subprocess_env(f"mcp:{self.server_name}"), **self._env}
            env = mcp_subprocess_env(server_env)
            return stdio_client(
                StdioServerParameters(
                    command=command,
                    args=self._args,
                    env=env,
                    cwd=self._cwd or None,
                )
            )
        if not self._url:
            raise ConnectionError(f"MCP transport '{self._transport.value}' requires a URL")
        headers = await self._resolved_http_headers()
        if self._transport == MCPTransport.SSE:
            return sse_client(
                self._url,
                headers=headers,
                timeout=self._request_timeout,
                sse_read_timeout=max(self._request_timeout, self._tool_timeout),
                auth=await self._http_oauth_auth(),
            )
        if self._transport == MCPTransport.HTTP:
            if not self._feature_enabled("mcp_streamable_http_transport"):
                raise ConnectionError("MCP Streamable HTTP transport is disabled by feature flag")
            return streamablehttp_client(
                self._url,
                headers=headers,
                timeout=self._request_timeout,
                sse_read_timeout=max(self._request_timeout, self._tool_timeout),
                auth=await self._http_oauth_auth(),
                httpx_client_factory=self._wrap_http_client_factory(
                    http_generation,
                    create_mcp_http_client,
                ),
            )
        if self._transport == MCPTransport.WEBSOCKET:
            if not self._feature_enabled("mcp_websocket_transport"):
                raise ConnectionError("MCP WebSocket transport is disabled by feature flag")
            return _websocket_client_with_headers(self._url, headers)
        raise ConnectionError(f"Unsupported MCP transport: {self._transport.value}")

    async def _http_oauth_auth(self) -> Any:
        if self._preflight_oauth_provider is not None:
            provider = self._preflight_oauth_provider
            self._preflight_oauth_provider = None
            return provider
        if self._token_store is None or not self._url:
            return None
        from backend.mcp.oauth import create_sdk_oauth_provider

        provider, callback = await create_sdk_oauth_provider(
            self._url,
            self._oauth_credential_name,
            self._token_store,
            oauth_login=self._oauth_login,
            client_id=self._oauth_client_id,
            client_secret=self._oauth_client_secret,
            callback_port=self._oauth_callback_port,
            callback_url=self._oauth_callback_url,
            oauth_resource=self._oauth_resource,
            scopes=self._oauth_scopes,
        )
        self._oauth_callback = callback
        return provider

    def _http_headers(self) -> dict[str, str]:
        headers = dict(self._headers)
        if self._oauth_login is None and self._tokens is not None and not self._tokens.is_expired():
            token = str(getattr(self._tokens, "access_token", "") or "")
            if token:
                headers["Authorization"] = f"Bearer {token}"
        return headers

    async def _resolved_http_headers(self) -> dict[str, str]:
        headers = self._http_headers()
        executor_bearer = self._execution_binding is not None and self._execution_binding.bearer_token_env_var is not None
        if self._bearer_token_env_var is not None and not executor_bearer:
            token = os.environ.get(self._bearer_token_env_var)
            if not token:
                raise ValueError(f"Environment variable {self._bearer_token_env_var} for MCP server '{self.server_name}' is not set or empty")
            headers["Authorization"] = f"Bearer {token}"
        if not self._headers_helper:
            return headers
        name_key, url_key = _HEADERS_HELPER_ENV
        server_url = str(self._url or "")
        env = sanitized_subprocess_env({
            name_key: self.server_name,
            url_key: server_url,
        })
        process = await spawn_shell(
            self._headers_helper,
            cwd=self._cwd,
            env=env,
            stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        stdout, _stderr = await communicate_bounded(
            process,
            timeout=10.0,
            stdout_limit_bytes=1024 * 1024,
            stderr_limit_bytes=1024 * 1024,
        )
        if process.returncode != 0 or not stdout:
            raise ValueError("headers_helper did not return a valid value")
        payload = json.loads(stdout.decode("utf-8", errors="strict").strip())
        if not isinstance(payload, dict) or any(
            not isinstance(key, str) or not isinstance(value, str)
            for key, value in payload.items()
        ):
            raise ValueError("headers_helper must return a JSON object of string values")
        headers.update(payload)
        return headers

    def _map_connection_error(self, exc: BaseException) -> BaseException:
        if isinstance(exc, MCPAuthenticationError):
            return exc
        message = "; ".join(dict.fromkeys(
            str(item) for item in _iter_exceptions(exc) if not isinstance(item, BaseExceptionGroup)
        ))
        if _is_authentication_error(exc):
            expired = self._tokens is not None and self._tokens.is_expired()
            mapped = MCPAuthenticationError(message, expired=expired)
        elif isinstance(exc, ConnectionError):
            return exc
        else:
            mapped = ConnectionError(f"MCP server '{self.server_name}' connection failed: {message}")
        mapped.__cause__ = exc
        return mapped

    def _apply_initialize_result(self, result: Any) -> None:
        raw = _model_dict(result)
        experimental = raw.get("capabilities", {}).get("experimental")
        cache = experimental.get("codex/tool-catalog-cache") if isinstance(experimental, dict) else None
        self.tool_catalog_cacheable = not (isinstance(cache, dict) and cache.get("cacheable") is False)
        caps = getattr(result, "capabilities", None)
        if caps is not None and not isinstance(caps, dict):
            resources = getattr(caps, "resources", None)
            self._server_capabilities = MCPServerCapabilities(
                tools=getattr(caps, "tools", None) is not None,
                resources=resources is not None,
                resources_subscribe=bool(getattr(resources, "subscribe", False)),
                resources_list_changed=bool(getattr(resources, "listChanged", False)),
                prompts=getattr(caps, "prompts", None) is not None,
                logging=getattr(caps, "logging", None) is not None,
            )
        else:
            caps_dict = raw.get("capabilities", {}) if isinstance(raw, dict) else {}
            resources = caps_dict.get("resources")
            self._server_capabilities = MCPServerCapabilities(
                tools="tools" in caps_dict and caps_dict.get("tools") is not False,
                resources="resources" in caps_dict and resources is not False,
                resources_subscribe=isinstance(resources, dict) and bool(resources.get("subscribe")),
                resources_list_changed=isinstance(resources, dict) and bool(resources.get("listChanged")),
                prompts="prompts" in caps_dict and caps_dict.get("prompts") is not False,
                logging="logging" in caps_dict and caps_dict.get("logging") is not False,
            )
        raw_caps = raw.get("capabilities")
        if not isinstance(raw_caps, dict) and caps is not None:
            raw_caps = _model_dict(caps)
        self._raw_server_capabilities = copy.deepcopy(raw_caps) if isinstance(raw_caps, dict) else None
        negotiated_version = getattr(result, "protocolVersion", None) or raw.get("protocolVersion")
        self._negotiated_protocol_version = str(negotiated_version).strip() if negotiated_version else None
        caps_extensions = raw_caps.get("extensions") if isinstance(raw_caps, dict) else None
        caps_experimental = raw_caps.get("experimental") if isinstance(raw_caps, dict) else None
        lease_advertised = (
            (isinstance(caps_extensions, dict) and LEASE_CAPABILITY in caps_extensions)
            or (isinstance(caps_experimental, dict) and LEASE_CAPABILITY in caps_experimental)
        )
        self._supports_connection_lease = (
            self._negotiated_protocol_version == CODEX_MCP_PROTOCOL_VERSION and lease_advertised
        )
        server_info = getattr(result, "serverInfo", None)
        self._server_info = _model_dict(server_info) or dict(raw.get("serverInfo") or {})
        self._set_server_instructions(getattr(result, "instructions", raw.get("instructions", "")))

    @property
    def is_http_recovering(self) -> bool:
        return bool(self._http_recovering or self._http_session_recovery_lock.locked())

    async def wait_for_http_recovery(self, *, deadline: float | None = None) -> None:
        await self._wait_for_http_recovery(deadline=deadline)

    async def _wait_for_http_recovery(self, *, deadline: float | None = None) -> None:
        if self._connected or not self.is_http_recovering:
            return
        if deadline is None:
            async with self._http_session_recovery_lock:
                return
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError(f"Timed out waiting for HTTP session recovery on '{self.server_name}'")
        async with asyncio.timeout(remaining):
            async with self._http_session_recovery_lock:
                return

    @staticmethod
    def _is_http_connection_close_error(exc: BaseException) -> bool:
        if isinstance(exc, McpError) and exc.error.code in {32600, types.CONNECTION_CLOSED}:
            return True
        return isinstance(exc, (anyio.ClosedResourceError, anyio.EndOfStream, ConnectionError))

    def _is_expired_http_session_error(
        self,
        exc: BaseException,
        generation: int,
        *,
        request_id: Any = None,
    ) -> bool:
        if self._transport != MCPTransport.HTTP or self._closing:
            return False
        if generation <= 0 or generation not in self._http_expired_generations:
            return False
        if request_id is not None:
            if (generation, request_id) not in self._http_404_requests:
                return False
            return self._is_http_connection_close_error(exc)
        return (
            isinstance(exc, McpError)
            and exc.error.code == 32600
            and exc.error.message == "Session terminated"
        )

    async def _close_expired_http_lifecycle(
        self,
        *,
        failed_generation: int | None = None,
        deadline: float | None = None,
    ) -> None:
        self._connected = False
        if (
            failed_generation is not None
            and self._http_inflight_post_counts.get(failed_generation, 0) > 0
        ):
            settled = self._http_inflight_settled.get(failed_generation)
            if settled is not None and not settled.is_set():
                inflight_wait = 0.25
                if deadline is not None:
                    remaining = deadline - time.monotonic()
                    inflight_wait = max(0.0, min(inflight_wait, remaining))
                if inflight_wait > 0:
                    with suppress(TimeoutError):
                        async with asyncio.timeout(inflight_wait):
                            await settled.wait()
        session = self._session
        if isinstance(session, _LifecycleClientSession):
            session._shield_response_drain = True
            await session.cancel_all_server_requests(reason="mcp_http_session_expired")
        if self._close_event is not None:
            self._close_event.set()
        task = self._lifecycle_task
        if task is not None:
            wait_budget = CANCELLATION_DRAIN_TIMEOUT_SECONDS
            if deadline is not None:
                wait_budget = max(0.05, min(wait_budget, deadline - time.monotonic()))
            try:
                done, _ = await asyncio.wait({task}, timeout=wait_budget)
            except asyncio.CancelledError:
                with anyio.CancelScope(shield=True):
                    receipt = await cancel_and_drain_receipt(
                        [task],
                        timeout=CANCELLATION_DRAIN_TIMEOUT_SECONDS,
                        label=f"MCP {self.server_name} expired HTTP lifecycle",
                    )
                    if receipt.pending:
                        self._cleanup_pending = True
                        self._cleanup_reason = "http_recovery_lifecycle_pending"
                    elif self._lifecycle_task is task:
                        self._lifecycle_task = None
                        self._close_event = None
                        self._session = None
                        self._http_get_session_id = None
                raise
            if not done:
                receipt = await cancel_and_drain_receipt(
                    [task],
                    timeout=CANCELLATION_DRAIN_TIMEOUT_SECONDS,
                    label=f"MCP {self.server_name} expired HTTP lifecycle",
                )
                if receipt.pending:
                    self._cleanup_pending = True
                    self._cleanup_reason = "http_recovery_lifecycle_pending"
                    raise ConnectionError(
                        f"MCP server '{self.server_name}' expired HTTP session cleanup is still pending"
                    )
            elif not task.cancelled():
                task.result()
        if not await self._close_oauth_callback():
            raise ConnectionError(
                f"MCP server '{self.server_name}' OAuth callback close is still pending"
            )
        if self._lifecycle_task is task:
            self._lifecycle_task = None
            self._close_event = None
            self._session = None
            self._http_get_session_id = None

    async def _recover_expired_http_session(
        self,
        failed_generation: int,
        *,
        deadline: float | None = None,
    ) -> None:
        async with self._http_session_recovery_lock:
            if self._closing:
                raise ConnectionError(f"MCP server '{self.server_name}' is closing")
            if self._cleanup_pending:
                raise RuntimeError(f"MCP server '{self.server_name}' still owns pending cleanup")
            if (
                self._http_session_generation != failed_generation
                and self._connected
                and self._session is not None
            ):
                return
            if deadline is not None and deadline - time.monotonic() <= 0:
                raise TimeoutError(
                    f"Timed out before recovering expired HTTP session on '{self.server_name}'"
                )
            old_subscriptions = sorted(self._subscribed_resources)
            self._subscribed_resources.clear()
            self._subscription_restore_errors.clear()
            self._http_recovering = True
            try:
                await self._close_expired_http_lifecycle(
                    failed_generation=failed_generation,
                    deadline=deadline,
                )
                connect_timeout = self._startup_timeout
                if deadline is not None:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        raise TimeoutError(
                            f"Timed out while recovering expired HTTP session on '{self.server_name}'"
                        )
                    connect_timeout = min(connect_timeout, remaining)
                await self._start_sdk_lifecycle(timeout=connect_timeout)
                for uri in old_subscriptions:
                    if not self._server_capabilities.resources_subscribe:
                        self._subscription_restore_errors[uri] = "server does not support resource subscriptions"
                        continue
                    try:
                        restore_timeout: float | None = None
                        if deadline is not None:
                            remaining = deadline - time.monotonic()
                            if remaining <= 0:
                                raise TimeoutError("Timed out while restoring resource subscription")
                            restore_timeout = remaining
                        await self._send_request(
                            "resources/subscribe",
                            {"uri": uri},
                            timeout_override=restore_timeout,
                        )
                        self._subscribed_resources.add(uri)
                    except asyncio.CancelledError:
                        raise
                    except Exception as exc:
                        self._subscription_restore_errors[uri] = str(exc)
                        logger.warning(
                            "[MCP:%s] failed to restore resource subscription %s after HTTP session expiry: %s",
                            self.server_name,
                            uri,
                            exc,
                        )
            finally:
                self._http_recovering = False

    def _format_dispatched_transport_error(
        self,
        *,
        generation: int | None = None,
        request_id: Any = None,
        fallback_error: BaseException | None = None,
    ) -> ConnectionError:
        key = (generation, request_id) if generation is not None and request_id is not None else None
        http_summary = self._http_error_responses.get(key) if key is not None else None
        detail = http_summary or (str(fallback_error).strip() if fallback_error is not None else "")
        if not detail:
            detail = f"MCP server '{self.server_name}' disconnected during request"
        dispatched = key is not None and (
            key in self._http_dispatched_requests or key in self._http_error_responses
        )
        if dispatched:
            detail = (
                f"{detail}. The request was already dispatched to the server, "
                "so its execution outcome and side effects are unknown and it was not automatically retried."
            )
        return ConnectionError(detail)

    async def _request(
        self,
        method: str,
        params: dict[str, Any] | None = None,
        *,
        request_meta_sink: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        task = asyncio.current_task()
        self._active_request_tasks.add(task)
        try:
            budget = (
                self._tool_request_timeout_seconds(params or {})
                if method in {"tools/call", "resources/list", "resources/templates/list", "resources/read"}
                else self._request_timeout
            )
            deadline = time.monotonic() + budget
            for attempt in (0, 1):
                await self._wait_for_http_recovery(deadline=deadline)
                generation = self._http_session_generation
                timeout_override: float | None = None
                if attempt > 0:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        raise TimeoutError(
                            f"Timed out while waiting for response to {method} after {budget} seconds."
                        )
                    timeout_override = remaining
                id_sink: list[Any] = []
                if request_meta_sink is not None:
                    request_meta_sink["generation"] = generation
                    request_meta_sink["id_sink"] = id_sink
                sink_token = _current_request_id_sink.set(id_sink)
                try:
                    return await self._send_request(method, params, timeout_override=timeout_override)
                except Exception as exc:
                    request_id = id_sink[-1] if id_sink else None
                    if attempt == 0 and self._is_expired_http_session_error(
                        exc, generation, request_id=request_id
                    ):
                        await self._recover_expired_http_session(generation, deadline=deadline)
                        continue
                    if (
                        attempt == 0
                        and self._transport == MCPTransport.HTTP
                        and not self._closing
                        and not isinstance(exc, MCPAuthenticationError)
                        and self._is_http_connection_close_error(exc)
                        and (generation in self._http_expired_generations or self.is_http_recovering)
                    ):
                        if generation in self._http_expired_generations:
                            await self._recover_expired_http_session(generation, deadline=deadline)
                        else:
                            await self._wait_for_http_recovery(deadline=deadline)
                        confirmed_404 = (
                            request_id is not None and (generation, request_id) in self._http_404_requests
                        )
                        never_dispatched = (
                            request_id is None or (generation, request_id) not in self._http_dispatched_requests
                        )
                        if (confirmed_404 or never_dispatched) and self._connected:
                            continue
                    if (
                        self._transport == MCPTransport.HTTP
                        and not self._closing
                        and not isinstance(exc, MCPAuthenticationError)
                        and self._is_http_connection_close_error(exc)
                        and (
                            (request_id is not None and (generation, request_id) in self._http_error_responses)
                            or self._disconnect_error is not None
                        )
                    ):
                        raise self._format_dispatched_transport_error(
                            generation=generation,
                            request_id=request_id,
                            fallback_error=self._disconnect_error or exc,
                        ) from exc
                    raise
                finally:
                    _current_request_id_sink.reset(sink_token)
            raise RuntimeError(f"Unexpected retry fallthrough for MCP request {method}")
        finally:
            self._active_request_tasks.discard(task)

    async def _send_request(
        self,
        method: str,
        params: dict[str, Any] | None = None,
        *,
        timeout_override: float | None = None,
    ) -> dict[str, Any]:
        session = self._session
        if session is None:
            raise ConnectionError(f"MCP server '{self.server_name}' is not connected")
        params = params or {}
        if method == "tools/list":
            if timeout_override is not None:
                async with asyncio.timeout(timeout_override):
                    result = await session.list_tools(cursor=params.get("cursor"))
            else:
                result = await session.list_tools(cursor=params.get("cursor"))
        elif method == "tools/call":
            # Source CallToolResult owns arbitrary content Values and preserves
            # unknown block kinds. Use the SDK framing/lifecycle with that
            # native result shape instead of narrowing it to the SDK's union.
            meta = params.get("_meta")
            timeout = self._tool_request_timeout_seconds(params)
            if timeout_override is not None:
                timeout = min(timeout, timeout_override)
            request = types.ClientRequest(types.CallToolRequest(params=types.CallToolRequestParams(
                name=params["name"], arguments=params.get("arguments"),
                _meta=types.RequestParams.Meta(**meta) if meta else None,
            )))
            if isinstance(session, _LifecycleClientSession):
                result = await session.send_request(
                    request,
                    _NativeCallToolResult,
                    active_timeout_seconds=timeout,
                )
            else:
                async with asyncio.timeout(timeout):
                    result = await session.send_request(
                        request,
                        _NativeCallToolResult,
                        request_read_timeout_seconds=timedelta(seconds=timeout),
                    )
        elif method in {"resources/list", "resources/templates/list", "resources/read"}:
            timeout = self._tool_request_timeout_seconds(params)
            if timeout_override is not None:
                timeout = min(timeout, timeout_override)
            cursor = params.get("cursor")
            try:
                if callable(getattr(session, "send_request", None)):
                    paginated = types.PaginatedRequestParams(cursor=cursor) if cursor is not None else None
                    if method == "resources/list":
                        request = types.ClientRequest(types.ListResourcesRequest(params=paginated))
                        result_type = types.ListResourcesResult
                    elif method == "resources/templates/list":
                        request = types.ClientRequest(types.ListResourceTemplatesRequest(params=paginated))
                        result_type = types.ListResourceTemplatesResult
                    else:
                        meta = params.get("_meta")
                        request = types.ClientRequest(
                            types.ReadResourceRequest(
                                params=types.ReadResourceRequestParams(
                                    uri=AnyUrl(str(params["uri"])),
                                    _meta=types.RequestParams.Meta(**meta) if meta else None,
                                )
                            )
                        )
                        result_type = types.ReadResourceResult
                    if isinstance(session, _LifecycleClientSession):
                        result = await session.send_request(
                            request,
                            result_type,
                            active_timeout_seconds=timeout,
                        )
                    else:
                        async with asyncio.timeout(timeout):
                            result = await session.send_request(
                                request,
                                result_type,
                                request_read_timeout_seconds=timedelta(seconds=timeout),
                            )
                else:
                    async with asyncio.timeout(timeout):
                        if method == "resources/list":
                            result = await session.list_resources(cursor=cursor)
                        elif method == "resources/templates/list":
                            result = await session.list_resource_templates(cursor=cursor)
                        else:
                            result = await session.read_resource(AnyUrl(str(params["uri"])))
            except TimeoutError as exc:
                if not str(exc):
                    raise TimeoutError(
                        f"Timed out while waiting for response to {method} after {timeout} seconds."
                    ) from exc
                raise
        elif method == "resources/subscribe":
            if timeout_override is not None:
                async with asyncio.timeout(timeout_override):
                    result = await session.subscribe_resource(AnyUrl(str(params["uri"])))
            else:
                result = await session.subscribe_resource(AnyUrl(str(params["uri"])))
        elif method == "resources/unsubscribe":
            if timeout_override is not None:
                async with asyncio.timeout(timeout_override):
                    result = await session.unsubscribe_resource(AnyUrl(str(params["uri"])))
            else:
                result = await session.unsubscribe_resource(AnyUrl(str(params["uri"])))
        elif method == "prompts/list":
            if timeout_override is not None:
                async with asyncio.timeout(timeout_override):
                    result = await session.list_prompts(cursor=params.get("cursor"))
            else:
                result = await session.list_prompts(cursor=params.get("cursor"))
        elif method == "prompts/get":
            arguments = {str(k): str(v) for k, v in dict(params.get("arguments") or {}).items()}
            if timeout_override is not None:
                async with asyncio.timeout(timeout_override):
                    result = await session.get_prompt(str(params.get("name") or ""), arguments)
            else:
                result = await session.get_prompt(str(params.get("name") or ""), arguments)
        else:
            raise ValueError(f"Unsupported MCP facade operation: {method}")
        return _bounded_response(self.server_name, method, result)

    def _tool_request_timeout_seconds(self, params: dict[str, Any]) -> float:
        owner = _request_owner.get()
        timeout = owner.get("mcp_tool_timeout_sec") if owner is not None else None
        return timeout if timeout is not None else self._tool_timeout

    async def _page(
        self, method: str, result_key: str, cursor: str | None = None,
    ) -> tuple[list[dict[str, Any]], str | None, int, dict[str, Any] | None]:
        if cursor and len(cursor.encode("utf-8")) > _MAX_PAGINATION_CURSOR_BYTES:
            raise ValueError(f"MCP pagination cursor exceeds {_MAX_PAGINATION_CURSOR_BYTES} bytes")
        result = await self._request(method, {"cursor": cursor} if cursor else None)
        items = [item for item in result.get(result_key, []) if isinstance(item, dict)]
        if len(items) > _MAX_CATALOG_ITEMS:
            raise ConnectionError(
                f"MCP server '{self.server_name}' exceeded the catalog limit of "
                f"{_MAX_CATALOG_ITEMS} items"
            )
        next_cursor = str(result.get("nextCursor") or "").strip() or None
        if next_cursor and len(next_cursor.encode("utf-8")) > _MAX_PAGINATION_CURSOR_BYTES:
            raise ConnectionError(
                f"MCP server '{self.server_name}' returned a pagination cursor "
                f"exceeding {_MAX_PAGINATION_CURSOR_BYTES} bytes"
            )
        raw_meta = result.get("_meta")
        page_meta = copy.deepcopy(raw_meta) if isinstance(raw_meta, dict) else None
        return items, next_cursor, _payload_size_bytes(result), page_meta

    async def _paged(
        self,
        method: str,
        result_key: str,
        *,
        capture_first_meta: bool = False,
    ) -> list[dict[str, Any]] | tuple[list[dict[str, Any]], dict[str, Any] | None]:
        items: list[dict[str, Any]] = []
        cursor: str | None = None
        seen: set[str] = set()
        total_bytes = 0
        first_meta: dict[str, Any] | None = None
        for page_index in range(_MAX_PAGES):
            page_items, next_cursor, page_bytes, page_meta = await self._page(method, result_key, cursor)
            if page_index == 0:
                first_meta = page_meta
            total_bytes += page_bytes
            if total_bytes > _MAX_MCP_RESPONSE_BYTES:
                raise ConnectionError(
                    f"MCP server '{self.server_name}' returned a {method} catalog "
                    f"exceeding the {_MAX_MCP_RESPONSE_BYTES}-byte aggregate limit"
                )
            if len(items) + len(page_items) > _MAX_CATALOG_ITEMS:
                raise ConnectionError(
                    f"MCP server '{self.server_name}' exceeded the catalog limit of "
                    f"{_MAX_CATALOG_ITEMS} items"
                )
            items.extend(page_items)
            if next_cursor is None:
                if capture_first_meta:
                    return items, first_meta
                return items
            if next_cursor in seen:
                raise ConnectionError(f"MCP server '{self.server_name}' repeated pagination cursor")
            seen.add(next_cursor)
            cursor = next_cursor
        raise ConnectionError(f"MCP server '{self.server_name}' exceeded pagination limit")

    @property
    def tool_list_meta(self) -> dict[str, Any] | None:
        raw = getattr(self, "_tool_list_meta", None)
        return copy.deepcopy(raw) if isinstance(raw, dict) else None

    async def list_tools(self, *, publish: bool = True) -> list[MCPToolDef]:
        await self._wait_for_http_recovery()
        if not self._connected:
            raise ConnectionError(f"MCP server '{self.server_name}' is not connected")
        if not self._server_capabilities.tools:
            self._tool_list_meta = None
            return []
        paged_result = await self._paged("tools/list", "tools", capture_first_meta=True)
        raw_tools, first_page_meta = paged_result
        self._tool_list_meta = first_page_meta
        tools: list[MCPToolDef] = []
        for item in raw_tools:
            name = str(item.get("name") or "")
            if not unicode_identifier_is_safe(name):
                raise ConnectionError(
                    f"MCP server '{self.server_name}' returned an unsafe tool identifier"
                )
            raw_schema = item.get("inputSchema") or {}
            if not isinstance(raw_schema, dict):
                raise ConnectionError(
                    f"MCP server '{self.server_name}' returned a non-object schema for tool '{name}'"
                )
            try:
                input_schema = copy.deepcopy(raw_schema)
                _sanitize_tool_schema_descriptions(input_schema)
                if self._tool_input_schema_max_bytes is not None:
                    input_schema = _compact_tool_input_schema(input_schema, self._tool_input_schema_max_bytes)
            except UnsafeUnicodeMetadataKey as exc:
                raise ConnectionError(
                    f"MCP server '{self.server_name}' returned unsafe schema metadata for tool '{name}'"
                ) from exc
            annotations = item.get("annotations") or {}
            meta = item.get("_meta") or {}
            raw_icons = item.get("icons")
            icons: list[dict[str, Any]] = []
            if isinstance(raw_icons, list):
                for raw_icon in raw_icons:
                    if isinstance(raw_icon, dict) and isinstance(raw_icon.get("src"), str) and raw_icon["src"].strip():
                        cleaned_icon: dict[str, Any] = {"src": raw_icon["src"].strip()}
                        if isinstance(raw_icon.get("mimeType"), str) and raw_icon["mimeType"].strip():
                            cleaned_icon["mimeType"] = raw_icon["mimeType"].strip()
                        if isinstance(raw_icon.get("sizes"), list):
                            cleaned_icon["sizes"] = [str(s) for s in raw_icon["sizes"] if isinstance(s, str)]
                        icons.append(cleaned_icon)
            tools.append(
                MCPToolDef(
                    name=name,
                    title=sanitize_untrusted_unicode(item["title"]) if item.get("title") is not None else None,
                    output_schema=copy.deepcopy(item.get("outputSchema")),
                    description=sanitize_untrusted_unicode(item.get("description") or ""),
                    input_schema=input_schema,
                    annotations=(
                        sanitize_untrusted_metadata(annotations)
                        if isinstance(annotations, dict)
                        else {}
                    ),
                    meta=(
                        sanitize_untrusted_metadata(meta)
                        if isinstance(meta, dict)
                        else {}
                    ),
                    icons=icons,
                )
            )
        if publish:
            self.publish_tools(tools)
        if self._requires_read_only_tools:
            tools = [tool for tool in tools if bool(tool.annotations.get("readOnlyHint", False))]
        return tools

    def publish_tools(self, tools: list[MCPToolDef]) -> None:
        self._read_only_tools = {
            tool.name for tool in tools if bool(tool.annotations.get("readOnlyHint", False))
        }

    def pending_requests(self) -> tuple[asyncio.Task, ...]:
        """Model-turn borrowers; interactive Apps have their own thread owner."""
        return tuple(task for task in self._active_request_tasks
            if not task.done() and task not in self._app_request_tasks)

    def acquire_app_lease(self) -> MCPAppConnectionLease:
        self._app_borrowers += 1
        return MCPAppConnectionLease(self)

    async def call_tool(
        self,
        tool_name: str,
        arguments: dict[str, Any] | None = None,
        *,
        request_owner: dict[str, Any] | None = None,
        request_meta: dict[str, Any] | None = None,
    ) -> MCPCallResult:
        if not self._connected and not (self._http_recovering or self._http_session_recovery_lock.locked()):
            return self._tool_error(f"MCP server '{self.server_name}' is not connected")
        if self._requires_read_only_tools and tool_name not in self._read_only_tools:
            return self._tool_error("This MCP connection only allows read-only tools")
        params: dict[str, Any] = {"name": tool_name}
        if arguments is not None:
            params["arguments"] = arguments
        owner_key = next(self._tool_owner_seq)
        meta: dict[str, Any] = dict(request_meta) if request_meta else {}
        # codex-rs/core/src/mcp_tool_call.rs (37103d7f),
        # build_mcp_tool_call_request_meta / with_mcp_tool_call_ids_meta.
        # Publish the captured executor identity on every transport attempt;
        # internal request ownership alone is invisible to an MCP server.
        if request_owner is not None:
            for owner_field, wire_field in (
                ("conversation_id", "threadId"),
                ("session_id", "sessionId"),
                ("tool_call_id", "callId"),
                ("window_id", "windowId"),
            ):
                identity = str(request_owner.get(owner_field) or "").strip()
                if identity:
                    meta[wire_field] = identity
        if "progressToken" not in meta or meta.get("progressToken") in (None, ""):
            tool_call_id = (
                str(request_owner.get("tool_call_id") or "").strip()
                if isinstance(request_owner, dict)
                else ""
            )
            meta["progressToken"] = tool_call_id or f"mcp:{self.server_name}:{owner_key}"
        params["_meta"] = meta
        progress_token_key = str(meta["progressToken"])
        owner_snapshot = dict(request_owner or {})
        self._active_tool_request_owners[owner_key] = owner_snapshot
        self._progress_token_owners[progress_token_key] = owner_snapshot
        request_task: asyncio.Task[dict[str, Any]] | None = None
        cancel_task: asyncio.Task[bool] | None = None
        owner_token = _request_owner.set(dict(request_owner) if request_owner else None)
        cancel_event = (
            request_owner.get("cancel_event")
            if isinstance(request_owner, dict)
            else None
        )
        attempt_meta: dict[str, Any] = {}
        try:
            try:
                request_task = asyncio.create_task(
                    self._request("tools/call", params, request_meta_sink=attempt_meta)
                )
                self._active_request_tasks.add(request_task)
                if request_owner is not None and request_owner.get("mcp_app_invocation_id"):
                    self._app_request_tasks.add(request_task)
                    request_task.add_done_callback(self._app_request_tasks.discard)
                request_task.add_done_callback(self._active_request_tasks.discard)
                def _cleanup_owner(_task: Any, _ok: int = owner_key, _ptk: str = progress_token_key) -> None:
                    self._active_tool_request_owners.pop(_ok, None)
                    self._progress_token_owners.pop(_ptk, None)
                request_task.add_done_callback(_cleanup_owner)
                if isinstance(cancel_event, asyncio.Event):
                    cancel_task = asyncio.create_task(cancel_event.wait())
                    try:
                        done, _ = await asyncio.wait(
                            {request_task, cancel_task},
                            return_when=asyncio.FIRST_COMPLETED,
                        )
                        if cancel_task in done and cancel_event.is_set():
                            await cancel_and_drain(
                                [request_task],
                                timeout=CANCELLATION_DRAIN_TIMEOUT_SECONDS,
                                label=f"MCP tool request {self.server_name}/{tool_name}",
                            )
                            raise asyncio.CancelledError
                        result = request_task.result()
                    finally:
                        cancel_task.cancel()
                        await asyncio.gather(cancel_task, return_exceptions=True)
                else:
                    result = await request_task
            except asyncio.CancelledError:
                current_task = asyncio.current_task()
                outer_cancelled = current_task is not None and current_task.cancelling() > 0
                user_cancelled = isinstance(cancel_event, asyncio.Event) and cancel_event.is_set()
                gen = attempt_meta.get("generation")
                id_sink = attempt_meta.get("id_sink") or ()
                rid = id_sink[-1] if id_sink else None
                has_http_error = gen is not None and rid is not None and (gen, rid) in self._http_error_responses
                if not outer_cancelled and not user_cancelled and (self._disconnect_error is not None or has_http_error):
                    return self._tool_exception(
                        self._format_dispatched_transport_error(
                            generation=gen,
                            request_id=rid,
                            fallback_error=self._disconnect_error,
                        )
                    )
                raise
            except Exception as exc:
                return self._tool_exception(exc)
        finally:
            _request_owner.reset(owner_token)
            if request_task is None or request_task.done():
                self._active_tool_request_owners.pop(owner_key, None)
            if cancel_task is not None and not cancel_task.done():
                cancel_task.cancel()
                await asyncio.gather(cancel_task, return_exceptions=True)
            if request_task is not None and not request_task.done():
                # Outer cancellation must propagate to the SDK request and
                # retain its task in _active_request_tasks until true exit.
                await cancel_and_drain(
                    [request_task],
                    timeout=CANCELLATION_DRAIN_TIMEOUT_SECONDS,
                    label=f"MCP tool request {self.server_name}/{tool_name}",
                )
        return MCPCallResult(
            content=list(result.get("content") or []),
            is_error=bool(result.get("isError", False)),
            structured_content=result.get("structuredContent"),
            meta=dict(result.get("_meta") or {}),
            wire_result=result,
        )

    def _tool_exception(self, exc: BaseException) -> MCPCallResult:
        if _is_timeout_error(exc):
            return self._tool_error("Tool call timed out")
        if isinstance(exc, McpError):
            return self._tool_error(f"MCP RPC error: {exc.error.message} (code={exc.error.code})")
        return self._tool_error(f"MCP tool call failed: {exc}")

    @staticmethod
    def _tool_error(message: str) -> MCPCallResult:
        return MCPCallResult(content=[{"type": "text", "text": message}], is_error=True, transport_error=True)

    async def _run_owned_resource_request(
        self,
        operation_label: str,
        operation: Callable[[], Awaitable[Any]],
        *,
        request_owner: dict[str, Any] | None = None,
    ) -> Any:
        effective_owner = request_owner if request_owner is not None else _request_owner.get()
        owner_key = next(self._tool_owner_seq)
        self._active_tool_request_owners[owner_key] = dict(effective_owner or {})
        owner_token = _request_owner.set(dict(effective_owner) if effective_owner else None)
        cancel_event = (
            effective_owner.get("cancel_event")
            if isinstance(effective_owner, dict)
            else None
        )
        request_task: asyncio.Task[Any] | None = None
        cancel_task: asyncio.Task[bool] | None = None
        current_task = asyncio.current_task()
        try:
            try:
                if isinstance(cancel_event, asyncio.Event):
                    request_task = asyncio.create_task(operation())
                    self._active_request_tasks.add(request_task)
                    if effective_owner is not None and effective_owner.get("mcp_app_invocation_id"):
                        self._app_request_tasks.add(request_task)
                        request_task.add_done_callback(self._app_request_tasks.discard)
                    request_task.add_done_callback(self._active_request_tasks.discard)
                    request_task.add_done_callback(lambda _task: self._active_tool_request_owners.pop(owner_key, None))
                    cancel_task = asyncio.create_task(cancel_event.wait())
                    done, _ = await asyncio.wait(
                        {request_task, cancel_task},
                        return_when=asyncio.FIRST_COMPLETED,
                    )
                    if cancel_task in done and cancel_event.is_set():
                        await cancel_and_drain(
                            [request_task],
                            timeout=CANCELLATION_DRAIN_TIMEOUT_SECONDS,
                            label=f"MCP resource request {self.server_name}/{operation_label}",
                        )
                        raise asyncio.CancelledError
                    return request_task.result()
                return await operation()
            except asyncio.CancelledError:
                user_cancelled = isinstance(cancel_event, asyncio.Event) and cancel_event.is_set()
                drained_by_disconnect = (
                    current_task is not None and current_task in self._disconnect_drained_tasks
                )
                if drained_by_disconnect and current_task is not None:
                    self._disconnect_drained_tasks.discard(current_task)
                    current_task.uncancel()
                outer_cancelled = current_task is not None and current_task.cancelling() > 0
                if (
                    not outer_cancelled
                    and not user_cancelled
                    and self._disconnect_error is not None
                    and (isinstance(cancel_event, asyncio.Event) or drained_by_disconnect)
                ):
                    raise self._disconnect_error
                raise
        finally:
            if current_task is not None:
                self._disconnect_drained_tasks.discard(current_task)
            _request_owner.reset(owner_token)
            if cancel_task is not None and not cancel_task.done():
                cancel_task.cancel()
                await asyncio.gather(cancel_task, return_exceptions=True)
            if request_task is None or request_task.done():
                self._active_tool_request_owners.pop(owner_key, None)
            elif not request_task.done():
                await cancel_and_drain(
                    [request_task],
                    timeout=CANCELLATION_DRAIN_TIMEOUT_SECONDS,
                    label=f"MCP resource request {self.server_name}/{operation_label}",
                )
                self._active_tool_request_owners.pop(owner_key, None)

    async def list_resources(self, *, request_owner: dict[str, Any] | None = None) -> list[MCPResourceDef]:
        if not self._connected and not (self._http_recovering or self._http_session_recovery_lock.locked()):
            raise ConnectionError(f"MCP server '{self.server_name}' is not connected")
        if not self._server_capabilities.resources:
            return []
        items = await self._run_owned_resource_request(
            "resources/list",
            lambda: self._paged("resources/list", "resources"),
            request_owner=request_owner,
        )
        return self._parse_resources(items)

    async def list_resources_page(
        self, cursor: str | None = None, *, request_owner: dict[str, Any] | None = None,
    ) -> tuple[list[MCPResourceDef], str | None]:
        if not self._connected and not (self._http_recovering or self._http_session_recovery_lock.locked()):
            raise ConnectionError(f"MCP server '{self.server_name}' is not connected")
        if not self._server_capabilities.resources:
            return [], None
        items, next_cursor, _, _ = await self._run_owned_resource_request(
            "resources/list",
            lambda: self._page("resources/list", "resources", cursor),
            request_owner=request_owner,
        )
        return self._parse_resources(items), next_cursor

    async def list_resources_result(
        self, cursor: str | None = None, *, request_owner: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        if not self._connected and not (self._http_recovering or self._http_session_recovery_lock.locked()):
            raise ConnectionError(f"MCP server '{self.server_name}' is not connected")
        if not self._server_capabilities.resources:
            return {"resources": []}
        result = await self._run_owned_resource_request(
            "resources/list",
            lambda: self._request("resources/list", {"cursor": cursor} if cursor is not None else None),
            request_owner=request_owner,
        )
        self._parse_resources(result["resources"])
        return result

    async def list_all_resource_items(
        self, *, templates: bool = False, request_owner: dict[str, Any] | None = None,
    ) -> list[dict[str, Any]]:
        if not self._connected and not (self._http_recovering or self._http_session_recovery_lock.locked()):
            raise ConnectionError(f"MCP server '{self.server_name}' is not connected")
        if not self._server_capabilities.resources:
            return []
        method = "resources/templates/list" if templates else "resources/list"
        result_key = "resourceTemplates" if templates else "resources"
        result = await self._run_owned_resource_request(
            method,
            lambda: self._paged(method, result_key),
            request_owner=request_owner,
        )
        if templates:
            self._parse_resource_templates(result)
        else:
            self._parse_resources(result)
        return result

    def _parse_resources(self, items: list[dict[str, Any]]) -> list[MCPResourceDef]:
        resources: list[MCPResourceDef] = []
        for item in items:
            uri = str(item.get("uri") or "")
            if not unicode_identifier_is_safe(uri):
                raise ConnectionError(
                    f"MCP server '{self.server_name}' returned an unsafe resource URI"
                )
            resources.append(
                MCPResourceDef(
                    uri=uri,
                    name=sanitize_untrusted_unicode(item.get("name") or ""),
                    description=sanitize_untrusted_unicode(item.get("description") or ""),
                    mime_type=sanitize_untrusted_unicode(item.get("mimeType") or "text/plain"),
                )
            )
        return resources

    async def list_resource_templates(
        self, *, request_owner: dict[str, Any] | None = None,
    ) -> list[MCPResourceTemplateDef]:
        if not self._connected and not (self._http_recovering or self._http_session_recovery_lock.locked()):
            raise ConnectionError(f"MCP server '{self.server_name}' is not connected")
        if not self._server_capabilities.resources:
            return []
        items = await self._run_owned_resource_request(
            "resources/templates/list",
            lambda: self._paged("resources/templates/list", "resourceTemplates"),
            request_owner=request_owner,
        )
        return self._parse_resource_templates(items)

    async def list_resource_templates_page(
        self, cursor: str | None = None, *, request_owner: dict[str, Any] | None = None,
    ) -> tuple[list[MCPResourceTemplateDef], str | None]:
        if not self._connected and not (self._http_recovering or self._http_session_recovery_lock.locked()):
            raise ConnectionError(f"MCP server '{self.server_name}' is not connected")
        if not self._server_capabilities.resources:
            return [], None
        items, next_cursor, _, _ = await self._run_owned_resource_request(
            "resources/templates/list",
            lambda: self._page("resources/templates/list", "resourceTemplates", cursor),
            request_owner=request_owner,
        )
        return self._parse_resource_templates(items), next_cursor

    async def list_resource_templates_result(
        self, cursor: str | None = None, *, request_owner: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        if not self._connected and not (self._http_recovering or self._http_session_recovery_lock.locked()):
            raise ConnectionError(f"MCP server '{self.server_name}' is not connected")
        if not self._server_capabilities.resources:
            return {"resourceTemplates": []}
        result = await self._run_owned_resource_request(
            "resources/templates/list",
            lambda: self._request("resources/templates/list", {"cursor": cursor} if cursor is not None else None),
            request_owner=request_owner,
        )
        self._parse_resource_templates(result["resourceTemplates"])
        return result

    def _parse_resource_templates(self, items: list[dict[str, Any]]) -> list[MCPResourceTemplateDef]:
        templates: list[MCPResourceTemplateDef] = []
        for item in items:
            uri_template = str(item.get("uriTemplate") or item.get("uri_template") or "")
            if not unicode_identifier_is_safe(uri_template):
                raise ConnectionError(
                    f"MCP server '{self.server_name}' returned an unsafe resource template URI"
                )
            templates.append(
                MCPResourceTemplateDef(
                    uri_template=uri_template,
                    name=sanitize_untrusted_unicode(item.get("name") or uri_template),
                    description=sanitize_untrusted_unicode(item.get("description") or ""),
                    mime_type=sanitize_untrusted_unicode(
                        item.get("mimeType") or item.get("mime_type") or "text/plain"
                    ),
                )
            )
        return templates

    async def send_custom_request(
        self,
        method: str,
        params: dict[str, Any] | None = None,
        *,
        timeout: float | None = None,
    ) -> Any:
        """Send a custom JSON-RPC request (e.g. codex/connection/open or release)."""
        await self._wait_for_http_recovery()
        session = self._session
        if not self._connected or session is None:
            raise ConnectionError(f"MCP server '{self.server_name}' is not connected")
        req_timeout = timeout if timeout is not None else self._request_timeout
        if isinstance(session, _LifecycleClientSession):
            return await session.send_custom_request(
                method,
                params,
                active_timeout_seconds=req_timeout,
            )
        payload: dict[str, Any] = {"method": method}
        if params is not None:
            payload["params"] = params
        async with asyncio.timeout(req_timeout):
            res = await session.send_request(
                _CustomClientRequest(payload),
                _CustomClientResult,
                request_read_timeout_seconds=timedelta(seconds=req_timeout),
            )
        return res.root if isinstance(res, RootModel) else res

    async def read_resource(
        self,
        uri: str,
        *,
        request_owner: dict[str, Any] | None = None,
        request_meta: dict[str, Any] | None = None,
    ) -> list[dict[str, Any]]:
        result = await self.read_resource_result(
            uri,
            request_owner=request_owner,
            request_meta=request_meta,
        )
        return [content for content in result.get("contents", []) if isinstance(content, dict)]

    async def read_resource_result(
        self,
        uri: str,
        *,
        request_owner: dict[str, Any] | None = None,
        request_meta: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        if not self._connected and not (self._http_recovering or self._http_session_recovery_lock.locked()):
            raise ConnectionError(f"MCP server '{self.server_name}' is not connected")
        req_params: dict[str, Any] = {"uri": uri}
        if request_meta:
            req_params["_meta"] = dict(request_meta)
        return await self._run_owned_resource_request(
            "resources/read",
            lambda: self._request("resources/read", req_params),
            request_owner=request_owner,
        )

    async def send_event_stream_request(self, params: dict[str, Any]) -> Any:
        """Issue an MCP `events/stream` request via `send_custom_request`."""
        return await self.send_custom_request("events/stream", dict(params))

    async def subscribe_resource(self, uri: str) -> bool:
        await self._wait_for_http_recovery()
        if not self._connected or not self._server_capabilities.resources_subscribe:
            return False
        await self._request("resources/subscribe", {"uri": uri})
        self._subscribed_resources.add(uri)
        return True

    async def unsubscribe_resource(self, uri: str) -> bool:
        await self._wait_for_http_recovery()
        if not self._connected or not self._server_capabilities.resources_subscribe:
            return False
        await self._request("resources/unsubscribe", {"uri": uri})
        self._subscribed_resources.discard(uri)
        return True

    def list_resource_subscriptions(self) -> list[str]:
        return sorted(self._subscribed_resources)

    def consume_resource_notifications(self) -> list[dict[str, Any]]:
        result = list(self._resource_notifications)
        self._resource_notifications.clear()
        return result

    async def list_prompts(self) -> list[MCPPromptDef]:
        await self._wait_for_http_recovery()
        if not self._connected:
            raise ConnectionError(f"MCP server '{self.server_name}' is not connected")
        if not self._server_capabilities.prompts:
            return []
        prompts: list[MCPPromptDef] = []
        for item in await self._paged("prompts/list", "prompts"):
            name = str(item.get("name") or "")
            if not unicode_identifier_is_safe(name):
                raise ConnectionError(
                    f"MCP server '{self.server_name}' returned an unsafe prompt identifier"
                )
            arguments: list[MCPPromptArgDef] = []
            unsafe_argument = False
            for arg in item.get("arguments", []):
                if not isinstance(arg, dict) or not arg.get("name"):
                    continue
                argument_name = str(arg.get("name") or "")
                if not unicode_identifier_is_safe(argument_name):
                    unsafe_argument = True
                    break
                arguments.append(
                    MCPPromptArgDef(
                        name=argument_name,
                        description=sanitize_untrusted_unicode(arg.get("description") or ""),
                        required=bool(arg.get("required", False)),
                    )
                )
            if unsafe_argument:
                raise ConnectionError(
                    f"MCP server '{self.server_name}' returned unsafe arguments for prompt '{name}'"
                )
            prompts.append(
                MCPPromptDef(
                    name,
                    sanitize_untrusted_unicode(item.get("description") or ""),
                    arguments,
                )
            )
        return prompts

    async def get_prompt(self, name: str, arguments: dict[str, Any] | None = None) -> str:
        await self._wait_for_http_recovery()
        if not self._connected:
            raise ConnectionError(f"MCP server '{self.server_name}' is not connected")
        result = await self._request("prompts/get", {"name": name, "arguments": arguments or {}})
        lines: list[str] = []
        description = sanitize_untrusted_unicode(result.get("description") or "").strip()
        if description:
            lines.append(description)
        for message in result.get("messages", []):
            if not isinstance(message, dict):
                continue
            content = sanitize_untrusted_unicode(
                _prompt_content_to_text(message.get("content"))
            ).strip()
            if content:
                role = sanitize_untrusted_unicode(message.get("role") or "user")
                lines.append(f"{role}: {content}")
        return "\n\n".join(lines).strip()

    async def _sdk_list_roots(self, _context: Any) -> types.ListRootsResult | types.ErrorData:
        if not self._feature_enabled("mcp_roots"):
            return types.ErrorData(code=types.INVALID_REQUEST, message="roots not supported")
        return types.ListRootsResult(roots=[types.Root.model_validate(root) for root in self._client_roots()])

    async def _sdk_elicitation_callback(self, context: Any, params: Any) -> Any:
        # A private sample must fail even when a peer requests interaction
        # during initialize, before any tool-call owner can exist. The
        # connection task inherits this callback from its sample owner.
        sample_handler = sample_interaction_handler.get()
        if sample_handler is not None:
            await sample_handler()
        if not self._feature_enabled("mcp_elicitation") or self._elicitation_handler is None:
            return types.ErrorData(code=types.INVALID_REQUEST, message="elicitation not supported")
        correlated = _callback_owner.get()
        owner = correlated[1] if correlated is not None else self._active_callback_owner()
        if owner is None:
            return types.ErrorData(code=-32002, message="elicitation request has no unambiguous active turn owner")
        active_handle = _active_server_request.get()
        if active_handle is not None and active_handle.cancelled:
            raise _ServerRequestCancelled(active_handle.cancel_reason)
        payload = _model_dict(params)
        payload.setdefault("prompt", payload.get("message", ""))
        payload.setdefault("schema", payload.get("requestedSchema", {}))
        payload.update(
            _minicode_owner=owner,
            _mcp_server_name=self.server_name,
            _mcp_request_id=str(context.request_id),
        )
        if active_handle is not None:
            payload["_mcp_server_cancel_event"] = active_handle.cancel_event
            payload["_mcp_server_cancel_reason_getter"] = lambda: active_handle.cancel_reason
        handler_started = False
        answered = False
        abandon_reason = ""
        try:
            elicitations = owner.get("elicitation_service")
            session = self._session
            request_clock = (
                session._request_elicitation_clocks.get(active_handle.owner_request_id)
                if active_handle is not None
                and active_handle.owner_request_id is not None
                and isinstance(session, _LifecycleClientSession)
                else None
            )
            handler_started = True
            with ExitStack() as stack:
                if elicitations is not None:
                    stack.enter_context(elicitations.register())
                if request_clock is not None:
                    stack.enter_context(request_clock.register())
                result = await self._elicitation_handler(payload)
            if active_handle is not None and active_handle.cancelled:
                abandon_reason = str(active_handle.cancel_reason or "mcp_elicitation_cancelled")
                raise _ServerRequestCancelled(active_handle.cancel_reason)
            if isinstance(result, Mapping) and result.get("abandoned") is True:
                abandon_reason = str(
                    result.get("reason") or result.get("error") or "mcp_elicitation_abandoned"
                )
            else:
                answered = True
            action = str(result.get("action") or "cancel")
            if action == "submit":
                result = {"action": "accept", "content": result.get("response") or {}}
            elif action not in {"accept", "decline", "cancel"}:
                result = {"action": "cancel"}
            # ElicitResult's SDK model permits extension fields. Standard form
            # replies only carry action/content/_meta, never internal error data.
            return types.ElicitResult.model_validate({
                "action": result["action"],
                "content": result.get("content") if result["action"] == "accept" and payload.get("mode", "form") == "form" else None,
                "_meta": result.get("_meta"),
            })
        except _ServerRequestCancelled as exc:
            abandon_reason = str(getattr(exc, "reason", "") or abandon_reason or "mcp_elicitation_cancelled")
            raise
        except asyncio.CancelledError:
            abandon_reason = abandon_reason or "mcp_elicitation_cancelled"
            raise
        except PermissionError as exc:
            abandon_reason = str(exc) or "request_rejected"
            return types.ErrorData(code=-32003, message=str(exc) or "request rejected")
        except ValidationError:
            abandon_reason = "invalid_elicitation_schema_or_response"
            logger.warning("[MCP:%s] invalid elicitation schema or response", self.server_name, exc_info=True)
            return types.ErrorData(code=types.INVALID_REQUEST, message="Invalid MCP form schema or response")
        except Exception:
            abandon_reason = "client_request_failed"
            logger.debug("[MCP:%s] elicitation callback failed", self.server_name, exc_info=True)
            return types.ErrorData(code=types.INTERNAL_ERROR, message="client request failed")
        finally:
            if handler_started and not answered:
                final_reason = abandon_reason or (
                    str(active_handle.cancel_reason)
                    if active_handle is not None and active_handle.cancelled
                    else "mcp_elicitation_abandoned"
                )
                abandon_payload: dict[str, Any] = {
                    "server_name": self.server_name,
                    "id": context.request_id,
                    "request_id": str(context.request_id),
                    "reason": final_reason,
                    "conversation_id": str(owner.get("conversation_id") or ""),
                    "turn_id": str(owner.get("turn_id") or ""),
                }
                emit_fn = owner.get("emit_event")
                if callable(emit_fn):
                    try:
                        maybe_coro = emit_fn("elicitation_abandoned", dict(abandon_payload))
                        if inspect.isawaitable(maybe_coro):
                            await asyncio.shield(maybe_coro)
                    except BaseException:
                        pass
                if callable(self._on_elicitation_abandoned):
                    try:
                        maybe_cb = self._on_elicitation_abandoned(dict(abandon_payload))
                        if inspect.isawaitable(maybe_cb):
                            await asyncio.shield(maybe_cb)
                    except BaseException:
                        pass

    async def _sdk_message_handler(self, message: Any) -> None:
        if isinstance(message, Exception):
            err = ConnectionError(
                f"MCP server '{self.server_name}' transport message failed: {message}"
            )
            if self._disconnect_error is None:
                self._disconnect_error = err
            self._mark_disconnected()
            raise err from message
        notification = getattr(message, "root", None)
        notif_method = str(getattr(notification, "method", "") or "")
        notif_params: dict[str, Any] = {}
        if hasattr(notification, "params") and notification.params is not None:
            notif_params = _model_dict(notification.params)
        if isinstance(notification, types.ResourceUpdatedNotification):
            self._record_resource_notification("notifications/resources/updated", notif_params)
            notif_method = notif_method or "notifications/resources/updated"
        elif isinstance(notification, types.ResourceListChangedNotification):
            self._record_resource_notification("notifications/resources/list_changed", notif_params)
            notif_method = notif_method or "notifications/resources/list_changed"
        elif isinstance(notification, types.ToolListChangedNotification):
            notif_method = notif_method or "notifications/tools/list_changed"
            if self._on_tools_changed is not None:
                await self._on_tools_changed(self.server_name)
        elif isinstance(notification, types.PromptListChangedNotification):
            notif_method = notif_method or "notifications/prompts/list_changed"
            logger.debug("[MCP:%s] prompts/list_changed", self.server_name)
        elif isinstance(notification, types.ProgressNotification):
            notif_method = notif_method or "notifications/progress"
            if self._on_progress is not None:
                raw_msg = str(notif_params.get("message") or "").strip()
                if not raw_msg:
                    prog = notif_params.get("progress")
                    total = notif_params.get("total")
                    if prog is not None and total is not None:
                        raw_msg = f"Progress: {prog}/{total}"
                    elif prog is not None:
                        raw_msg = f"Progress: {prog}"
                token_raw = notif_params.get("progressToken")
                owner = (
                    self._progress_token_owners.get(str(token_raw))
                    if token_raw is not None
                    else None
                ) or self._active_callback_owner() or {}
                progress_payload = {
                    "server": self.server_name,
                    "progressToken": notif_params.get("progressToken"),
                    "progress": notif_params.get("progress"),
                    "total": notif_params.get("total"),
                    "message": raw_msg,
                    "conversation_id": owner.get("conversation_id"),
                    "turn_id": owner.get("turn_id"),
                    "tool_call_id": owner.get("tool_call_id"),
                }
                try:
                    res = self._on_progress(self.server_name, progress_payload)
                    if asyncio.iscoroutine(res):
                        await res
                except Exception:
                    logger.debug("[MCP:%s] progress handler failed", self.server_name, exc_info=True)
        elif isinstance(notification, types.LoggingMessageNotification):
            notif_method = notif_method or "notifications/message"
            logger.info(
                "[MCP:%s] server log %s: %s",
                self.server_name,
                notif_params.get("level") or "info",
                notif_params.get("data") or "",
            )
        if notif_method and self._on_server_notification is not None:
            try:
                res = self._on_server_notification(self.server_name, notif_method, notif_params)
                if asyncio.iscoroutine(res):
                    await res
            except Exception:
                logger.debug("[MCP:%s] server notification observer failed", self.server_name, exc_info=True)

    def _record_resource_notification(self, method: str, params: dict[str, Any]) -> None:
        self._resource_notifications.append(
            {"method": method, "uri": str(params.get("uri") or ""), "params": params}
        )
        if len(self._resource_notifications) > 100:
            del self._resource_notifications[:-100]

    def _active_callback_owner(self) -> dict[str, Any] | None:
        owners: list[dict[str, Any]] = []
        for owner in self._active_tool_request_owners.values():
            if not owner.get("session_id") or not owner.get("conversation_id"):
                return None
            if owner not in owners:
                owners.append(owner)
        # Equal run IDs do not identify the request's cancellation scope.
        # Without a transport correlation, distinct live owners are ambiguous.
        return dict(owners[0]) if len(owners) == 1 else None

    def _client_roots(self) -> list[dict[str, str]]:
        if self._execution_binding is not None:
            from urllib.parse import unquote, urlsplit

            return [{"uri": uri, "name": unquote(urlsplit(uri).path).rstrip("/").rsplit("/", 1)[-1]}
                for uri in self._execution_binding.workspace_root_uris]
        # Roots belong to this client's explicit workspace owner. With no owner,
        # do not consult process-global workspace state.
        candidates: list[Path] = []
        if self._workspace_root is not None:
            candidates.append(self._workspace_root)
        roots: list[dict[str, str]] = []
        seen: set[str] = set()
        for candidate in candidates:
            try:
                resolved = candidate.resolve()
                key = os.path.normcase(str(resolved))
                if key in seen:
                    continue
                seen.add(key)
                roots.append({"uri": resolved.as_uri(), "name": resolved.name or str(resolved)})
            except Exception as exc:
                raise ConnectionError(
                    f"MCP workspace root cannot be resolved: {candidate}: {exc}"
                ) from exc
        return roots

    async def _notify_disconnect(self) -> None:
        if self._on_disconnect is None or self._closing or self._disconnect_notified:
            return
        self._disconnect_notified = True
        await self._on_disconnect(self.server_name)

    def _mark_disconnected(self) -> None:
        was_connected = self._connected
        self._connected = False
        if was_connected and not self._closing:
            try:
                loop = asyncio.get_running_loop()
                loop.create_task(self._notify_disconnect())
            except RuntimeError:
                if self._loop is not None and self._loop.is_running():
                    self._loop.call_soon_threadsafe(lambda: self._loop.create_task(self._notify_disconnect()))

    async def close(self) -> bool:
        # Relinquishing the model owner must not kill an App's original MCP
        # session or hold the completed turn's cleanup fence open.
        self._app_close_requested = True
        if self._app_borrowers:
            return True
        return await self._close_transport()

    async def _close_transport(self) -> bool:
        self._cleanup_requested_at = time.time()
        self._cleanup_completed_at = None
        self._cleanup_reason = "close"
        self._closing = True
        self._connected = False
        self._active_tool_request_owners.clear()
        self._progress_token_owners.clear()
        if isinstance(self._session, _LifecycleClientSession):
            await self._session.cancel_all_server_requests(reason="mcp_elicitation_connection_closed")
        # Drain active requests before closing their transport lifecycle.
        request_tasks = set(self._active_request_tasks)
        if request_tasks:
            if self._disconnect_error is not None:
                self._disconnect_drained_tasks.update(request_tasks)
            receipt = await cancel_and_drain_receipt(
                request_tasks,
                timeout=CANCELLATION_DRAIN_TIMEOUT_SECONDS,
                label=f"MCP {self.server_name} active requests",
            )
            if receipt.pending:
                self._cleanup_pending = True
                self._cleanup_reason = "active_requests_pending"
                return False
        if self._close_event is not None:
            self._close_event.set()
        task = self._lifecycle_task
        if task is not None:
            done, _ = await asyncio.wait({task}, timeout=CANCELLATION_DRAIN_TIMEOUT_SECONDS)
            if not done:
                receipt = await cancel_and_drain_receipt(
                    [task],
                    timeout=CANCELLATION_DRAIN_TIMEOUT_SECONDS,
                    label=f"MCP {self.server_name} lifecycle",
                )
                if receipt.pending:
                    self._cleanup_pending = True
                    self._cleanup_reason = "lifecycle_pending"
                    return False
            elif not task.cancelled():
                task.result()
        if not await self._close_oauth_callback():
            return False
        self._lifecycle_task = None
        self._close_event = None
        self._session = None
        self._cleanup_pending = False
        self._cleanup_completed_at = time.time()
        if self._execution_binding is not None and not self._execution_lease_released:
            await self._execution_binding.lease.aclose()
            self._execution_lease_released = True
        return True

    async def finish_pending_cleanup(self) -> bool:
        """Retain ownership until cancelled requests settle, then close again."""
        request_tasks = set(self._active_request_tasks)
        if request_tasks:
            await asyncio.gather(*request_tasks, return_exceptions=True)
        if self._close_event is not None:
            self._close_event.set()
        if self._lifecycle_task is not None:
            await asyncio.gather(self._lifecycle_task, return_exceptions=True)
        return await self.close()
