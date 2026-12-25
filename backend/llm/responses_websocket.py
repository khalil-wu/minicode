"""Responses WebSocket connections leased to individual provider requests.

One idle connection is retained per loaded thread. Concurrent requests own separate
connections; only the request parser can publish a successful replay baseline.
"""
from __future__ import annotations

import asyncio
import json
from collections.abc import Callable, Mapping
from contextlib import AbstractContextManager, ExitStack
from dataclasses import dataclass, field
from types import SimpleNamespace
from typing import Any, AsyncIterator

import httpx
from websockets.asyncio.client import ClientConnection, connect
from websockets.exceptions import ConnectionClosed
from websockets.protocol import State


WEBSOCKET_BETA = "responses_websockets=2026-02-06"
TURN_STATE_HEADER = "x-codex-turn-state"
# Codex uses tungstenite's default WebSocketConfig limits: a 64 MiB message
# and a 16 MiB frame, including when one message is fragmented.
RESPONSES_WEBSOCKET_MAX_MESSAGE_BYTES = 64 << 20
RESPONSES_WEBSOCKET_MAX_FRAME_BYTES = 16 << 20
Owner = tuple[str, str, str, str]
SteerWake = Callable[[], AbstractContextManager[asyncio.Event | None]]


def _interrupt_frame(response_id: str, mode: str) -> str:
    return json.dumps({"type": "response.interrupt", "response_id": response_id, "mode": mode},
                      ensure_ascii=False, separators=(",", ":"))


def thread_owner(owner):
    return (owner[0], owner[1], owner[3]) if owner is not None else None


def responses_turn_state_from_headers(headers: Any) -> str:
    """Read Codex's case-insensitive string/first-array-value header contract."""
    if isinstance(headers, SimpleNamespace):
        headers = vars(headers)
    if not isinstance(headers, Mapping):
        return ""
    for name, value in headers.items():
        if name.lower() == TURN_STATE_HEADER:
            while isinstance(value, list):
                value = value[0] if value else None
            return value.strip() if isinstance(value, str) else ""
    return ""


def _replay_item(item: Any) -> Any:
    """Compare the message representation MiniCode actually sends on replay.

    Responses message IDs/status and output-text annotations aren't replayed
    by LLMMessage. Opaque reasoning and tool arguments retain exact equality.
    Unrecognized output types remain unmatched rather than being discarded.
    """
    if not isinstance(item, dict):
        return item
    if item.get("type") == "message" or item.get("role") == "assistant":
        content = item.get("content")
        if isinstance(content, list) and all(
            isinstance(part, dict) and part.get("type") == "output_text" and isinstance(part.get("text"), str)
            for part in content
        ):
            content = "".join(part["text"] for part in content)
        if isinstance(content, str):
            result = {"role": item.get("role", "assistant"), "content": content}
            if item.get("phase"):
                result["phase"] = item["phase"]
            return result
    if item.get("type") == "reasoning" and item.get("summary") == []:
        return {key: value for key, value in item.items() if key != "summary"}
    return item


def _request_properties(payload: dict[str, Any]) -> dict[str, Any]:
    # These metadata fields describe the current request, not model context.
    return {key: value for key, value in payload.items()
            if key not in {"input", "client_metadata", "metadata", "generate"}}


@dataclass
class _Connection:
    socket: ClientConnection
    identity: tuple[Any, ...]
    owner: Owner | None = None
    properties: dict[str, Any] = field(default_factory=dict)
    baseline: list[dict[str, Any]] = field(default_factory=list)
    response_id: str = ""
    turn_state: str = ""
    last_request_warmup: bool = False
    retired_response_ids: set[str] = field(default_factory=set)


