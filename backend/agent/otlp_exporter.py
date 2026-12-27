"""Opt-in OTLP/HTTP JSON trace and metrics exporter using existing httpx client."""

from __future__ import annotations

import asyncio
import atexit
from collections.abc import Callable, Coroutine, Mapping, Sequence
from dataclasses import dataclass, field
import hashlib
import logging
import math
import os
import threading
import time
from typing import Any, Literal
from urllib.parse import unquote
import weakref

import httpx

logger = logging.getLogger("backend.agent.otlp_exporter")

_BACKGROUND_TASKS: set[Any] = set()
_MAX_BACKGROUND_TASKS = 64
_LOOP_LOCK = threading.Lock()
_MAIN_LOOP_REF: weakref.ReferenceType[asyncio.AbstractEventLoop] | None = None
_BG_LOOP: asyncio.AbstractEventLoop | None = None
_BG_THREAD: threading.Thread | None = None


def register_otlp_event_loop(loop: asyncio.AbstractEventLoop | None = None) -> None:
    """Capture an active asyncio event loop so worker threads can schedule OTLP exports."""
    global _MAIN_LOOP_REF
    target = loop
    if target is None:
        try:
            target = asyncio.get_running_loop()
        except RuntimeError:
            return
    with _LOOP_LOCK:
        _MAIN_LOOP_REF = weakref.ref(target)


def _ensure_otlp_background_loop() -> asyncio.AbstractEventLoop | None:
    global _BG_LOOP, _BG_THREAD
    with _LOOP_LOCK:
        if _BG_LOOP is not None and not _BG_LOOP.is_closed():
            return _BG_LOOP
        loop = asyncio.new_event_loop()
        ready = threading.Event()
        aborted = threading.Event()

        def _runner() -> None:
            asyncio.set_event_loop(loop)
            ready.set()
            try:
                if not aborted.is_set():
                    loop.run_forever()
            finally:
                try:
                    pending = asyncio.all_tasks(loop)
                    for task in pending:
                        task.cancel()
                    if pending:
                        loop.run_until_complete(
                            asyncio.gather(*pending, return_exceptions=True)
                        )
                    loop.run_until_complete(loop.shutdown_asyncgens())
                except Exception:
                    pass
                finally:
                    asyncio.set_event_loop(None)
                    if not loop.is_closed():
                        loop.close()

        thread = threading.Thread(target=_runner, name="minicode-otlp-exporter", daemon=True)
        thread.start()
        if not ready.wait(timeout=2.0):
            aborted.set()
            return None
        _BG_LOOP = loop
        _BG_THREAD = thread
        return loop


def _shutdown_otlp_background_loop() -> None:
    global _BG_LOOP, _BG_THREAD
    with _LOOP_LOCK:
        loop = _BG_LOOP
        thread = _BG_THREAD
        _BG_LOOP = None
        _BG_THREAD = None
    if loop is not None and not loop.is_closed():
        try:
            loop.call_soon_threadsafe(loop.stop)
        except Exception:
            pass
    if thread is not None and thread is not threading.current_thread():
        thread.join(timeout=2.0)
    if loop is not None and not loop.is_closed() and (thread is None or not thread.is_alive()):
        loop.close()


atexit.register(_shutdown_otlp_background_loop)


def _schedule_otlp_coroutine(
    coro_factory: Callable[[], Coroutine[Any, Any, Any]],
    *,
    name: str,
) -> bool:
    """Schedule an OTLP export coroutine from either an asyncio loop thread or a worker thread."""
    with _LOOP_LOCK:
        if len(_BACKGROUND_TASKS) >= _MAX_BACKGROUND_TASKS:
            return False

    def _track_task(task: Any) -> None:
        with _LOOP_LOCK:
            _BACKGROUND_TASKS.add(task)

        def _done(done_task: Any) -> None:
            with _LOOP_LOCK:
                _BACKGROUND_TASKS.discard(done_task)
            try:
                if not done_task.cancelled():
                    done_task.exception()
            except Exception:
                pass

        task.add_done_callback(_done)

    # 1. Fast path: caller is already executing inside a running asyncio event loop.
    try:
        running = asyncio.get_running_loop()
    except RuntimeError:
        running = None
    if running is not None:
        register_otlp_event_loop(running)
        task = running.create_task(coro_factory(), name=name)
        _track_task(task)
        return True

    # 2. Worker-thread path (e.g. `to_thread_cancel_safe`): dispatch onto the
    #    registered main event loop when live, else a dedicated daemon loop.
    with _LOOP_LOCK:
        main_loop = _MAIN_LOOP_REF() if _MAIN_LOOP_REF is not None else None
    if main_loop is not None and main_loop.is_running() and not main_loop.is_closed():
        try:
            fut = asyncio.run_coroutine_threadsafe(coro_factory(), main_loop)
            _track_task(fut)
            return True
        except Exception:
            pass

    bg_loop = _ensure_otlp_background_loop()
    if bg_loop is None:
        return False
    try:
        fut = asyncio.run_coroutine_threadsafe(coro_factory(), bg_loop)
        _track_task(fut)
        return True
    except Exception:
        return False


