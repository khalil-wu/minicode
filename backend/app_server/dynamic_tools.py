"""Codex protocol/src/dynamic_tools.rs. See NOTICE.source-dynamic-tool-and-patch-operation-registration."""
from __future__ import annotations

from collections import Counter
from collections.abc import Iterable, Iterator, Mapping
from typing import Any

from backend.tools.catalog import CLOCK_TOOL_KEYS, qualified_dynamic_name
from .protocol import INVALID_REQUEST, JsonRpcError
from .thread_items import invalid_type

_LEGACY_FIELDS = ("namespace", "name", "description", "inputSchema", "deferLoading", "exposeToContext")


def dynamic_tool_registrations(
    specs: Iterable[Mapping[str, Any]],
) -> Iterator[tuple[str, Mapping[str, Any]]]:
    """Keep existing registry names unless distinct ToolNames share the same spelling."""
    entries = []
    for spec in specs:
        if not isinstance(spec, Mapping) or not spec.get("name"):
            continue
        namespace = str(spec.get("namespace") or "").strip()
        name = str(spec["name"])
        if not namespace and name in {"exec_command", "shell_command"}:
            # register_external_with_exposure reserves both even when the
            # receiving model has no corresponding execution tool.
            continue
        flat = f"{namespace}__{name}" if namespace else name
        entries.append((flat, namespace, name, spec))
    counts = Counter(flat for flat, *_ in entries)
    for flat, namespace, name, spec in entries:
        # A dot cannot appear in either validated Responses identifier. This
        # private key never replaces the provider's namespace or function name.
        collision = flat in CLOCK_TOOL_KEYS or (namespace and counts[flat] > 1)
        key = qualified_dynamic_name(namespace, name) if collision else flat
        yield key, spec


def canonical_dynamic_tools(values: list[Any], *, internal: bool = False) -> bool:
    """Match normalize_dynamic_tool_specs, including the immediate namespace children."""
    def legacy(item: Any) -> bool:
        return (not isinstance(item, Mapping) or "type" not in item or "namespace" in item
                or "exposeToContext" in item or (internal and "expose_to_context" in item))

    canonical = any(isinstance(item, Mapping) and "type" in item for item in values)
    if canonical and any(legacy(item) or (
            isinstance(item.get("tools"), list) and any(legacy(child) for child in item["tools"])
    ) for item in values):
        raise ValueError("dynamic tools must use either canonical or legacy format consistently")
    return canonical


def _invalid(message: str) -> JsonRpcError:
    return JsonRpcError(INVALID_REQUEST, "Invalid request: " + message)


def _invalid_field(value: Any, expected: str, *, buffered: bool = False) -> JsonRpcError:
    # serde_json::Value reports numbers generically. The internally tagged
    # enum's buffered content retains signed/unsigned and floating point types.
    if not buffered and type(value) in (int, float):
        return _invalid(f"invalid type: number, expected {expected}")
    return invalid_type(value, expected)


def _decode_entry(entry: Any, *, legacy: bool = False, nested: bool = False) -> dict[str, Any]:
    if legacy and isinstance(entry, list):
        # Serde also accepts the fields of a struct in declaration order.
        length = len(entry)
        entry = dict(zip(_LEGACY_FIELDS, entry, strict=False))
    else:
        length = None
    if not isinstance(entry, Mapping):
        raise _invalid_field(entry, "struct LegacyDynamicToolSpec")
    kind = "function" if legacy else entry["type"]
    if nested and type(kind) is int and kind >= 0:
        if kind != 0:
            raise _invalid(f"invalid value: integer `{kind}`, expected variant index 0 <= i < 1")
        kind = "function"
    if not isinstance(kind, str):
        raise _invalid_field(kind, "variant identifier", buffered=nested)
    if kind != "function" and (nested or kind != "namespace"):
        expected = "`function`" if nested else "`function` or `namespace`"
        raise _invalid(f"unknown variant `{kind}`, expected {expected}")
    decoded: dict[str, Any] = {"type": kind}
    for key, value in entry.items():
        if key in ("name", "description") or (legacy and key == "namespace" and value is not None):
            if not isinstance(value, str):
                raise _invalid_field(value, "a string", buffered=not legacy)
            decoded[key] = value
        elif kind == "namespace" and key == "tools":
            if not isinstance(value, list):
                raise invalid_type(value, "a sequence")
            decoded[key] = [_decode_entry(child, nested=True) for child in value]
        elif kind == "function" and key == "inputSchema":
            decoded[key] = value  # JsonValue, checked semantically after the capability gate.
        elif kind == "function" and (key == "deferLoading" or (legacy and key == "exposeToContext")):
            if legacy and value is None:
                continue
            if not isinstance(value, bool):
                raise _invalid_field(value, "a boolean", buffered=not legacy)
            decoded[key] = value
    if length is not None and length != len(_LEGACY_FIELDS):
        if length > len(_LEGACY_FIELDS):
            raise _invalid(f"invalid length {length}, expected fewer elements in array")
        raise _invalid(f"invalid length {length}, expected struct LegacyDynamicToolSpec with {len(_LEGACY_FIELDS)} elements")
    for key in ("name", "description", "tools" if kind == "namespace" else "inputSchema"):
        if key not in decoded:
            raise _invalid(f"missing field `{key}`")
    if legacy and not decoded.pop("exposeToContext", True):
        decoded.setdefault("deferLoading", True)
    return decoded


def decode_dynamic_tools(values: Any) -> list[dict[str, Any]]:
    """Decode the RPC declaration without applying the host's snapshot aliases."""
    if not isinstance(values, list):
        raise invalid_type(values, "a sequence")
    try:
        canonical = canonical_dynamic_tools(values)
    except ValueError as exc:
        raise _invalid(str(exc)) from exc
    if canonical:
        return [_decode_entry(entry) for entry in values]

    # group_dynamic_tools_by_namespace retains each namespace's first position.
    catalog = []
    groups: dict[str, list[dict[str, Any]]] = {}
    for entry in values:
        function = _decode_entry(entry, legacy=True)
        namespace = function.pop("namespace", None)
        if namespace is None:
            catalog.append(function)
        else:
            if namespace not in groups:
                groups[namespace] = []
                catalog.append({"type": "namespace", "name": namespace, "description": "", "tools": groups[namespace]})
            groups[namespace].append(function)
    return catalog