@dataclass(eq=False, repr=False)
class ResponsesWebSocketSession:
    """Only idle sockets and the HTTP fallback decision survive a turn."""

    owner: tuple[Any, ...] = ()
    idle: dict[tuple[str, ...], _Connection] = field(default_factory=dict)
    unavailable_status: int | None = None
    fallback_to_http: bool = False
    startup_prewarm_attempted: bool = False
    closed: bool = False

    async def aclose(self) -> None:
        self.closed = True
        idle = tuple(self.idle.values())
        self.idle.clear()
        await asyncio.gather(*(connection.socket.close() for connection in idle))


class ResponsesWebSocketPool:
    def __init__(self, *, policy=None) -> None:
        from backend.application_network import application_network_policy
        self.policy = policy if policy is not None else application_network_policy()
        self.session = ResponsesWebSocketSession()
        self._owns_session = True
        self.active: set[ResponsesWebSocketRequest] = set()

    def bind_session(self, session: ResponsesWebSocketSession) -> None:
        if self.closed or self.active or self.idle or self.http_only or not self._owns_session:
            raise RuntimeError("Responses session must be bound before the first request")
        self.session = session
        self._owns_session = False

    @property
    def idle(self) -> dict[tuple[str, ...], _Connection]:
        return self.session.idle

    @property
    def closed(self) -> bool:
        return self.session.closed

    @property
    def unavailable_status(self) -> int | None:
        return self.session.unavailable_status

    @property
    def fallback_to_http(self) -> bool:
        return self.session.fallback_to_http

    @property
    def http_only(self) -> bool:
        return self.fallback_to_http or self.unavailable_status is not None

    def request(self, owner: Owner | None, *, local_compaction: bool = False) -> ResponsesWebSocketRequest:
        if self.closed:
            raise RuntimeError("Responses WebSocket adapter is closed")
        request = ResponsesWebSocketRequest(self, owner, local_compaction=local_compaction)
        self.active.add(request)
        return request

    async def aclose(self) -> None:
        session, self.session = self.session, ResponsesWebSocketSession(closed=True)
        closing = [request.aclose() for request in tuple(self.active)]
        if self._owns_session:
            closing.append(session.aclose())
        await asyncio.gather(*closing)

    async def close_thread(self, thread_id):
        idle = [self.idle.pop(key) for key in tuple(self.idle) if key[1] == thread_id]
        active = [request for request in self.active if request.owner is not None and request.owner[1] == thread_id]
        for request in active:
            request.accepted = False
        await asyncio.gather(*(connection.socket.close() for connection in idle),
            *(request.aclose() for request in active))