def parse_otlp_headers(raw: str | None) -> dict[str, str]:
    """Parse OTel comma-separated `key=value` header string."""
    headers: dict[str, str] = {}
    if not raw or not isinstance(raw, str):
        return headers
    for entry in raw.split(","):
        if "=" not in entry:
            continue
        key, value = entry.split("=", 1)
        clean_key = key.strip()
        if not clean_key:
            continue
        headers[clean_key] = unquote(value.strip())
    return headers


_EPOCH_MS_THRESHOLD = 1_000_000_000_000.0  # 2001-09-09T01:46:40Z
_OTEL_SETTINGS_TTL_SECONDS = 2.0
_OTEL_SETTINGS_CACHE: tuple[float, tuple[str, str], Mapping[str, Any], Mapping[str, Any]] | None = None
DEFAULT_OTEL_ENVIRONMENT = "dev"
MAX_OTEL_LOG_BODY_BYTES = 64 * 1024


@dataclass(frozen=True)
class OtelConfig:
    """1:1 Codex `OtelConfig` (codex-rs/config/src/types.rs:639-715)."""

    tool_result: dict[str, Any] = field(default_factory=dict)
    log_sse_deltas: bool = True
    log_user_prompt: bool = False
    log_agent_responses: bool = False
    log_guardian_assessments: bool = False
    environment: str = DEFAULT_OTEL_ENVIRONMENT
    exporter: Any = "none"
    trace_exporter: Any = "none"
    metrics_exporter: Any = "statsig"
    span_attributes: dict[str, str] = field(default_factory=dict)
    tracestate: dict[str, dict[str, str]] = field(default_factory=dict)

    def has_otlp_log_exporter(self) -> bool:
        disabled, endpoint, _ = _parse_exporter_entry(self.exporter)
        return not disabled and bool(endpoint)

    def agent_response_logging_enabled(self) -> bool:
        return self.log_agent_responses and self.has_otlp_log_exporter()

    def guardian_assessment_logging_enabled(self) -> bool:
        return self.log_guardian_assessments and self.has_otlp_log_exporter()


def _validate_otel_exporter_kind(value: Any, *, field_name: str) -> Any:
    if value is None:
        return None
    if isinstance(value, bool):
        raise ValueError(f"otel.{field_name} must be 'none', 'statsig', a URL string, or an exporter table")
    if isinstance(value, str):
        clean = value.strip()
        if clean.lower() in {"none", "statsig", "disabled", "off"} or clean.startswith(("http://", "https://")):
            return clean
        raise ValueError(f"otel.{field_name} has invalid exporter string: {value!r}")
    if isinstance(value, Mapping):
        if not value:
            raise ValueError(f"otel.{field_name} exporter table cannot be empty")
        return dict(value)
    raise ValueError(f"otel.{field_name} must be 'none', 'statsig', a URL string, or an exporter table")


