"""Cross-platform JSON-RPC 2.0 transport and connection RPC gate for Codex app-server."""
from __future__ import annotations

import asyncio
from contextvars import ContextVar
from dataclasses import dataclass
import inspect
import json
import logging
import sys
import threading
import time
from typing import Any, Awaitable, BinaryIO, Callable, Protocol

from .outgoing import OutgoingClosed, OutgoingMessageQueue
from .request_serialization import REMOTE_SERIALIZATION_SCOPES, RequestSerializationClosed, RequestSerializationQueues as GlobalRequestSerializationQueues

logger = logging.getLogger(__name__)
_AFTER_RESPONSE_HOOKS: ContextVar[list[Callable[[], Awaitable[None] | None]] | None] = ContextVar(
    "_after_response_hooks",
    default=None,
)
_CURRENT_REQUEST_ID: ContextVar[str | int | None] = ContextVar(
    "_current_request_id",
    default=None,
)

_CURRENT_USER_VERIFICATION: ContextVar[tuple[Any, asyncio.Event] | None] = ContextVar(
    "_current_user_verification", default=None,
)
USER_VERIFICATION_CANCELLABLE_METHODS = frozenset({
    "userVerification/status", "userVerification/enroll", "userVerification/delete", "userVerification/verify",
})
_REQUIRED_CONTROL_PARAMS = USER_VERIFICATION_CANCELLABLE_METHODS | frozenset({
    "userVerification/cancel", "remoteControl/pairing/start", "remoteControl/pairing/status",
    "remoteControl/client/list", "remoteControl/client/revoke",
})


def current_request_id() -> str | int | None:
    """Return the active JSON-RPC request id for the currently executing handler."""
    return _CURRENT_REQUEST_ID.get()

PARSE_ERROR = -32700
INVALID_REQUEST = -32600
METHOD_NOT_FOUND = -32601
INVALID_PARAMS = -32602
INTERNAL_ERROR = -32603
OVERLOADED_ERROR_CODE = -32001

INPUT_TOO_LARGE_ERROR_CODE = "input_too_large"
MAX_USER_INPUT_TEXT_CHARS = 1 << 20

# Codex WebSocket Zstd streaming compression constants
# (`codex-rs/app-server-transport/src/websocket_compression.rs` & `remote_websocket.rs`)
WEBSOCKET_COMPRESSION_HEADER = "x-codex-app-server-compression"
WEBSOCKET_COMPRESSION_LEGACY_HEADER = "x-codex-websocket-compression"
ZSTD_STREAM_PROTOCOL = "zstd-stream-v1"
MAX_UNFRAGMENTED_MESSAGE_BYTES_HEADER = "x-codex-websocket-max-unfragmented-message-bytes"
DEFAULT_MAX_FRAME_BYTES = 16 << 20
MAX_DECOMPRESSED_MESSAGE_SIZE = 64 << 20
ZSTD_COMPRESSION_LEVEL = -7
ZSTD_WINDOW_LOG = 20

# codex-rs app-server-protocol/src/protocol/common.rs:666-701. Queue
# reads and writes share one exclusive serialization scope per thread.
_THREAD_QUEUE_METHODS = frozenset({
    "thread/queue/add", "thread/queue/list", "thread/queue/update",
    "thread/queue/delete", "thread/queue/reorder", "thread/queue/start",
})

EXPERIMENTAL_RPC_METHODS: frozenset[str] = frozenset({
    *_THREAD_QUEUE_METHODS,
    "server/diagnostics",
    "thread/sample",
    "thread/sample/cancel",
    "thread/searchOccurrences",
    "thread/increment_elicitation",
    "thread/decrement_elicitation",
    "thread/prediction/request",
    "mcpServer/event/stream/start",
    "mcpServer/event/stream/stop",
    "remoteControl/enable",
    "remoteControl/disable",
    "remoteControl/status/read",
    "remoteControl/pairing/start",
    "remoteControl/pairing/status",
    "remoteControl/client/list",
    "remoteControl/client/revoke",
    "userVerification/status",
    "userVerification/enroll",
    "userVerification/verify",
    "userVerification/delete",
    "userVerification/cancel",
})

NON_1P_CODEX_ERROR_INFO_VARIANTS: tuple[str, ...] = (
    "contextWindowExceeded",
    "sessionBudgetExceeded",
    "rateLimitExceeded",
    "serverOverloaded",
    "modelNotFound",
    "inferenceHookDenied",
    "tooManyDenials",
    "httpConnectionFailed",
    "responseStreamConnectionFailed",
    "internalServerError",
    "unauthorized",
    "badRequest",
    "threadRollbackFailed",
    "sandboxError",
    "responseStreamDisconnected",
    "responseTooManyFailedAttempts",
    "activeTurnNotSteerable",
)


class JsonRpcError(Exception):
    """Structured JSON-RPC 2.0 error returned to callers."""

    def __init__(self, code: int, message: str, data: Any = None) -> None:
        super().__init__(message)
        self.code = int(code)
        self.message = str(message)
        self.data = data

    def to_dict(self) -> dict[str, Any]:
        payload: dict[str, Any] = {"code": self.code, "message": self.message}
        if self.data is not None:
            payload["data"] = self.data
        return payload


def _turn_metadata_capability(method: str, params: dict[str, Any]) -> str | None:
    """Decode the v2 optional string maps before capability and state checks."""
    from .thread_items import invalid_type

    reason = None
    for key in ("responsesapiClientMetadata", "responsesapiClientMetadataPatch"):
        value = params.get(key)
        if value is None:
            continue
        if not isinstance(value, dict):
            raise invalid_type(value, "a map")
        for entry in value.values():
            if not isinstance(entry, str):
                raise invalid_type(entry, "a string")
        reason = reason or f"{method}.{key}"
    return reason


def server_draining_error(
    message: str = "Server is draining; retry after reconnecting",
) -> JsonRpcError:
    """Codex `error_code::server_draining_error()` (`code=-32600, data={"reason": "serverShuttingDown"}`)."""
    return JsonRpcError(INVALID_REQUEST, message, data={"reason": "serverShuttingDown"})


