"""Opt-in OTLP/HTTP JSON trace and metrics exporter using existing httpx client."""

from __future__ import annotations

import asyncio
import atexit
from collections.abc import Callable, Coroutine, Mapping, Sequence
import hashlib
import logging
import math
import os
import threading
import time
from typing import Any, Literal
from urllib.parse import unquote

import httpx

logger = logging.getLogger("backend.agent.otlp_exporter")

_BACKGROUND_TASKS: set[Any] = set()
_MAX_BACKGROUND_TASKS = 64
_LOOP_LOCK = threading.Lock()
_MAIN_LOOP: asyncio.AbstractEventLoop | None = None
_BG_LOOP: asyncio.AbstractEventLoop | None = None
_BG_THREAD: threading.Thread | None = None


def register_otlp_event_loop(loop: asyncio.AbstractEventLoop | None = None) -> None:
    """Capture an active asyncio event loop so worker threads can schedule OTLP exports."""
    global _MAIN_LOOP
    target = loop
    if target is None:
        try:
            target = asyncio.get_running_loop()
        except RuntimeError:
            return
    with _LOOP_LOCK:
        _MAIN_LOOP = target


def _ensure_otlp_background_loop() -> asyncio.AbstractEventLoop | None:
    global _BG_LOOP, _BG_THREAD
    with _LOOP_LOCK:
        if _BG_LOOP is not None and not _BG_LOOP.is_closed():
            return _BG_LOOP
        loop = asyncio.new_event_loop()
        ready = threading.Event()

        def _runner() -> None:
            asyncio.set_event_loop(loop)
            ready.set()
            loop.run_forever()

        thread = threading.Thread(target=_runner, name="minicode-otlp-exporter", daemon=True)
        thread.start()
        if not ready.wait(timeout=2.0):
            return None
        _BG_LOOP = loop
        _BG_THREAD = thread
        return loop


def _shutdown_otlp_background_loop() -> None:
    global _BG_LOOP, _BG_THREAD
    with _LOOP_LOCK:
        loop = _BG_LOOP
        _BG_LOOP = None
        _BG_THREAD = None
    if loop is not None and not loop.is_closed():
        try:
            loop.call_soon_threadsafe(loop.stop)
        except Exception:
            pass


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
        main_loop = _MAIN_LOOP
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


def _append_signal_suffix(endpoint: str, signal: Literal["traces", "metrics"]) -> str:
    suffix = "/v1/traces" if signal == "traces" else "/v1/metrics"
    norm = endpoint.rstrip("/")
    return norm if norm.endswith(suffix) else f"{norm}{suffix}"


def _resolve_config_otel(
    signal: Literal["traces", "metrics"],
) -> tuple[bool, str, bool, str, dict[str, str]]:
    """Return `(managed_disabled, managed_endpoint, config_disabled, endpoint, headers)`."""
    otel_cfg, req_otel = _load_otel_settings()
    signal_keys = (
        ("trace_exporter", "traces_exporter", "exporter")
        if signal == "traces"
        else ("metrics_exporter", "exporter")
    )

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


def resolve_otlp_endpoint(signal: Literal["traces", "metrics"]) -> str:
    """Resolve explicit or base OTLP/HTTP endpoint for traces or metrics.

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
    )
    explicit = str(os.environ.get(signal_var) or "").strip()
    if explicit:
        return explicit if explicit.startswith(("http://", "https://")) else ""
    base = str(os.environ.get("OTEL_EXPORTER_OTLP_ENDPOINT") or "").strip().rstrip("/")
    if base and base.startswith(("http://", "https://")):
        return _append_signal_suffix(base, signal)
    return cfg_endpoint


def resolve_otlp_headers(signal: Literal["traces", "metrics"]) -> dict[str, str]:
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
) -> dict[str, Any]:
    """Build standard OTLP/HTTP v1 JSON `resourceSpans` payload with Unix epoch timestamps and parent links."""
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
    resource_attrs = [_otlp_attr("service.name", service_name)]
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