def parse_otel_config(raw: Any) -> OtelConfig:
    """Parse & validate all 11 standard Codex `[otel]` fields."""
    if raw is None:
        return OtelConfig()
    if not isinstance(raw, Mapping):
        raise ValueError("otel must be a table/object")

    def _opt_bool(key: str, default: bool) -> bool:
        if key not in raw or raw[key] is None:
            return default
        val = raw[key]
        if type(val) is not bool:
            raise ValueError(f"otel.{key} must be a boolean")
        return val

    tool_result_raw = raw.get("tool_result")
    if tool_result_raw is not None and not isinstance(tool_result_raw, Mapping):
        raise ValueError("otel.tool_result must be a table/object")
    tool_result = dict(tool_result_raw) if isinstance(tool_result_raw, Mapping) else {}

    env_raw = raw.get("environment")
    if env_raw is not None and (not isinstance(env_raw, str) or not env_raw.strip()):
        raise ValueError("otel.environment must be a non-empty string")
    environment = env_raw.strip() if isinstance(env_raw, str) and env_raw.strip() else DEFAULT_OTEL_ENVIRONMENT

    exporter = _validate_otel_exporter_kind(raw.get("exporter"), field_name="exporter")
    trace_exporter = _validate_otel_exporter_kind(
        raw.get("trace_exporter") if "trace_exporter" in raw else raw.get("traces_exporter"),
        field_name="trace_exporter",
    )
    metrics_exporter = _validate_otel_exporter_kind(raw.get("metrics_exporter"), field_name="metrics_exporter")

    span_attrs_raw = raw.get("span_attributes")
    span_attributes: dict[str, str] = {}
    if span_attrs_raw is not None:
        if not isinstance(span_attrs_raw, Mapping):
            raise ValueError("otel.span_attributes must be a table/object of string values")
        for k, v in span_attrs_raw.items():
            if not isinstance(k, str) or not k.strip() or not isinstance(v, str):
                raise ValueError("otel.span_attributes entries must map non-empty strings to strings")
            span_attributes[k.strip()] = v

    tracestate_raw = raw.get("tracestate")
    tracestate: dict[str, dict[str, str]] = {}
    if tracestate_raw is not None:
        if not isinstance(tracestate_raw, Mapping):
            raise ValueError("otel.tracestate must be a nested table of string values")
        for vendor, entries in tracestate_raw.items():
            if not isinstance(vendor, str) or not vendor.strip() or not isinstance(entries, Mapping):
                raise ValueError("otel.tracestate entries must map vendor strings to string tables")
            tracestate[vendor.strip()] = {str(k): str(v) for k, v in entries.items()}

    return OtelConfig(
        tool_result=tool_result,
        log_sse_deltas=_opt_bool("log_sse_deltas", True),
        log_user_prompt=_opt_bool("log_user_prompt", False),
        log_agent_responses=_opt_bool("log_agent_responses", False),
        log_guardian_assessments=_opt_bool("log_guardian_assessments", False),
        environment=environment,
        exporter="none" if exporter is None else exporter,
        trace_exporter="none" if trace_exporter is None else trace_exporter,
        metrics_exporter="statsig" if metrics_exporter is None else metrics_exporter,
        span_attributes=span_attributes,
        tracestate=tracestate,
    )


def get_effective_otel_config() -> OtelConfig:
    """Return effective parsed `OtelConfig` from non-project user & managed config layers."""
    otel_cfg, req_otel = _load_otel_settings()
    merged: dict[str, Any] = dict(otel_cfg)
    for k, v in req_otel.items():
        if k == "span_attributes" and isinstance(v, Mapping) and isinstance(merged.get(k), Mapping):
            merged[k] = {**merged[k], **v}
        else:
            merged[k] = v
    try:
        return parse_otel_config(merged)
    except ValueError:
        return OtelConfig()


def should_log_sse_deltas(config: OtelConfig | None = None) -> bool:
    return (config or get_effective_otel_config()).log_sse_deltas


def should_log_user_prompt(config: OtelConfig | None = None) -> bool:
    return (config or get_effective_otel_config()).log_user_prompt


def should_log_agent_responses(config: OtelConfig | None = None) -> bool:
    cfg = config or get_effective_otel_config()
    return cfg.log_agent_responses and bool(resolve_otlp_endpoint("logs"))


def should_log_guardian_assessments(config: OtelConfig | None = None) -> bool:
    cfg = config or get_effective_otel_config()
    return cfg.log_guardian_assessments and bool(resolve_otlp_endpoint("logs"))


def reset_otel_settings_cache() -> None:
    global _OTEL_SETTINGS_CACHE
    _OTEL_SETTINGS_CACHE = None


def _load_otel_settings() -> tuple[Mapping[str, Any], Mapping[str, Any]]:
    """Read effective `[otel]` config and managed requirements without leaking project overrides."""
    global _OTEL_SETTINGS_CACHE
    env_key = (
        str(os.environ.get("MINICODE_HOME") or ""),
        str(os.environ.get("HOME") or ""),
    )
    now = time.monotonic()
    cached = _OTEL_SETTINGS_CACHE
    if cached is not None and cached[1] == env_key and (now - cached[0]) < _OTEL_SETTINGS_TTL_SECONDS:
        return cached[2], cached[3]
    try:
        from backend.config import load_config_layer_stack

        stack = load_config_layer_stack()
        non_project = stack.effective_non_project_config()
        otel_cfg = non_project.get("otel")
        req_raw = stack.requirements.raw
        req_otel = req_raw.get("otel")
        result = (
            otel_cfg if isinstance(otel_cfg, Mapping) else {},
            req_otel if isinstance(req_otel, Mapping) else {},
        )
        _OTEL_SETTINGS_CACHE = (now, env_key, result[0], result[1])
        return result
    except Exception:
        return {}, {}