def overloaded_error(
    message: str = "Server is overloaded; retry later",
) -> JsonRpcError:
    """Codex `OVERLOADED_ERROR_CODE` (`-32001`)."""
    return JsonRpcError(OVERLOADED_ERROR_CODE, message)


def input_too_large_error(
    actual_chars: int,
    *,
    max_chars: int = MAX_USER_INPUT_TEXT_CHARS,
) -> JsonRpcError:
    """Codex `TurnRequestProcessor::input_too_large_error`."""
    return JsonRpcError(
        INVALID_PARAMS,
        f"Input exceeds the maximum length of {max_chars} characters.",
        data={
            "input_error_code": INPUT_TOO_LARGE_ERROR_CODE,
            "max_chars": int(max_chars),
            "actual_chars": int(actual_chars),
        },
    )


def v2_turn_error(error: dict[str, Any] | None) -> dict[str, Any] | None:
    """v2/thread_data.rs::TurnError serializes absent optional fields as null."""
    if error is None:
        return None
    return {"codexErrorInfo": None, "additionalDetails": None, "misalignment": None, **error}


def classify_codex_error_info(
    message: str = "",
    *,
    error_type: str = "",
    provider_error_type: str = "",
    error_code: str = "",
    provider_error_code: str = "",
    status_code: int | None = None,
    turn_kind: str = "",
    explicit_codex_error_info: Any = None,
) -> Any:
    """Classify an error into Codex v2 `CodexErrorInfo` (`protocol/v2/shared.rs:76-132`)."""
    if explicit_codex_error_info is not None:
        return explicit_codex_error_info

    pet = str(provider_error_type or "").strip().lower()
    et = str(error_type or "").strip().lower()
    code = str(provider_error_code or error_code or "").strip().lower()
    msg_l = str(message or "").strip().lower()
    http_status: int | None = None
    if isinstance(status_code, int) and not isinstance(status_code, bool) and 100 <= status_code <= 599:
        http_status = status_code

    # ActiveTurnNotSteerable
    if (
        et == "active_turn_not_steerable"
        or code in {"active_turn_not_steerable", "activeturnnotsteerable"}
        or turn_kind.strip().lower() in {"review", "compact"}
        and ("not steerable" in msg_l or "cannot steer" in msg_l or et == "steer")
    ):
        kind = turn_kind.strip().lower()
        if kind not in {"review", "compact"}:
            kind = "compact" if "compact" in msg_l else "review"
        return {"activeTurnNotSteerable": {"turnKind": kind}}

    # ThreadRollbackFailed
    if (
        et in {"thread_rollback_failed", "rollback"}
        or code in {"thread_rollback_failed", "threadrollbackfailed", "rollback_failed"}
    ):
        return "threadRollbackFailed"

    # InferenceHookDenied / TooManyDenials
    if (
        et in {"inference_hook_denied", "hook_denied"}
        or code in {"inference_hook_denied", "inferencehookdenied"}
    ):
        return "inferenceHookDenied"
    if (
        et in {"too_many_denials", "denials_limit"}
        or code in {"too_many_denials", "toomanydenials"}
    ):
        return "tooManyDenials"

    # ContextWindowExceeded
    if (
        pet == "prompt_too_long"
        or et in {"prompt_too_long", "context_window_exceeded"}
        or code in {"context_length_exceeded", "context_window_exceeded", "contextwindowexceeded", "prompt_too_long"}
        or "context window" in msg_l
        or "context length exceeded" in msg_l
    ):
        return "contextWindowExceeded"

    # SessionBudgetExceeded
    if (
        et in {"budget", "session_budget_exceeded"}
        or code in {"session_budget_exceeded", "sessionbudgetexceeded", "budget_exceeded"}
    ):
        return "sessionBudgetExceeded"

    # RateLimitExceeded
    if (
        pet == "rate_limit"
        or et in {"rate_limit", "rate_limit_exceeded"}
        or http_status == 429
        or "rate_limit" in code
        or code == "ratelimitexceeded"
    ):
        return "rateLimitExceeded"

    if code in {"usage_limit_exceeded", "insufficient_quota"} or "quota" in code:
        return "usageLimitExceeded"

    # ServerOverloaded
    if (
        pet == "busy"
        or et in {"overloaded", "server_overloaded"}
        or http_status in {503, 529}
        or "overloaded" in code
        or code == "serveroverloaded"
    ):
        return "serverOverloaded"

    # ModelNotFound
    if (
        pet == "model"
        or et in {"model", "model_not_found"}
        or code in {"model_not_found", "modelnotfound", "invalid_model"}
    ):
        return "modelNotFound"

    # Unauthorized
    if (
        pet == "auth"
        or et in {"auth", "unauthorized"}
        or code in {"unauthorized", "authentication_error", "invalid_api_key"}
        or http_status in {401, 403}
    ):
        return "unauthorized"

    # BadRequest
    if (
        et == "bad_request"
        or code in {"bad_request", "badrequest", "invalid_request_error"}
        or http_status == 400
    ):
        return "badRequest"

    # SandboxError
    if et in {"sandbox", "sandbox_error"} or "sandbox" in code or code == "sandboxerror":
        return "sandboxError"

    # ResponseTooManyFailedAttempts
    if (
        et in {"response_too_many_failed_attempts", "retry_exhausted", "too_many_failed_attempts"}
        or code in {"response_too_many_failed_attempts", "responsetoomanyfailedattempts", "retry_exhausted"}
    ):
        return {"responseTooManyFailedAttempts": {"httpStatusCode": http_status}}

    # ResponseStreamConnectionFailed
    if (
        et == "response_stream_connection_failed"
        or code in {"response_stream_connection_failed", "responsestreamconnectionfailed", "sse_connect_failed"}
    ):
        return {"responseStreamConnectionFailed": {"httpStatusCode": http_status}}

    # ResponseStreamDisconnected
    if (
        et == "response_stream_disconnected"
        or code in {"response_stream_disconnected", "responsestreamdisconnected"}
    ):
        return {"responseStreamDisconnected": {"httpStatusCode": http_status}}

    # HttpConnectionFailed / Network errors
    if (
        et == "http_connection_failed"
        or code in {"http_connection_failed", "httpconnectionfailed"}
    ):
        return {"httpConnectionFailed": {"httpStatusCode": http_status}}

    if pet == "network" or et in {"network", "timeout"} or "disconnect" in code or "stream" in code:
        if "connect" in code and "stream" in code:
            return {"responseStreamConnectionFailed": {"httpStatusCode": http_status}}
        if "retry" in code or "attempts" in code:
            return {"responseTooManyFailedAttempts": {"httpStatusCode": http_status}}
        if "stream" in code or "disconnect" in code or "eof" in code:
            return {"responseStreamDisconnected": {"httpStatusCode": http_status}}
        return {"httpConnectionFailed": {"httpStatusCode": http_status}}

    # InternalServerError
    if (
        et in {"internal", "internal_server_error"}
        or code in {"internal_server_error", "internalservererror", "server_error"}
        or (http_status is not None and http_status >= 500)
    ):
        return "internalServerError"

    return "other"