class ResponsesWebSocketRequest:
    def __init__(self, pool: ResponsesWebSocketPool, owner: Owner | None, *, local_compaction: bool = False) -> None:
        self.pool = pool
        self.owner = owner
        # compact.rs creates a fresh turn session over the foreground thread's
        # cached socket. Keep its own routing owner even for inline compaction.
        self.thread_key = (owner[0], owner[1], "user") if local_compaction and owner else thread_owner(owner)
        self.connection: _Connection | None = None
        self.closed = False
        self.accepted = False
        self.payload: dict[str, Any] = {}
        self.response: dict[str, Any] | None = None
        self.active_response_id: str | None = None
        self.close_code: int | None = None
        self.interrupt_on_cancel: bool = True
        self.drain_sent = False
        self._interrupt_attempted = False
        self._interrupt_reusable = False
        self._interrupted_response: dict[str, Any] | None = None
        self.info: dict[str, Any] = {"mode": "websocket", "incremental": False, "connection_reused": False}

    def matches_completed_items(self, items: list[dict[str, Any]]) -> bool:
        """Only matching terminal and streamed items certify a replay baseline."""
        return bool(items and self.response and self.response.get("status", "completed") == "completed"
                    and self.response.get("output") == items)

    @property
    def disconnect_reason(self) -> str | None:
        if self.close_code is None:
            return None
        if self.close_code == 1006:
            return "WebSocket protocol error: Connection reset without closing handshake"
        return "websocket closed by server before response.completed"

    async def interrupt(
        self,
        *,
        mode: str = "discard_partial_items",
        ack_timeout: float = 1.0,
    ) -> bool:
        """Send Codex ``response.interrupt`` and drain both matching ACK and terminal completion.

        Matches Codex `responses_websocket.rs:920-1031`: a cancelled socket is
        reusable only when BOTH a matching ``response.interrupt.accepted`` AND
        the interrupted response's terminal completion arrive (in either order).
        Wrong/missing response IDs, rejected interrupts, stream errors, or
        timeouts retire the socket so stale events never leak to the next request.
        """
        if self._interrupt_attempted:
            return self._interrupt_reusable
        self._interrupt_attempted = True
        self._interrupt_reusable = False
        connection = self.connection
        response_id = self.active_response_id
        if (
            not self.interrupt_on_cancel
            or connection is None
            or not response_id
            or connection.socket.state != State.OPEN
        ):
            return False
        connection.retired_response_ids.add(response_id)
        payload = _interrupt_frame(response_id, mode)
        awaiting_ack = True
        completion_drained = False
        try:
            await asyncio.wait_for(connection.socket.send(payload), timeout=ack_timeout)
            deadline = asyncio.get_running_loop().time() + ack_timeout
            while awaiting_ack or not completion_drained:
                remaining = deadline - asyncio.get_running_loop().time()
                if remaining <= 0:
                    return False
                raw = await asyncio.wait_for(connection.socket.recv(), timeout=remaining)
                if isinstance(raw, bytes):
                    return False
                event = json.loads(raw)
                if not isinstance(event, dict):
                    return False
                ev_type = str(event.get("type") or "")
                if ev_type in {"response.interrupt.accepted", "response.interrupt.failed"}:
                    ack_id = event.get("response_id")
                    if (
                        not awaiting_ack
                        or not isinstance(ack_id, str)
                        or ack_id.strip() != response_id
                    ):
                        return False
                    if ev_type == "response.interrupt.failed":
                        return False
                    awaiting_ack = False
                    continue
                if ev_type in {"error", "response.error", "response.failed"}:
                    return False
                if ev_type in {"response.completed", "response.incomplete"}:
                    if completion_drained:
                        return False
                    resp_obj = event.get("response")
                    if not isinstance(resp_obj, dict):
                        return False
                    term_id = resp_obj.get("id")
                    if (
                        isinstance(term_id, str)
                        and term_id.strip()
                        and term_id.strip() != response_id
                    ):
                        return False
                    if ev_type == "response.incomplete":
                        details = resp_obj.get("incomplete_details")
                        reason = (
                            str(details.get("reason") or "").strip().lower()
                            if isinstance(details, dict)
                            else ""
                        )
                        if reason and reason != "interrupted":
                            return False
                    self._interrupted_response = resp_obj
                    completion_drained = True
                    continue
                resp_obj = event.get("response")
                if isinstance(resp_obj, dict):
                    ev_rid = resp_obj.get("id")
                    if (
                        isinstance(ev_rid, str)
                        and ev_rid.strip()
                        and ev_rid.strip() != response_id
                    ):
                        return False
            self._interrupt_reusable = True
            self.info["interrupted_reusable"] = True
            return True
        except (TimeoutError, ConnectionClosed, OSError, ValueError, RuntimeError):
            return False

    async def connect(self, *, url, headers, proxy, on_handshake, proxy_resolver=None, open_timeout: float | None = None):
        from backend.application_network import application_websocket_connect
        self.pool.policy.acquire(url).check()
        if proxy_resolver is not None:
            proxy = proxy_resolver(url)
        # Source keeps the completed websocket on the thread between turns.
        # Turn metadata travels on response.create; routing/auth headers still
        # invalidate the transport. The sticky token belongs to one turn only.
        owner_key = self.thread_key
        # The compatibility window header is also sent with response.create.
        # Only exclude window numbers belonging to this exact thread.
        window = headers.get("x-codex-window-id")
        thread, _, number = window.rpartition(":") if isinstance(window, str) else ("", "", "")
        thread_window = bool(self.owner and thread and thread == self.owner[1] == headers.get("thread-id")
                             and number.isascii() and number.isdecimal())
        identity = (owner_key, url, proxy, tuple(sorted(
            (key, value) for key, value in headers.items()
            if key.lower() not in {
                TURN_STATE_HEADER,
                "x-codex-turn-metadata",
                "x-minicode-turn-metadata",
                "traceparent",
                "tracestate",
            } and not (thread_window and key == "x-codex-window-id")
        )))
        connection = self.pool.idle.pop(owner_key, None)
        # No suspension occurs while taking the idle connection. A second
        # request therefore opens its own socket instead of sharing recv().
        if connection is not None and (
            self.owner is None or connection.identity != identity or connection.socket.state != State.OPEN
        ):
            self.connection = connection
            await connection.socket.close()
            self.connection = None
            connection = None
        self.info["connection_reused"] = connection is not None
        if connection is None:
            effective_open_timeout = (
                float(open_timeout) if open_timeout is not None and open_timeout > 0 else 10
            )
            socket = await application_websocket_connect(url, connect, policy=self.pool.policy,
                proxy_resolver=proxy_resolver if proxy_resolver is not None else lambda _url: proxy,
                additional_headers=headers,
                max_size=(RESPONSES_WEBSOCKET_MAX_MESSAGE_BYTES, RESPONSES_WEBSOCKET_MAX_FRAME_BYTES),
                max_queue=1, open_timeout=effective_open_timeout, close_timeout=1,
            )
            if self.closed or self.pool.closed:
                await socket.close()
                raise RuntimeError("Responses WebSocket request was closed during connection setup")
            connection = _Connection(socket, identity, owner=self.owner)
        if connection.owner != self.owner:
            connection.owner = self.owner
            # Startup hands the prepared session to its first regular turn.
            # Only a completed generation starts a fresh turn-state domain.
            if connection.response_id and not connection.last_request_warmup:
                connection.turn_state = ""
        # The token received from the previous handshake belongs on this
        # request. A token learned from the current handshake starts with the
        # next request, matching the upstream turn-state contract.
        request_turn_state = connection.turn_state or responses_turn_state_from_headers(headers)
        self.connection = connection
        handshake_headers = (
            {TURN_STATE_HEADER: connection.turn_state}
            if self.info["connection_reused"] and connection.turn_state
            else {} if self.info["connection_reused"]
            else dict(connection.socket.response.headers)
        )
        turn_state = request_turn_state or responses_turn_state_from_headers(handshake_headers)
        if turn_state:
            connection.turn_state = turn_state
            self.info["turn_state_present"] = True
        await on_handshake(connection.socket.response.status_code, handshake_headers)
        return connection, request_turn_state

    async def preconnect(self, **options):
        connection, _ = await self.connect(**options)
        self.connection = None
        self.closed = True
        self.pool.active.discard(self)
        key = self.thread_key
        if self.pool.closed or key in self.pool.idle:
            await connection.socket.close()
        else:
            # A viewed thread without a real request has no loaded core to
            # retire it. Keep only its latest speculative empty connection.
            retired = [self.pool.idle.pop(other) for other in tuple(self.pool.idle)
                if not self.pool.idle[other].response_id]
            self.pool.idle[key] = connection
            await asyncio.gather(*(item.socket.close() for item in retired))

    async def _recv_while_steerable(self, socket: ClientConnection, steer: asyncio.Task[bool]) -> str | bytes:
        """Codex responses_websocket.rs:1100–1146,1196–1224. Drain uses the
        ordinary event reader through completion and never waits for an ACK.
        """
        reader = asyncio.create_task(socket.recv())
        try:
            if not steer.done():
                await asyncio.wait((reader, steer), return_when=asyncio.FIRST_COMPLETED)
            if steer.done() and not reader.done() and self.active_response_id:
                self._interrupt_attempted = True
                await socket.send(_interrupt_frame(self.active_response_id, "discard_partial_items"))
                self.drain_sent = True
            return await reader
        finally:
            if not reader.done():
                reader.cancel()
                await asyncio.gather(reader, return_exceptions=True)

    async def events(
        self, payload: dict[str, Any], *, url: str, headers: dict[str, str],
        proxy: str | None, wire_payload_sink: dict[str, Any] | None,
        on_handshake: Any,
        proxy_resolver=None,
        open_timeout: float | None = None,
        interrupt_on_cancel: bool = True,
        steer_wake: SteerWake | None = None,
    ) -> AsyncIterator[dict[str, Any]]:
        self.interrupt_on_cancel = bool(interrupt_on_cancel)
        connection, request_turn_state = await self.connect(url=url, headers=headers, proxy=proxy,
            on_handshake=on_handshake, proxy_resolver=proxy_resolver, open_timeout=open_timeout)
        self.payload = payload
        inputs = payload.get("input", [])
        comparable = [_replay_item(item) for item in inputs]
        baseline = connection.baseline
        incremental = bool(
            connection.response_id
            and "previous_response_id" not in payload and "conversation" not in payload
            and connection.properties == _request_properties(payload)
            and len(comparable) >= len(baseline)
            and comparable[:len(baseline)] == baseline
        )
        wire = {**payload, "type": "response.create"}
        if request_turn_state:
            client_metadata = dict(wire.get("client_metadata") or {})
            client_metadata[TURN_STATE_HEADER] = request_turn_state
            wire["client_metadata"] = client_metadata
        if incremental:
            wire["previous_response_id"] = connection.response_id
            wire["input"] = inputs[len(baseline):]
        encoded = json.dumps(wire, ensure_ascii=False, separators=(",", ":"))
        self.info.update({
            "incremental": incremental, "input_items_logical_len": len(inputs),
            "input_items_sent_len": len(wire.get("input", [])),
            "request_json_bytes": len(encoded.encode("utf-8")),
        })
        if wire_payload_sink is not None:
            wire_payload_sink.clear()
            wire_payload_sink.update(wire)
        steer_stack = ExitStack()
        steer: asyncio.Task[bool] | None = None
        try:
            await connection.socket.send(encoded)
            while True:
                if steer is not None and not self._interrupt_attempted:
                    raw = await self._recv_while_steerable(connection.socket, steer)
                else:
                    raw = await connection.socket.recv()
                event = json.loads(raw)
                if not isinstance(event, dict):
                    raise ValueError("provider_error_type=protocol: Responses WebSocket event must be an object")
                event_type = event.get("type", "")
                if event_type == "response.metadata" and not connection.turn_state:
                    turn_state = responses_turn_state_from_headers(event.get("headers"))
                    if turn_state:
                        connection.turn_state = turn_state
                        self.info["turn_state_present"] = True
                response = event.get("response")
                event_response_id = ""
                if isinstance(response, dict):
                    rid = response.get("id")
                    if isinstance(rid, str) and rid.strip():
                        event_response_id = rid.strip()
                if event_response_id:
                    if event_response_id in connection.retired_response_ids:
                        raise httpx.ReadError(
                            "Responses WebSocket received stale event from a retired response; reopening connection"
                        )
                    if event_type in {"response.created", "response.in_progress"}:
                        if self.active_response_id is None:
                            self.active_response_id = event_response_id
                        elif self.active_response_id != event_response_id:
                            raise httpx.ReadError(
                                "Responses WebSocket received mismatched response_id; reopening connection"
                            )
                    elif (
                        self.active_response_id is not None
                        and event_response_id != self.active_response_id
                    ):
                        raise httpx.ReadError(
                            "Responses WebSocket terminal event response_id mismatch; reopening connection"
                        )
                if event_type == "response.created" and event_response_id and steer_wake is not None:
                    # A steer arriving before Created stays queued until the
                    # response ID is known. Prewarm and non-Lite skip this.
                    wake = steer_stack.enter_context(steer_wake())
                    steer_wake = None
                    if wake is not None:
                        steer = asyncio.create_task(wake.wait())
                error = event.get("error") or (response.get("error") if isinstance(response, dict) else None) or event
                error_code = str(error.get("code") or "").strip().lower() if isinstance(error, dict) else ""
                if (event_type in {"error", "response.error", "response.failed"}
                        and error_code == "websocket_connection_limit_reached"):
                    # OpenAI Responses WS 60-minute single-connection lifetime cap:
                    # drop this socket and raise a retryable ReadError so the caller
                    # transparently opens a fresh WebSocket and continues the session.
                    raise httpx.ReadError(
                        "Responses websocket connection limit reached (60 minutes). "
                        "Create a new websocket connection to continue."
                    )
                if (incremental and event_type in {"error", "response.error", "response.failed"}
                        and error_code in {"previous_response_not_found", "previous_response_id_not_found"}):
                    # The server rejected this continuation. Clearing this
                    # lease lets the harness's existing retry use full input.
                    raise httpx.ReadError("Responses WebSocket connection lost continuation state; retry with full context")
                if event_type == "response.completed":
                    self.response = event.get("response")
                if event_type in {"response.completed", "response.incomplete", "response.failed"}:
                    terminal_rid = event_response_id or self.active_response_id
                    if terminal_rid:
                        connection.retired_response_ids.add(terminal_rid)
                yield event
                if event_type in {"response.completed", "response.incomplete", "response.failed", "error", "response.error"}:
                    break
        except asyncio.CancelledError:
            if self.active_response_id:
                connection.retired_response_ids.add(self.active_response_id)
            if self.interrupt_on_cancel and self.active_response_id and connection.socket.state == State.OPEN:
                try:
                    await asyncio.shield(self.interrupt())
                except BaseException:
                    pass
            raise
        except ConnectionClosed as exc:
            self.close_code = exc.rcvd.code if exc.rcvd is not None else 1006
            failure = f"Responses WebSocket connection closed before request completion (WebSocket code {self.close_code})"
        else:
            return
        finally:
            steer_stack.close()
            if steer is not None:
                steer.cancel()
                await asyncio.gather(steer, return_exceptions=True)
        # Translate at the transport boundary. Generic provider-error parsing
        # must not interpret the deprecated WebSocket .code as an API code.
        raise httpx.ReadError(failure)

    async def aclose(self) -> None:
        if self.closed:
            return
        self.closed = True
        self.pool.active.discard(self)
        connection, self.connection = self.connection, None
        if connection is None:
            return
        if (self.accepted and self.owner is not None and not self.pool.closed
                and self.response and isinstance(self.response.get("id"), str)
                and self.response["id"] and connection.socket.state == State.OPEN):
            connection.properties = _request_properties(self.payload)
            connection.baseline = [_replay_item(item) for item in
                                   [*self.payload.get("input", []), *self.response.get("output", [])]]
            connection.response_id = self.response["id"]
            connection.last_request_warmup = self.payload.get("generate") is False
            key = self.thread_key
            previous = self.pool.idle.get(key)
            self.pool.idle[key] = connection
            if previous is not None:
                await previous.socket.close()
        elif (self._interrupt_reusable and self.owner is not None and not self.pool.closed
                and connection.socket.state == State.OPEN):
            # Server accepted response.interrupt (discard_partial_items) AND the
            # old response's terminal completion was fully drained: preserve the
            # clean socket unless a newer request already populated idle.
            key = self.thread_key
            if key in self.pool.idle:
                await connection.socket.close()
            else:
                self.pool.idle[key] = connection
        else:
            await connection.socket.close()