def _parse_exporter_entry(raw: Any) -> tuple[bool, str, dict[str, str]]:
    """Parse Codex `[otel]` exporter spec -> `(disabled, endpoint, headers)`."""
    if raw is None:
        return False, "", {}
    if raw is False:
        return True, "", {}
    if isinstance(raw, str):
        clean = raw.strip()
        lower = clean.lower()
        if lower in {"none", "disabled", "off", "false"}:
            return True, "", {}
        if clean.startswith(("http://", "https://")):
            return False, clean, {}
        return False, "", {}
    if isinstance(raw, Mapping):
        if raw.get("enabled") is False:
            return True, "", {}
        if "none" in raw:
            return True, "", {}
        http_block = (
            raw.get("otlp-http")
            or raw.get("otlp_http")
            or raw.get("http")
            or raw
        )
        if isinstance(http_block, Mapping):
            endpoint = str(http_block.get("endpoint") or "").strip()
            headers_raw = http_block.get("headers")
            headers: dict[str, str] = {}
            if isinstance(headers_raw, Mapping):
                headers = {str(k).strip(): str(v) for k, v in headers_raw.items() if str(k).strip()}
            elif isinstance(headers_raw, str):
                headers = parse_otlp_headers(headers_raw)
            return False, endpoint if endpoint.startswith(("http://", "https://")) else "", headers
    return False, "", {}


def _append_signal_suffix(endpoint: str, signal: Literal["traces", "metrics", "logs"]) -> str:
    suffix = "/v1/traces" if signal == "traces" else "/v1/metrics" if signal == "metrics" else "/v1/logs"
    norm = endpoint.rstrip("/")
    return norm if norm.endswith(suffix) else f"{norm}{suffix}"


def _resolve_config_otel(
    signal: Literal["traces", "metrics", "logs"],
) -> tuple[bool, str, bool, str, dict[str, str]]:
    """Return `(managed_disabled, managed_endpoint, config_disabled, endpoint, headers)`."""
    otel_cfg, req_otel = _load_otel_settings()
    if signal == "traces":
        signal_keys: tuple[str, ...] = ("trace_exporter", "traces_exporter", "exporter")
    elif signal == "metrics":
        signal_keys = ("metrics_exporter", "exporter")
    else:
        signal_keys = ("exporter", "log_exporter")

    if req_otel.get("enabled") is False:
        return True, "", True, "", {}
    req_headers_merged: dict[str, str] = {}
    req_base_headers = req_otel.get("headers")
    if isinstance(req_base_headers, Mapping):
        req_headers_merged.update({str(k).strip(): str(v) for k, v in req_base_headers.items() if str(k).strip()})
    elif isinstance(req_base_headers, str):
        req_headers_merged.update(parse_otlp_headers(req_base_headers))

    for key in signal_keys:
        if key in req_otel:
            disabled, req_endpoint, req_headers = _parse_exporter_entry(req_otel.get(key))
            if disabled:
                return True, "", True, "", {}
            req_headers_merged.update(req_headers)
            if req_endpoint:
                if key == "exporter":
                    req_endpoint = _append_signal_suffix(req_endpoint, signal)
                return False, req_endpoint, False, req_endpoint, req_headers_merged
    req_base = str(req_otel.get("endpoint") or "").strip()
    if req_base.startswith(("http://", "https://")):
        managed_ep = _append_signal_suffix(req_base, signal)
        return False, managed_ep, False, managed_ep, req_headers_merged

    if otel_cfg.get("enabled") is False:
        return False, "", True, "", {}

    merged_headers: dict[str, str] = dict(req_headers_merged)
    base_headers = otel_cfg.get("headers")
    if isinstance(base_headers, Mapping):
        merged_headers.update({str(k).strip(): str(v) for k, v in base_headers.items() if str(k).strip()})
    elif isinstance(base_headers, str):
        merged_headers.update(parse_otlp_headers(base_headers))

    for key in signal_keys:
        if key in otel_cfg:
            disabled, cfg_endpoint, cfg_headers = _parse_exporter_entry(otel_cfg.get(key))
            if disabled:
                return False, "", True, "", {}
            merged_headers.update(cfg_headers)
            if cfg_endpoint:
                if key == "exporter":
                    cfg_endpoint = _append_signal_suffix(cfg_endpoint, signal)
                return False, "", False, cfg_endpoint, merged_headers

    cfg_base = str(otel_cfg.get("endpoint") or "").strip().rstrip("/")
    if cfg_base.startswith(("http://", "https://")):
        return False, "", False, _append_signal_suffix(cfg_base, signal), merged_headers
    return False, "", False, "", merged_headers