def negotiate_websocket_compression(
    request_headers: Any,
) -> tuple[str | None, str | None, str | None]:
    """Negotiate Codex WebSocket Zstd streaming compression from upgrade headers.

    Returns `(mode, response_header_name, response_header_value)`.
    Supports canonical Codex `x-codex-app-server-compression: zstd-stream-v1`
    and legacy/shorthand `x-codex-websocket-compression: zstd` / `zstd-stream-v1`.
    """
    if request_headers is None:
        return None, None, None
    getter = getattr(request_headers, "get", None)
    if not callable(getter):
        return None, None, None

    canonical = getter(WEBSOCKET_COMPRESSION_HEADER)
    if isinstance(canonical, str) and canonical.strip().lower() == ZSTD_STREAM_PROTOCOL:
        return "zstd", WEBSOCKET_COMPRESSION_HEADER, ZSTD_STREAM_PROTOCOL

    legacy = getter(WEBSOCKET_COMPRESSION_LEGACY_HEADER)
    if isinstance(legacy, str):
        norm = legacy.strip().lower()
        if norm in {"zstd", ZSTD_STREAM_PROTOCOL}:
            return "zstd", WEBSOCKET_COMPRESSION_LEGACY_HEADER, norm

    return None, None, None


def parse_max_unfragmented_message_bytes(
    headers: Any,
    *,
    default: int = DEFAULT_MAX_FRAME_BYTES,
) -> int:
    """Parse `x-codex-websocket-max-unfragmented-message-bytes` capped at `DEFAULT_MAX_FRAME_BYTES`."""
    cap = max(1, min(int(default), DEFAULT_MAX_FRAME_BYTES))
    if headers is None:
        return cap
    getter = getattr(headers, "get", None)
    if not callable(getter):
        return cap
    raw = getter(MAX_UNFRAGMENTED_MESSAGE_BYTES_HEADER)
    if raw is None:
        return cap
    try:
        parsed = int(str(raw).strip())
    except ValueError:
        return cap
    if parsed <= 0:
        return cap
    return min(parsed, DEFAULT_MAX_FRAME_BYTES)


class ZstdStreamEncoder:
    """Persistent connection-scoped Zstd encoder flushed with `ZSTD_e_flush` per message."""

    def __init__(
        self,
        *,
        level: int = ZSTD_COMPRESSION_LEVEL,
        window_log: int = ZSTD_WINDOW_LOG,
    ) -> None:
        import zstandard as zstd

        params = zstd.ZstdCompressionParameters.from_level(level, window_log=window_log)
        self._compressor = zstd.ZstdCompressor(compression_params=params).compressobj()
        self._flush_block = zstd.COMPRESSOBJ_FLUSH_BLOCK

    def encode(self, text: str) -> bytes:
        raw = text.encode("utf-8")
        return self._compressor.compress(raw) + self._compressor.flush(self._flush_block)


class ZstdStreamDecoder:
    """Persistent connection-scoped Zstd decoder retaining history and bounding output size."""

    def __init__(
        self,
        *,
        max_message_size: int = MAX_DECOMPRESSED_MESSAGE_SIZE,
        window_log: int = ZSTD_WINDOW_LOG,
    ) -> None:
        import zstandard as zstd

        self._decompressor = zstd.ZstdDecompressor(max_window_size=1 << window_log).decompressobj()
        self._max_message_size = max(1, int(max_message_size))

    def decode(self, payload: bytes) -> str:
        # Feed in bounded input slices so compression bombs trip max_message_size promptly.
        chunks: list[bytes] = []
        total = 0
        view = memoryview(payload)
        step = 4096
        for offset in range(0, len(view), step):
            out = self._decompressor.decompress(bytes(view[offset : offset + step]))
            if out:
                total += len(out)
                if total > self._max_message_size:
                    raise ValueError("decompressed app-server WebSocket message exceeds size limit")
                chunks.append(out)
        if not chunks and payload:
            out = self._decompressor.flush()
            if out:
                total += len(out)
                if total > self._max_message_size:
                    raise ValueError("decompressed app-server WebSocket message exceeds size limit")
                chunks.append(out)
        return b"".join(chunks).decode("utf-8")


class JsonRpcTransport(Protocol):
    async def read_message(self) -> str | None:
        """Read the next raw UTF-8 JSON message, or None on clean EOF."""

    async def write_message(self, text: str) -> None:
        """Send one raw UTF-8 JSON message."""

    async def close(self) -> None:
        """Release underlying transport handles."""


MAX_STDIO_LINE_BYTES = MAX_DECOMPRESSED_MESSAGE_SIZE