def resolve_otlp_endpoint(signal: Literal["traces", "metrics", "logs"]) -> str:
    """Resolve explicit or base OTLP/HTTP endpoint for traces, metrics, or logs.

    Precedence: managed requirements > user `[otel]` disable > env overrides > user `[otel]` endpoint.
    """
    managed_disabled, managed_endpoint, config_disabled, cfg_endpoint, _ = _resolve_config_otel(signal)
    if managed_disabled:
        return ""
    if managed_endpoint:
        return managed_endpoint
    if config_disabled:
        return ""
    signal_var = (
        "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT"
        if signal == "traces"
        else "OTEL_EXPORTER_OTLP_METRICS_ENDPOINT"
        if signal == "metrics"
        else "OTEL_EXPORTER_OTLP_LOGS_ENDPOINT"
    )
    explicit = str(os.environ.get(signal_var) or "").strip()
    if explicit:
        return explicit if explicit.startswith(("http://", "https://")) else ""
    base = str(os.environ.get("OTEL_EXPORTER_OTLP_ENDPOINT") or "").strip().rstrip("/")
    if base and base.startswith(("http://", "https://")):
        return _append_signal_suffix(base, signal)
    return cfg_endpoint


def resolve_otlp_headers(signal: Literal["traces", "metrics", "logs"]) -> dict[str, str]:
    """Merge `[otel]` config headers with general and signal-specific OTLP env overrides."""
    managed_disabled, _managed_ep, config_disabled, _cfg_endpoint, cfg_headers = _resolve_config_otel(signal)
    if managed_disabled or config_disabled:
        return {}
    merged = dict(cfg_headers)
    merged.update(parse_otlp_headers(os.environ.get("OTEL_EXPORTER_OTLP_HEADERS")))
    signal_var = (
        "OTEL_EXPORTER_OTLP_TRACES_HEADERS"
        if signal == "traces"
        else "OTEL_EXPORTER_OTLP_METRICS_HEADERS"
        if signal == "metrics"
        else "OTEL_EXPORTER_OTLP_LOGS_HEADERS"
    )
    merged.update(parse_otlp_headers(os.environ.get(signal_var)))
    return merged


def _is_hex_id(value: str, *, length: int) -> bool:
    return len(value) == length and all(ch in "0123456789abcdefABCDEF" for ch in value)


def _normalize_hex_id(value: str, *, length: int) -> str:
    return value.lower() if _is_hex_id(value, length=length) else _stable_hex_id(value, length=length)


def format_traceparent(trace_id: str, span_id: str, *, sampled: bool = True) -> str:
    """Format a W3C Trace Context `traceparent` header value."""
    tid = _normalize_hex_id(str(trace_id), length=32)
    sid = _normalize_hex_id(str(span_id), length=16)
    flags = "01" if sampled else "00"
    return f"00-{tid}-{sid}-{flags}"


def _otlp_attr(key: str, value: Any) -> dict[str, Any]:
    if isinstance(value, bool):
        val_obj: dict[str, Any] = {"boolValue": value}
    elif isinstance(value, int) and not isinstance(value, bool):
        val_obj = {"intValue": str(value)}
    elif isinstance(value, float) and math.isfinite(value):
        val_obj = {"doubleValue": value}
    else:
        val_obj = {"stringValue": str(value)}
    return {"key": str(key), "value": val_obj}


def _stable_hex_id(seed: str, *, length: int) -> str:
    return hashlib.sha256(seed.encode("utf-8", errors="replace")).hexdigest()[:length]


def _span_field(span: Any, key: str, default: Any = "") -> Any:
    if isinstance(span, Mapping):
        return span.get(key, default)
    return getattr(span, key, default)


def build_otlp_traces_payload(
    spans: Sequence[Any],
    *,
    service_name: str = "minicode",
    trace_id: str | None = None,
    attributes: Mapping[str, Any] | None = None,
    base_epoch_ns: int | None = None,
    otel_config: OtelConfig | None = None,
) -> dict[str, Any]:
    """Build standard OTLP/HTTP v1 JSON `resourceSpans` payload with Unix epoch timestamps and parent links."""
    effective_otel = otel_config or get_effective_otel_config()
    configured_span_attrs = effective_otel.span_attributes
    clean_trace_id = _normalize_hex_id(
        trace_id if isinstance(trace_id, str) and trace_id else f"trace-{time.time_ns()}",
        length=32,
    )
    max_relative_end_ms = 0.0
    for span in spans:
        raw_end = float(_span_field(span, "end_ms", _span_field(span, "start_ms", 0.0)) or 0.0)
        if 0.0 <= raw_end < _EPOCH_MS_THRESHOLD:
            max_relative_end_ms = max(max_relative_end_ms, raw_end)
    anchor_epoch_ns = (
        int(base_epoch_ns)
        if isinstance(base_epoch_ns, int) and base_epoch_ns > 0
        else max(1, time.time_ns() - int(max_relative_end_ms * 1_000_000))
    )

    otlp_spans: list[dict[str, Any]] = []
    for idx, span in enumerate(spans):
        span_id_seed = str(_span_field(span, "span_id", "") or f"{clean_trace_id}-{idx}")
        start_ms = float(_span_field(span, "start_ms", 0.0) or 0.0)
        end_ms = max(start_ms, float(_span_field(span, "end_ms", start_ms) or start_ms))
        if start_ms >= _EPOCH_MS_THRESHOLD:
            start_ns = int(start_ms * 1_000_000)
            end_ns = int(end_ms * 1_000_000)
        else:
            start_ns = anchor_epoch_ns + int(max(0.0, start_ms) * 1_000_000)
            end_ns = anchor_epoch_ns + int(max(0.0, end_ms) * 1_000_000)

        span_attrs = [_otlp_attr("span.kind", _span_field(span, "kind", "runtime") or "runtime")]
        for attr_key, attr_val in configured_span_attrs.items():
            span_attrs.append(_otlp_attr(attr_key, attr_val))
        depends_on = tuple(str(x) for x in (_span_field(span, "depends_on", ()) or ()) if str(x))
        if depends_on:
            span_attrs.append(_otlp_attr("span.depends_on", ",".join(depends_on)))
        raw_parent = _span_field(span, "parent_span_id", None)
        parent_seed = str(raw_parent).strip() if raw_parent else (depends_on[0] if depends_on else "")

        span_payload: dict[str, Any] = {
            "traceId": clean_trace_id,
            "spanId": _normalize_hex_id(span_id_seed, length=16),
            "name": str(_span_field(span, "name", "span") or "span"),
            "kind": 1,
            "startTimeUnixNano": str(start_ns),
            "endTimeUnixNano": str(end_ns),
            "attributes": span_attrs,
        }
        if parent_seed:
            span_payload["parentSpanId"] = _normalize_hex_id(parent_seed, length=16)
        otlp_spans.append(span_payload)
    resource_attrs = [
        _otlp_attr("service.name", service_name),
        _otlp_attr("deployment.environment", effective_otel.environment),
    ]
    if attributes:
        for k, v in attributes.items():
            resource_attrs.append(_otlp_attr(k, v))
    return {
        "resourceSpans": [
            {
                "resource": {"attributes": resource_attrs},
                "scopeSpans": [
                    {
                        "scope": {"name": "backend.agent.turn_trace"},
                        "spans": otlp_spans,
                    }
                ],
            }
        ]
    }


def _collect_numeric_fields(
    mapping: Mapping[str, Any],
    *,
    prefix: str = "",
) -> list[tuple[str, float, bool]]:
    collected: list[tuple[str, float, bool]] = []
    for key, value in mapping.items():
        if key in {"ts", "timestamp_ms"} and not prefix:
            continue
        name = f"{prefix}.{key}" if prefix else str(key)
        if isinstance(value, bool):
            continue
        if isinstance(value, int):
            collected.append((name, float(value), True))
        elif isinstance(value, float) and math.isfinite(value):
            collected.append((name, value, False))
        elif isinstance(value, Mapping):
            collected.extend(_collect_numeric_fields(value, prefix=name))
    return collected


def build_otlp_metrics_payload(
    metrics: Sequence[Mapping[str, Any]],
    *,
    service_name: str = "minicode",
) -> dict[str, Any]:
    """Build standard OTLP/HTTP v1 JSON `resourceMetrics` from runtime metric records."""
    grouped: dict[str, list[dict[str, Any]]] = {}
    for record in metrics:
        event_name = str(record.get("event") or "runtime_metric")
        ts_ms = record.get("timestamp_ms") or record.get("ts")
        time_unix_nano = str(int(float(ts_ms) * 1_000_000)) if isinstance(ts_ms, (int, float)) else str(time.time_ns())
        dp_attrs = [_otlp_attr("event", event_name)]
        for extra_key in ("conversation_id", "turn_id"):
            if record.get(extra_key):
                dp_attrs.append(_otlp_attr(extra_key, record[extra_key]))
        for field_name, num_val, is_int in _collect_numeric_fields(record):
            metric_name = f"minicode.{event_name}.{field_name}"
            dp: dict[str, Any] = {
                "attributes": dp_attrs,
                "timeUnixNano": time_unix_nano,
                "asInt" if is_int else "asDouble": str(int(num_val)) if is_int else num_val,
            }
            grouped.setdefault(metric_name, []).append(dp)
        if event_name and not _collect_numeric_fields(record):
            metric_name = f"minicode.{event_name}.count"
            grouped.setdefault(metric_name, []).append(
                {
                    "attributes": dp_attrs,
                    "timeUnixNano": time_unix_nano,
                    "asInt": "1",
                }
            )

    otlp_metrics = [
        {
            "name": name,
            "gauge": {"dataPoints": points},
        }
        for name, points in grouped.items()
    ]
    return {
        "resourceMetrics": [
            {
                "resource": {"attributes": [_otlp_attr("service.name", service_name)]},
                "scopeMetrics": [
                    {
                        "scope": {"name": "backend.agent.runtime"},
                        "metrics": otlp_metrics,
                    }
                ],
            }
        ]
    }