class StdioJsonRpcTransport:
    """Thread-fed NDJSON stdio transport compatible with Linux, macOS, and Windows."""

    def __init__(
        self,
        stdin: BinaryIO | None = None,
        stdout: BinaryIO | None = None,
        *,
        max_queue_size: int = 4096,
        max_line_bytes: int = MAX_STDIO_LINE_BYTES,
    ) -> None:
        self._stdin = stdin or sys.stdin.buffer
        self._stdout = stdout or sys.stdout.buffer
        self._max_queue_size = max(1, int(max_queue_size))
        self._max_line_bytes = max(1024, int(max_line_bytes))
        self._write_lock = threading.Lock()
        self._queue: asyncio.Queue[str | None] | None = None
        self._loop: asyncio.AbstractEventLoop | None = None
        self._reader_thread: threading.Thread | None = None
        self._closed = False
        self._closed_event: asyncio.Event | None = None
        self._pending_put_lock = threading.Lock()
        self._pending_put_future: Any | None = None

    def _put_blocking(self, item: str | None) -> bool:
        """Deliver one item to the asyncio queue with blocking backpressure (no silent drops)."""
        with self._pending_put_lock:
            if self._closed:
                return False
            loop = self._loop
            queue = self._queue
            if loop is None or queue is None or loop.is_closed():
                return False
            try:
                fut = asyncio.run_coroutine_threadsafe(queue.put(item), loop)
            except RuntimeError:
                return False
            self._pending_put_future = fut
        try:
            fut.result()
            return True
        except Exception:
            return False
        finally:
            with self._pending_put_lock:
                if self._pending_put_future is fut:
                    self._pending_put_future = None

    def _read_bounded_line(self) -> tuple[bytes, bool]:
        """Read one line up to `max_line_bytes`; returns `(raw_bytes, oversized)`."""
        raw = self._stdin.readline(self._max_line_bytes + 1)
        if not raw:
            return b"", False
        if len(raw) <= self._max_line_bytes or raw.endswith(b"\n"):
            return raw, len(raw) > self._max_line_bytes
        # Drain remainder of oversized line so framing stays synchronized on next message.
        while True:
            chunk = self._stdin.readline(65536)
            if not chunk or chunk.endswith(b"\n"):
                break
        return raw, True

    def _ensure_started(self) -> None:
        if self._reader_thread is not None:
            return
        self._loop = asyncio.get_running_loop()
        self._queue = asyncio.Queue(maxsize=self._max_queue_size)
        self._closed_event = asyncio.Event()
        if self._closed:
            self._closed_event.set()

        def _read_loop() -> None:
            try:
                while not self._closed:
                    raw, oversized = self._read_bounded_line()
                    if not raw:
                        break
                    if oversized:
                        logger.warning(
                            "Stdio app-server line exceeded %d bytes; dropping oversized frame",
                            self._max_line_bytes,
                        )
                        continue
                    text = raw.decode("utf-8", errors="replace").strip()
                    if not text:
                        continue
                    if not self._put_blocking(text):
                        break
            except Exception as exc:
                logger.debug("Stdio app-server reader terminated: %s", exc)
            finally:
                # Deliver EOF sentinel on natural EOF without ever blocking after close().
                if not self._closed:
                    self._put_blocking(None)

        self._reader_thread = threading.Thread(
            target=_read_loop,
            name="app-server-stdio-reader",
            daemon=True,
        )
        self._reader_thread.start()

    async def read_message(self) -> str | None:
        self._ensure_started()
        assert self._queue is not None
        assert self._closed_event is not None
        if self._closed and self._queue.empty():
            return None
        get_task = asyncio.create_task(self._queue.get())
        close_task = asyncio.create_task(self._closed_event.wait())
        try:
            done, pending = await asyncio.wait(
                {get_task, close_task},
                return_when=asyncio.FIRST_COMPLETED,
            )
            for task in pending:
                task.cancel()
            await asyncio.gather(*pending, return_exceptions=True)
            if get_task in done and not get_task.cancelled():
                return get_task.result()
            return None
        except asyncio.CancelledError:
            get_task.cancel()
            close_task.cancel()
            await asyncio.gather(get_task, close_task, return_exceptions=True)
            raise

    async def write_message(self, text: str) -> None:
        if self._closed:
            return
        encoded = (text.rstrip("\r\n") + "\n").encode("utf-8")
        with self._write_lock:
            self._stdout.write(encoded)
            self._stdout.flush()

    async def close(self) -> None:
        with self._pending_put_lock:
            self._closed = True
            fut = self._pending_put_future
            self._pending_put_future = None
        if fut is not None and not fut.done():
            fut.cancel()
        if self._closed_event is not None:
            self._closed_event.set()


class FastAPIWebSocketTransport:
    """JSON-RPC transport over a FastAPI/Starlette WebSocket."""

    def __init__(self, websocket: Any) -> None:
        self._websocket = websocket
        self._write_lock = asyncio.Lock()
        self._closed = False

    async def read_message(self) -> str | None:
        if self._closed:
            return None
        try:
            text = await self._websocket.receive_text()
            return str(text)
        except Exception:
            return None

    async def write_message(self, text: str) -> None:
        if self._closed:
            return
        async with self._write_lock:
            await self._websocket.send_text(text)

    async def close(self) -> None:
        self._closed = True