async def _post_otlp_json(
    url: str,
    payload: dict[str, Any],
    *,
    headers: Mapping[str, str],
    transport: httpx.AsyncBaseTransport | None = None,
    timeout_seconds: float = 3.0,
) -> bool:
    from backend.application_network import (
        ApplicationNetworkDenied,
        application_http_client,
        application_network_policy,
    )

    req_headers = {"content-type": "application/json", **headers}
    timeout = max(0.2, float(timeout_seconds))
    try:
        if transport is None:
            client = application_http_client(
                url,
                timeout=timeout,
                follow_redirects=False,
            )
            async with client:
                response = await client.post(url, json=payload, headers=req_headers)
        else:
            policy = application_network_policy()
            permit = policy.acquire(url) if policy.managed else None
            async with httpx.AsyncClient(
                timeout=timeout,
                follow_redirects=False,
                trust_env=False,
                transport=transport,
            ) as client:
                if permit is not None:
                    response = await permit.run(lambda: client.post(url, json=payload, headers=req_headers))
                else:
                    response = await client.post(url, json=payload, headers=req_headers)
        if 200 <= response.status_code < 300:
            return True
        logger.debug("OTLP export to %s returned status %s", url, response.status_code)
        return False
    except ApplicationNetworkDenied as exc:
        logger.debug("OTLP export to %s blocked by application network policy: %s", url, exc)
        return False
    except Exception as exc:
        logger.debug("OTLP export to %s failed: %s", url, exc)
        return False


async def export_otlp_traces(
    spans: Sequence[Any],
    *,
    service_name: str = "minicode",
    trace_id: str | None = None,
    attributes: Mapping[str, Any] | None = None,
    base_epoch_ns: int | None = None,
    endpoint: str | None = None,
    headers: Mapping[str, str] | None = None,
    transport: httpx.AsyncBaseTransport | None = None,
    timeout_seconds: float = 3.0,
) -> bool:
    """Export spans as OTLP/HTTP JSON when an endpoint is configured."""
    url = str(endpoint).strip() if endpoint is not None else resolve_otlp_endpoint("traces")
    if not url or not spans:
        return False
    payload = build_otlp_traces_payload(
        spans,
        service_name=service_name,
        trace_id=trace_id,
        attributes=attributes,
        base_epoch_ns=base_epoch_ns,
    )
    resolved_headers = dict(resolve_otlp_headers("traces"))
    if headers:
        resolved_headers.update(headers)
    return await _post_otlp_json(
        url,
        payload,
        headers=resolved_headers,
        transport=transport,
        timeout_seconds=timeout_seconds,
    )


async def export_otlp_metrics(
    metrics: Sequence[Mapping[str, Any]],
    *,
    service_name: str = "minicode",
    endpoint: str | None = None,
    headers: Mapping[str, str] | None = None,
    transport: httpx.AsyncBaseTransport | None = None,
    timeout_seconds: float = 3.0,
) -> bool:
    """Export runtime metrics as OTLP/HTTP JSON when an endpoint is configured."""
    url = str(endpoint).strip() if endpoint is not None else resolve_otlp_endpoint("metrics")
    if not url or not metrics:
        return False
    payload = build_otlp_metrics_payload(metrics, service_name=service_name)
    resolved_headers = dict(resolve_otlp_headers("metrics"))
    if headers:
        resolved_headers.update(headers)
    return await _post_otlp_json(
        url,
        payload,
        headers=resolved_headers,
        transport=transport,
        timeout_seconds=timeout_seconds,
    )


def schedule_otlp_metrics_export(metrics: Sequence[Mapping[str, Any]]) -> bool:
    """Schedule non-blocking OTLP metrics export from any thread when configured."""
    if not metrics or not resolve_otlp_endpoint("metrics"):
        return False
    snapshot = [dict(item) for item in metrics]
    return _schedule_otlp_coroutine(
        lambda: export_otlp_metrics(snapshot),
        name="otlp-metrics-export",
    )


def _truncate_otel_log_body(text: str, max_bytes: int = MAX_OTEL_LOG_BODY_BYTES) -> str:
    encoded = text.encode("utf-8", errors="replace")
    if len(encoded) <= max_bytes:
        return text
    return encoded[:max_bytes].decode("utf-8", errors="ignore")


def build_otlp_logs_payload(
    records: Sequence[Mapping[str, Any]],
    *,
    service_name: str = "minicode",
    otel_config: OtelConfig | None = None,
) -> dict[str, Any]:
    """Build privacy-filtered OTLP/HTTP v1 JSON `resourceLogs` payload."""
    cfg = otel_config or get_effective_otel_config()
    log_records: list[dict[str, Any]] = []
    for record in records:
        event_kind = str(
            record.get("event_kind")
            or record.get("event_name")
            or record.get("event")
            or record.get("name")
            or ""
        ).strip().lower()
        canonical_kind = event_kind[6:] if event_kind.startswith("codex.") else event_kind
        if canonical_kind.endswith(".delta") and not cfg.log_sse_deltas:
            continue
        raw_body = str(record.get("body") or "")
        redact_prompt_attrs = False
        if canonical_kind == "user_prompt" and not cfg.log_user_prompt:
            raw_body = "[REDACTED]"
            redact_prompt_attrs = True
        elif canonical_kind == "agent_response":
            if not cfg.log_agent_responses:
                continue
            raw_body = _truncate_otel_log_body(raw_body)
        elif canonical_kind == "guardian_assessment":
            if not cfg.log_guardian_assessments:
                continue
            raw_body = _truncate_otel_log_body(raw_body)
        ts_ns = str(int(record.get("time_unix_nano") or time.time_ns()))
        attrs = [_otlp_attr("event.name", event_kind or "log")]
        extra_attrs = record.get("attributes")
        if isinstance(extra_attrs, Mapping):
            for k, v in extra_attrs.items():
                key_str = str(k)
                if redact_prompt_attrs and key_str.lower() in {"prompt", "user_prompt", "text", "body"}:
                    attrs.append(_otlp_attr(key_str, "[REDACTED]"))
                else:
                    attrs.append(_otlp_attr(key_str, v))
        log_records.append(
            {
                "timeUnixNano": ts_ns,
                "severityText": str(record.get("severity") or "INFO"),
                "body": {"stringValue": raw_body},
                "attributes": attrs,
            }
        )
    return {
        "resourceLogs": [
            {
                "resource": {
                    "attributes": [
                        _otlp_attr("service.name", service_name),
                        _otlp_attr("deployment.environment", cfg.environment),
                    ]
                },
                "scopeLogs": [
                    {
                        "scope": {"name": "backend.agent.otlp_exporter"},
                        "logRecords": log_records,
                    }
                ],
            }
        ]
    }


async def export_otlp_logs(
    records: Sequence[Mapping[str, Any]],
    *,
    service_name: str = "minicode",
    endpoint: str | None = None,
    headers: Mapping[str, str] | None = None,
    otel_config: OtelConfig | None = None,
    transport: httpx.AsyncBaseTransport | None = None,
    timeout_seconds: float = 3.0,
) -> bool:
    """Export privacy-filtered log records to the OTLP log pipeline when configured."""
    url = str(endpoint).strip() if endpoint is not None else resolve_otlp_endpoint("logs")
    if not url or not records:
        return False
    payload = build_otlp_logs_payload(records, service_name=service_name, otel_config=otel_config)
    log_records = payload["resourceLogs"][0]["scopeLogs"][0]["logRecords"]
    if not log_records:
        return False
    resolved_headers = dict(resolve_otlp_headers("logs"))
    if headers:
        resolved_headers.update(headers)
    return await _post_otlp_json(
        url,
        payload,
        headers=resolved_headers,
        transport=transport,
        timeout_seconds=timeout_seconds,
    )


def schedule_otlp_traces_export(
    spans: Sequence[Any],
    *,
    trace_id: str | None = None,
    attributes: Mapping[str, Any] | None = None,
    base_epoch_ns: int | None = None,
) -> bool:
    """Schedule non-blocking OTLP trace span export from any thread when configured."""
    if not spans or not resolve_otlp_endpoint("traces"):
        return False
    snapshot = list(spans)
    attrs = dict(attributes) if attributes else None
    return _schedule_otlp_coroutine(
        lambda: export_otlp_traces(
            snapshot,
            trace_id=trace_id,
            attributes=attrs,
            base_epoch_ns=base_epoch_ns,
        ),
        name="otlp-traces-export",
    )