class WebSocketServerTransport:
    """JSON-RPC transport over a `websockets` server connection with optional Zstd streaming."""

    def __init__(
        self,
        connection: Any,
        *,
        compression: str | None = None,
        max_frame_bytes: int = DEFAULT_MAX_FRAME_BYTES,
        max_decompressed_bytes: int = MAX_DECOMPRESSED_MESSAGE_SIZE,
    ) -> None:
        self._connection = connection
        self._write_lock = asyncio.Lock()
        self._closed = False
        self._write_failed = False
        self._compression = compression if compression == "zstd" else None
        self._max_frame_bytes = max(1, min(int(max_frame_bytes), DEFAULT_MAX_FRAME_BYTES))
        self._encoder: ZstdStreamEncoder | None = (
            ZstdStreamEncoder() if self._compression == "zstd" else None
        )
        self._decoder: ZstdStreamDecoder | None = (
            ZstdStreamDecoder(max_message_size=max_decompressed_bytes)
            if self._compression == "zstd"
            else None
        )

    @property
    def compression(self) -> str | None:
        return self._compression

    @property
    def max_frame_bytes(self) -> int:
        return self._max_frame_bytes

    @property
    def write_failed(self) -> bool:
        return self._write_failed

    async def read_message(self) -> str | None:
        if self._closed or self._write_failed:
            return None
        try:
            frame = await self._connection.recv()
        except Exception:
            return None
        if self._decoder is not None:
            if not isinstance(frame, (bytes, bytearray, memoryview)):
                # Codex parity (remote_websocket.rs:82-85): reject text frames on Zstd connection.
                logger.warning("Rejecting uncompressed text frame on Zstd WebSocket connection")
                await self.close()
                return None
            try:
                return self._decoder.decode(bytes(frame))
            except Exception as exc:
                logger.warning("Zstd WebSocket decode failed; closing connection: %s", exc)
                await self.close()
                return None
        if isinstance(frame, bytes):
            return frame.decode("utf-8", errors="replace")
        return str(frame)

    async def write_message(self, text: str) -> None:
        if self._closed:
            return
        if self._write_failed:
            raise BrokenPipeError("WebSocket compression stream poisoned by prior write failure")
        async with self._write_lock:
            if self._closed:
                return
            if self._write_failed:
                raise BrokenPipeError("WebSocket compression stream poisoned by prior write failure")
            try:
                if self._encoder is None:
                    await self._connection.send(text)
                    return
                encoded = self._encoder.encode(text)
                if len(encoded) <= self._max_frame_bytes:
                    await self._connection.send(encoded)
                else:
                    # Send as fragmented Binary + Continuation frames (remote_websocket.rs:99-109).
                    step = self._max_frame_bytes
                    chunks = (
                        encoded[idx : idx + step]
                        for idx in range(0, len(encoded), step)
                    )
                    await self._connection.send(chunks)
            except Exception:
                # A failed write may leave the compression dictionary ahead of the peer.
                self._write_failed = True
                raise

    async def close(self) -> None:
        self._closed = True
        try:
            await self._connection.close()
        except Exception:
            pass


RequestHandler = Callable[[dict[str, Any], "JsonRpcSession"], Awaitable[Any] | Any]
NotificationHandler = Callable[[dict[str, Any], "JsonRpcSession"], Awaitable[None] | None]


@dataclass
class _ConnectionGate:
    initialize_started: bool = False
    initialized_complete: bool = False


class JsonRpcSession:
    """Bidirectional JSON-RPC 2.0 session with Codex initialize/initialized gating."""

    def __init__(
        self,
        transport: JsonRpcTransport,
        *,
        on_disconnect: Callable[[], Awaitable[None] | None] | None = None,
        max_concurrent_requests: int = 256,
        connection_origin: str | None = None,
    ) -> None:
        self._transport = transport
        self._on_disconnect = on_disconnect
        self._max_concurrent_requests = max(1, int(max_concurrent_requests))
        self._request_handlers: dict[str, RequestHandler] = {}
        self._notification_handlers: dict[str, NotificationHandler] = {}
        self._experimental_methods: set[str] = set(EXPERIMENTAL_RPC_METHODS)
        self._outgoing: OutgoingMessageQueue | None = None
        self._owns_outgoing = False
        self._request_serialization_queues: GlobalRequestSerializationQueues | None = None
        self._remote_params_validator: Callable[[str, dict[str, Any]], Any] | None = None
        self._serialized_active_tasks: set[asyncio.Task[Any]] = set()
        self._pending_outbound: dict[str | int, asyncio.Future[Any]] = {}
        self._inbound_tasks: set[asyncio.Task[None]] = set()
        self._user_verification_requests: dict[tuple[type, str | int], set[asyncio.Event]] = {}
        if connection_origin is None:
            connection_origin = "stdio" if isinstance(transport, StdioJsonRpcTransport) else "websocket" if isinstance(transport, (FastAPIWebSocketTransport, WebSocketServerTransport)) else "inProcess"
        if connection_origin not in {"stdio", "websocket", "remoteControl", "inProcess"}:
            raise ValueError("Invalid app-server connection origin")
        self._connection_origin = connection_origin
        self._gate = _ConnectionGate()
        self._counter = 0
        self._closed = False
        self.client_info: dict[str, Any] = {}
        self.capabilities: dict[str, Any] = {}
        self.experimental_api: bool = False
        self.required_human_approval: bool = False
        self.explicit_gateway_oauth: bool = False
        self.request_attestation: bool = False
        self.mcp_server_openai_form_elicitation: bool = False
        self.opt_out_notification_methods: set[str] = set()
        self.client_extensions: dict[str, Any] = {}

    def register_request(self, method: str, handler: RequestHandler) -> None:
        self._request_handlers[method] = handler

    def configure_shared_dispatch(
        self,
        queues: GlobalRequestSerializationQueues,
        outgoing: OutgoingMessageQueue,
        remote_params_validator: Callable[[str, dict[str, Any]], Any],
    ) -> None:
        if self._outgoing is not None and self._outgoing is not outgoing:
            raise RuntimeError("Session is already bound to another outgoing owner")
        self._request_serialization_queues = queues
        self._remote_params_validator = remote_params_validator
        self._outgoing = outgoing
        outgoing.bind(self, self._transport, disconnectable=isinstance(self._transport, (FastAPIWebSocketTransport, WebSocketServerTransport)), on_disconnect=self.close)

    @property
    def connection_origin(self) -> str:
        return self._connection_origin

    def user_verification_cancellation(self) -> asyncio.Event | None:
        context = _CURRENT_USER_VERIFICATION.get()
        return context[1] if context is not None and context[0] is self else None

    def cancel_user_verification_request(self, request_id: str | int) -> None:
        if type(request_id) not in {str, int}:
            return
        for cancellation in tuple(self._user_verification_requests.get((type(request_id), request_id), ())):
            cancellation.set()

    def register_notification(self, method: str, handler: NotificationHandler) -> None:
        self._notification_handlers[method] = handler

    def register_experimental_methods(self, methods: Any) -> None:
        self._experimental_methods.update(str(m) for m in methods if m)

    def configure_initialize_state(
        self,
        *,
        client_info: dict[str, Any] | None = None,
        capabilities: dict[str, Any] | None = None,
        experimental_api: bool = False,
        required_human_approval: bool = False,
        explicit_gateway_oauth: bool = False,
        request_attestation: bool = False,
        mcp_server_openai_form_elicitation: bool = False,
        opt_out_notification_methods: set[str] | list[str] | tuple[str, ...] | None = None,
        extensions: dict[str, Any] | None = None,
    ) -> None:
        if client_info is not None:
            self.client_info = dict(client_info)
        if capabilities is not None:
            self.capabilities = dict(capabilities)
        self.experimental_api = bool(experimental_api)
        self.required_human_approval = bool(required_human_approval and experimental_api)
        self.explicit_gateway_oauth = bool(explicit_gateway_oauth)
        self.request_attestation = bool(request_attestation)
        self.mcp_server_openai_form_elicitation = bool(mcp_server_openai_form_elicitation)
        self.opt_out_notification_methods = {
            str(m).strip() for m in (opt_out_notification_methods or ()) if str(m).strip()
        }
        self.client_extensions = dict(extensions) if isinstance(extensions, dict) else {}

    def mark_initialize_completed(self) -> None:
        self._gate.initialize_started = True

    def mark_initialized_notification(self) -> None:
        if self._gate.initialize_started:
            self._gate.initialized_complete = True

    def after_response(self, callback: Callable[[], Awaitable[None] | None]) -> None:
        """Schedule a callback to run immediately after the active RPC response is sent."""
        hooks = _AFTER_RESPONSE_HOOKS.get()
        if hooks is not None:
            hooks.append(callback)
        else:
            task = asyncio.create_task(self._run_after_callback(callback))
            self._inbound_tasks.add(task)
            task.add_done_callback(self._inbound_tasks.discard)

    @staticmethod
    async def _run_after_callback(callback: Callable[[], Awaitable[None] | None]) -> None:
        res = callback()
        if inspect.isawaitable(res):
            await res

    async def notify(self, method: str, params: dict[str, Any] | None = None) -> None:
        if self._closed:
            return
        if method in self.opt_out_notification_methods:
            return
        payload = {
            "jsonrpc": "2.0",
            "method": method,
            "params": params or {},
            "emittedAtMs": int(time.time() * 1000),
        }
        try:
            await self._write_payload(payload)
        except OutgoingClosed:
            return

    def next_request_id(self) -> str | int:
        """Share desktop request IDs across the service's transports."""
        if self.connection_origin != "inProcess" and self._outgoing is not None:
            return next(self._outgoing.server_request_ids)
        self._counter += 1
        return f"srv_{self._counter}" if self.connection_origin == "inProcess" else self._counter - 1

    async def send_request(
        self,
        method: str,
        params: dict[str, Any] | None = None,
        *,
        timeout: float | None = 300.0,
        request_id: str | int | None = None,
    ) -> Any:
        """Issue a bidirectional server request (e.g. approval/user input) and await client reply."""
        if self._closed:
            raise RuntimeError("JSON-RPC session is closed")
        req_id = request_id if request_id is not None else self.next_request_id()
        if req_id in self._pending_outbound:
            raise ValueError("Server request ID already pending")
        payload = {"jsonrpc": "2.0", "id": req_id, "method": method, "params": params or {}}
        if (method == "item/tool/call" and request_id is None and self._outgoing is not None
                and not self._owns_outgoing and self.connection_origin in {"websocket", "stdio"}
                and params and params.get("threadId")):
            return await self._outgoing.request_tool(
                self, req_id, params["threadId"], json.dumps(payload, ensure_ascii=False), timeout,
            )
        future: asyncio.Future[Any] = asyncio.get_running_loop().create_future()
        self._pending_outbound[req_id] = future
        try:
            await self._write_payload(payload)
            return await asyncio.wait_for(future, timeout=timeout)
        finally:
            if self._pending_outbound.get(req_id) is future:
                self._pending_outbound.pop(req_id)
            if not future.done():
                future.cancel()

    async def _write_payload(self, payload: dict[str, Any], *, wait_for_write: bool = False) -> asyncio.Future[None] | None:
        if self._outgoing is None:
            await self._transport.write_message(json.dumps(payload, ensure_ascii=False))
            return None
        permit = await self._outgoing.reserve()
        try:
            return permit.send(self, json.dumps(payload, ensure_ascii=False), wait_for_write=wait_for_write)
        finally:
            permit.release()

    @staticmethod
    def _response_payload(request_id: Any, result: Any, error: JsonRpcError | None) -> dict[str, Any]:
        payload: dict[str, Any] = {"jsonrpc": "2.0", "id": request_id}
        if error is not None:
            payload["error"] = error.to_dict()
        else:
            payload["result"] = {} if result is None else result
        return payload

    async def _send_response(
        self,
        request_id: Any,
        *,
        result: Any = None,
        error: JsonRpcError | None = None,
        wait_for_write: bool = False,
    ) -> asyncio.Future[None] | None:
        if self._closed:
            return None
        try:
            return await self._write_payload(self._response_payload(request_id, result, error), wait_for_write=wait_for_write)
        except OutgoingClosed:
            return None

    async def _send_response_checked(
        self,
        request_id: Any,
        result: Any,
        check: Callable[[], None],
        take_context: Callable[[], None],
        *,
        wait_for_write: bool = False,
    ) -> tuple[asyncio.Future[None] | None, bool]:
        if self._outgoing is None:
            self._outgoing = OutgoingMessageQueue()
            self._owns_outgoing = True
            self._outgoing.bind(self, self._transport, disconnectable=isinstance(self._transport, (FastAPIWebSocketTransport, WebSocketServerTransport)), on_disconnect=self.close)
        permit = None
        try:
            try:
                permit = await self._outgoing.reserve()
            finally:
                take_context()
            if self._closed:
                return None, False
            try:
                checked = check()
                if inspect.isawaitable(checked):
                    if inspect.iscoroutine(checked):
                        checked.close()
                    raise TypeError("Verification guard must be synchronous and nonblocking")
                error = None
            except JsonRpcError as exc:
                error = exc
            payload = self._response_payload(request_id, result, error)
            complete = permit.send(self, json.dumps(payload, ensure_ascii=False), wait_for_write=wait_for_write)
            return complete, error is None
        except OutgoingClosed:
            return None, False
        finally:
            if permit is not None:
                permit.release()

    def _resolve_outbound_response(self, message: dict[str, Any]) -> None:
        key = message.get("id")
        if type(key) not in {str, int}:
            return
        future = self._pending_outbound.pop(key, None)
        if future is None and self._outgoing is not None:
            future = self._outgoing.tool_reply(self, key)
        if future is None or future.done():
            return
        err = message.get("error")
        if isinstance(err, dict):
            future.set_exception(
                JsonRpcError(
                    int(err.get("code", INTERNAL_ERROR)),
                    str(err.get("message") or "Client returned error"),
                    err.get("data"),
                )
            )
            return
        future.set_result(message.get("result", {}))

    async def _dispatch_request(self, message: dict[str, Any]) -> None:
        req_id = message["id"]
        method = str(message.get("method") or "")
        params = message.get("params")
        if (method in _REQUIRED_CONTROL_PARAMS and not isinstance(params, dict)) or (
            method == "remoteControl/status/read" and params is not None
        ):
            await self._send_response(req_id, error=JsonRpcError(INVALID_REQUEST, f"Invalid request: {method} params do not match the protocol"))
            return
        if params is None:
            params = {}
        if not isinstance(params, dict):
            await self._send_response(
                req_id,
                error=JsonRpcError(INVALID_REQUEST if method.startswith("remoteControl/") else INVALID_PARAMS, "Invalid request: Request params must be a JSON object" if method.startswith("remoteControl/") else "Request params must be a JSON object"),
            )
            return

        if method == "initialize":
            if self._gate.initialize_started:
                await self._send_response(
                    req_id,
                    error=JsonRpcError(INVALID_REQUEST, "Already initialized"),
                )
                return
        elif method == "initialized":
            if not self._gate.initialize_started:
                await self._send_response(
                    req_id,
                    error=JsonRpcError(INVALID_REQUEST, "Not initialized"),
                )
                return
            self._gate.initialized_complete = True
            await self._send_response(req_id, result={})
            return
        elif not self._gate.initialized_complete:
            await self._send_response(
                req_id,
                error=JsonRpcError(INVALID_REQUEST, "Not initialized"),
            )
            return

        handler = self._request_handlers.get(method)
        if handler is None:
            await self._send_response(
                req_id,
                error=JsonRpcError(METHOD_NOT_FOUND, f"Method not found: {method}"),
            )
            return

        # common.rs:917–930 and v2/thread.rs:428 inspect nested options
        # after decoding typed fields, before accessing thread state.
        experimental_reason = method if method in self._experimental_methods else None
        if method in {"turn/start", "turn/steer"}:
            try:
                experimental_reason = _turn_metadata_capability(method, params) or experimental_reason
                if not self.experimental_api and params.get("additionalContext") is not None:
                    from .additional_context import decode_additional_context

                    decode_additional_context(params["additionalContext"])
                    experimental_reason = experimental_reason or f"{method}.additionalContext"
            except JsonRpcError as exc:
                await self._send_response(req_id, error=exc)
                return
        if method == "thread/start" or (not self.experimental_api and method in {
            "thread/items/list", "thread/items/read", "thread/resume",
        }):
            from .thread_items import validate_params
            from .thread_turns import validate_resume_page, validate_start_history_mode

            try:
                if method == "thread/start":
                    reason = validate_start_history_mode(params)
                    if params.get("dynamicTools") is not None:
                        from .dynamic_tools import decode_dynamic_tools

                        params = {**params, "dynamicTools": decode_dynamic_tools(params["dynamicTools"])}
                        reason = reason or "thread/start.dynamicTools"
                elif method == "thread/resume":
                    reason = validate_resume_page(params)
                else:
                    reason = validate_params(method, params)
                experimental_reason = reason or experimental_reason
            except JsonRpcError as exc:
                await self._send_response(req_id, error=exc)
                return
        if experimental_reason and not self.experimental_api:
            await self._send_response(
                req_id,
                error=JsonRpcError(
                    INVALID_REQUEST,
                    f"{experimental_reason} requires experimentalApi capability",
                ),
            )
            return

        serialization_lease = None
        scope = REMOTE_SERIALIZATION_SCOPES.get(method)
        if method in _THREAD_QUEUE_METHODS:
            thread_id = str(params.get("threadId") or "").strip()
            if thread_id:
                scope = (f"thread:{thread_id}", False)
        if self._request_serialization_queues is not None and scope is not None:
            try:
                if method in REMOTE_SERIALIZATION_SCOPES and self._remote_params_validator is not None:
                    self._remote_params_validator(method.removeprefix("remoteControl/"), params)
                key, shared_read = scope
                serialization_lease = await self._request_serialization_queues.acquire(self, key, shared_read)
            except RequestSerializationClosed:
                return
            except JsonRpcError as exc:
                await self._send_response(req_id, error=exc)
                return
            if self._closed:
                serialization_lease.release()
                return
            self._serialized_active_tasks.add(asyncio.current_task())

        def release_serialization() -> None:
            if serialization_lease is not None:
                serialization_lease.release()
                self._serialized_active_tasks.discard(asyncio.current_task())

        cancellation: asyncio.Event | None = None
        verification_key: tuple[type, str | int] | None = None
        if method in USER_VERIFICATION_CANCELLABLE_METHODS:
            if type(req_id) not in {str, int} or type(req_id) is int and not -(1 << 63) <= req_id < (1 << 63):
                await self._send_response(req_id, error=JsonRpcError(INVALID_REQUEST, "Invalid request: verification request id must be a string or integer"))
                return
            verification_key = (type(req_id), req_id)
            cancellation = asyncio.Event()
            self._user_verification_requests.setdefault(verification_key, set()).add(cancellation)

        def release_verification() -> None:
            if verification_key is not None:
                requests = self._user_verification_requests.get(verification_key)
                if requests is not None:
                    requests.discard(cancellation)
                    if not requests:
                        self._user_verification_requests.pop(verification_key, None)

        hooks: list[Callable[[], Awaitable[None] | None]] = []
        token = _AFTER_RESPONSE_HOOKS.set(hooks)
        req_id_token = _CURRENT_REQUEST_ID.set(req_id)
        verification_token = _CURRENT_USER_VERIFICATION.set((self, cancellation) if cancellation is not None else None)
        try:
            outcome = handler(params, self)
            if inspect.isawaitable(outcome):
                outcome = await outcome
            if method == "initialize":
                self.mark_initialize_completed()
            if cancellation is not None:
                from .user_verification import GuardedResponse, cancelled_error

                if isinstance(outcome, GuardedResponse):
                    result, check = outcome.payload, outcome.check
                else:
                    result = outcome

                    def check() -> None:
                        if self._closed or cancellation.is_set():
                            raise cancelled_error()

                write_complete, response_succeeded = await self._send_response_checked(req_id, result, check, release_verification, wait_for_write=bool(hooks))
            else:
                write_complete = await self._send_response(req_id, result=outcome, wait_for_write=bool(hooks))
                response_succeeded = not hooks or self._outgoing is None or write_complete is not None
            release_verification()
            release_serialization()
            if not response_succeeded:
                return
            if write_complete is not None:
                await asyncio.shield(write_complete)
            for callback in hooks:
                try:
                    await self._run_after_callback(callback)
                except Exception:
                    logger.exception("Error in after-response hook for %s", method)
        except JsonRpcError as exc:
            await self._send_response(req_id, error=exc)
        except ValueError as exc:
            await self._send_response(req_id, error=JsonRpcError(INVALID_PARAMS, str(exc)))
        except Exception as exc:
            logger.exception("Unhandled error executing app-server method %s", method)
            await self._send_response(req_id, error=JsonRpcError(INTERNAL_ERROR, str(exc)))
        finally:
            release_serialization()
            release_verification()
            _CURRENT_USER_VERIFICATION.reset(verification_token)
            _CURRENT_REQUEST_ID.reset(req_id_token)
            _AFTER_RESPONSE_HOOKS.reset(token)

    async def _dispatch_notification(self, message: dict[str, Any]) -> None:
        method = str(message.get("method") or "")
        params = message.get("params") or {}
        if not isinstance(params, dict):
            return
        if method == "initialized":
            self.mark_initialized_notification()
        handler = self._notification_handlers.get(method)
        if handler is None:
            return
        try:
            outcome = handler(params, self)
            if inspect.isawaitable(outcome):
                await outcome
        except Exception:
            logger.exception("Error handling notification %s", method)

    async def serve_forever(self) -> None:
        """Process inbound JSON-RPC messages until EOF or close."""
        try:
            while not self._closed:
                raw = await self._transport.read_message()
                if raw is None:
                    break
                try:
                    message = json.loads(raw)
                except ValueError:
                    await self._send_response(
                        None,
                        error=JsonRpcError(PARSE_ERROR, "Invalid JSON payload"),
                    )
                    continue
                if not isinstance(message, dict):
                    await self._send_response(
                        None,
                        error=JsonRpcError(INVALID_REQUEST, "JSON-RPC message must be an object"),
                    )
                    continue
                if "id" in message and "method" not in message:
                    self._resolve_outbound_response(message)
                    continue
                if "id" in message and "method" in message:
                    if len(self._inbound_tasks) >= self._max_concurrent_requests:
                        await self._send_response(
                            message["id"],
                            error=overloaded_error(
                                f"Server request queue overloaded ({self._max_concurrent_requests} in flight); retry later"
                            ),
                        )
                        continue
                    task = asyncio.create_task(self._dispatch_request(message))
                    self._inbound_tasks.add(task)
                    task.add_done_callback(self._inbound_tasks.discard)
                    continue
                if "method" in message:
                    task = asyncio.create_task(self._dispatch_notification(message))
                    self._inbound_tasks.add(task)
                    task.add_done_callback(self._inbound_tasks.discard)
                    continue
                await self._send_response(
                    None,
                    error=JsonRpcError(INVALID_REQUEST, "Invalid JSON-RPC request"),
                )
        finally:
            await self.close()

    async def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        if self._request_serialization_queues is not None:
            self._request_serialization_queues.discard_connection(self)
        if self._outgoing is not None:
            await self._outgoing.detach_and_drain(self)
        for requests in self._user_verification_requests.values():
            for cancellation in requests:
                cancellation.set()
        self._user_verification_requests.clear()
        for fut in list(self._pending_outbound.values()):
            if not fut.done():
                fut.set_exception(JsonRpcError(INTERNAL_ERROR, "Session closed"))
        self._pending_outbound.clear()
        for task in list(self._inbound_tasks):
            if not task.done() and task not in self._serialized_active_tasks:
                task.cancel()
        if self._inbound_tasks:
            await asyncio.gather(*self._inbound_tasks, return_exceptions=True)
        if self._on_disconnect is not None:
            res = self._on_disconnect()
            if inspect.isawaitable(res):
                await res
        await self._transport.close()
        if self._owns_outgoing and self._outgoing is not None:
            await self._outgoing.aclose()
