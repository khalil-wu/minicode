"""Codex's model-facing MCP JSON Schema subset and best-effort size policy.

Ported from OpenAI Codex 37103d7f01e82162472c6fba7b4088d5a1303321:
codex-rs/tools/src/json_schema.rs, json_schema/{types,compaction,traversal}.rs
and responses_api.rs. Copyright OpenAI, Apache-2.0. See
backend/agent/codex_prompt_resources/{NOTICE.md,LICENSE.txt}.

The admitted execution schema stays intact. Only this derived model projection
uses the source's sanitizer, reachable definitions, serde subset and budgets.
"""
from __future__ import annotations

from collections.abc import Iterator
from copy import deepcopy
from typing import Any
from urllib.parse import unquote

from pydantic_core import to_json

DEFAULT_COMPACT_TOOL_SCHEMA_BYTES = 5_000
MAX_SERIALIZED_MCP_TOOL_BYTES = 8_000
MAX_AGENT_PLUGIN_MCP_SPEC_BYTES = 8_000
MAX_AGENT_PLUGIN_MCP_TOTAL_BYTES = 64_000
MAX_COMPACT_TOOL_SCHEMA_DEPTH = 3
_DEFINITION_TABLE_KEYS = ("$defs", "definitions")
_SCHEMA_CHILD_KEYS = ("items", "anyOf", "oneOf", "allOf")
_COMPOSITION_SCHEMA_KEYS = ("anyOf", "oneOf", "allOf")
_PRIMITIVE_TYPES = frozenset(("string", "number", "boolean", "integer", "object", "array", "null"))


class ToolInputSchemaError(ValueError):
    """The normalized input cannot be represented by Codex's JsonSchema."""

    def __init__(self, message: str, *, reason: str | None = None) -> None:
        # MCPRegistry logs the existing diagnostic. Dynamic tool admission
        # also needs serde's expected type without copying payloads into logs.
        super().__init__(message)
        self.reason = reason or message


def _invalid_type(value: Any, expected: str) -> str:
    if value is None:
        kind = "null"
    elif isinstance(value, bool):
        kind = f"boolean `{str(value).lower()}`"
    elif isinstance(value, (int, float)):
        kind = "number"
    elif isinstance(value, str):
        kind = "string"
    else:
        kind = "sequence" if isinstance(value, list) else "map"
    return f"invalid type: {kind}, expected {expected}"


def _schema_children(value: dict[str, Any], *, definitions: bool = False) -> Iterator[Any]:
    properties = value.get("properties")
    if isinstance(properties, dict):
        yield from properties.values()
    for key in _SCHEMA_CHILD_KEYS:
        if key in value:
            yield value[key]
    if "additionalProperties" in value and not isinstance(value["additionalProperties"], bool):
        yield value["additionalProperties"]
    if definitions:
        for key in _DEFINITION_TABLE_KEYS:
            table = value.get(key)
            if isinstance(table, dict):
                yield from table.values()


def _sanitize(value: Any) -> Any:
    if isinstance(value, bool):
        return {"type": "string"}
    if isinstance(value, list):
        return [_sanitize(item) for item in value]
    if not isinstance(value, dict):
        return value
    properties = value.get("properties")
    if isinstance(properties, dict):
        for key, child in properties.items():
            properties[key] = _sanitize(child)
    for key in ("items", "prefixItems", *_COMPOSITION_SCHEMA_KEYS):
        if key in value:
            value[key] = _sanitize(value[key])
    if "additionalProperties" in value and not isinstance(value["additionalProperties"], bool):
        value["additionalProperties"] = _sanitize(value["additionalProperties"])
    for key in _DEFINITION_TABLE_KEYS:
        if key not in value:
            continue
        table = value[key]
        if isinstance(table, dict):
            for name, definition in table.items():
                table[name] = _sanitize(definition)
        else:
            del value[key]
    if "const" in value:
        value["enum"] = [value.pop("const")]

    raw_type = value.get("type")
    candidates = raw_type if isinstance(raw_type, list) else [raw_type]
    schema_types = [item for item in candidates if isinstance(item, str) and item in _PRIMITIVE_TYPES]
    if not schema_types and ("$ref" in value or any(key in value for key in _COMPOSITION_SCHEMA_KEYS)):
        return value
    if not schema_types:
        if any(key in value for key in ("properties", "required", "additionalProperties")):
            schema_types = ["object"]
        elif any(key in value for key in ("items", "prefixItems")):
            schema_types = ["array"]
        elif any(key in value for key in ("enum", "format")):
            schema_types = ["string"]
        elif any(key in value for key in ("minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf")):
            schema_types = ["number"]
        else:
            value.clear()
            return value
    value["type"] = schema_types[0] if len(schema_types) == 1 else schema_types
    if "object" in schema_types and "properties" not in value:
        value["properties"] = {}
    if "array" in schema_types and "items" not in value:
        value["items"] = {"type": "string"}
    return value


def _local_definition_ref(value: Any) -> tuple[str, str] | None:
    if not isinstance(value, str) or not value.startswith("#"):
        return None
    try:
        pointer = unquote(value[1:], errors="strict")
    except UnicodeError:
        return None
    if not pointer.startswith("/"):
        return None
    # jsonptr validates the whole pointer, including the unused nested suffix.
    for index, char in enumerate(pointer):
        if char == "~" and (index + 1 == len(pointer) or pointer[index + 1] not in "01"):
            return None
    tokens = [part.replace("~1", "/").replace("~0", "~") for part in pointer[1:].split("/")]
    if len(tokens) < 2 or tokens[0] not in _DEFINITION_TABLE_KEYS:
        return None
    return tokens[0], tokens[1]


def _collect_refs(value: Any, pending: list[tuple[str, str]], *, all_values: bool = False) -> None:
    if isinstance(value, list):
        for child in value:
            _collect_refs(child, pending, all_values=all_values)
    elif isinstance(value, dict):
        pointer = _local_definition_ref(value.get("$ref"))
        if pointer is not None:
            pending.append(pointer)
        for child in value.values() if all_values else _schema_children(value):
            _collect_refs(child, pending, all_values=all_values)


def _prune_unreachable_definitions(value: Any) -> None:
    pending: list[tuple[str, str]] = []
    reachable: set[tuple[str, str]] = set()
    _collect_refs(value, pending)
    while pending:
        pointer = pending.pop()
        if pointer in reachable:
            continue
        reachable.add(pointer)
        table = value.get(pointer[0]) if isinstance(value, dict) else None
        if isinstance(table, dict) and pointer[1] in table:
            # The source deliberately follows all JSON values inside a reached
            # definition, while its outer walk visits only schema children.
            _collect_refs(table[pointer[1]], pending, all_values=True)
    if isinstance(value, dict):
        for key in _DEFINITION_TABLE_KEYS:
            table = value.get(key)
            if isinstance(table, dict):
                value[key] = {name: item for name, item in table.items() if (key, name) in reachable}
                if not value[key]:
                    del value[key]


def _schema_subset(value: Any, *, allow_positional: bool) -> dict[str, Any]:
    """Deserialize/serialize the optional fields of source types.rs, in order."""
    fields = ("$ref", "type", "description", "encrypted", "enum", "items", "minItems", "properties",
        "required", "additionalProperties", "anyOf", "oneOf", "allOf", "$defs", "definitions")
    if not isinstance(value, dict):
        # serde_json::from_value also accepts an ordered struct. Retain the
        # ordinary MCP object contract unless the caller supplied JsonValue.
        reason = _invalid_type(value, "struct JsonSchema")
        if allow_positional and isinstance(value, list):
            try:
                result = _schema_subset(dict(zip(fields, value, strict=False)), allow_positional=True)
            except ToolInputSchemaError as exc:
                reason = exc.reason
            else:
                if len(value) == len(fields):
                    return result
                expected = (f"struct JsonSchema with {len(fields)} elements" if len(value) < len(fields)
                            else "fewer elements in array")
                reason = f"invalid length {len(value)}, expected {expected}"
        raise ToolInputSchemaError("expected a JSON Schema object", reason=reason)
    result: dict[str, Any] = {}
    for key in fields:
        child = value.get(key)
        # serde Option<T> accepts both absent and null, and skips both on output.
        if child is None:
            continue
        invalid = None
        if key in ("$ref", "description"):
            if not isinstance(child, str):
                invalid = _invalid_type(child, "a string")
        elif key == "type":
            types = child if isinstance(child, list) else [child]
            if not all(isinstance(item, str) and item in _PRIMITIVE_TYPES for item in types):
                invalid = "data did not match any variant of untagged enum JsonSchemaType"
        elif key == "encrypted":
            if not isinstance(child, bool):
                invalid = _invalid_type(child, "a boolean")
        elif key == "minItems":
            if type(child) is not int or not 0 <= child <= 2**64 - 1:
                invalid = "invalid number" if type(child) in (int, float) else _invalid_type(child, "usize")
        elif key in ("enum", "required", *_COMPOSITION_SCHEMA_KEYS):
            if not isinstance(child, list):
                invalid = _invalid_type(child, "a sequence")
            elif key == "required":
                invalid = next((_invalid_type(item, "a string") for item in child if not isinstance(item, str)), None)
            elif key != "enum":
                child = [_schema_subset(item, allow_positional=allow_positional) for item in child]
        elif key == "items":
            child = _schema_subset(child, allow_positional=allow_positional)
        elif key == "additionalProperties":
            if not isinstance(child, bool):
                try:
                    child = _schema_subset(child, allow_positional=allow_positional)
                except ToolInputSchemaError as exc:
                    raise ToolInputSchemaError(str(exc), reason=(
                        "data did not match any variant of untagged enum AdditionalProperties")) from exc
        elif key in ("properties", *_DEFINITION_TABLE_KEYS):
            if not isinstance(child, dict) or not all(isinstance(name, str) for name in child):
                invalid = _invalid_type(child, "a map")
            else:
                child = {name: _schema_subset(item, allow_positional=allow_positional)
                         for name, item in sorted(child.items())}
        if invalid:
            raise ToolInputSchemaError(f"unsupported JSON Schema field: {key}", reason=invalid)
        result[key] = child
    return result


def _normalized_schema_len(value: Any, *, allow_positional: bool) -> int:
    try:
        # The existing Rust JSON encoder preserves compact UTF-8 and float
        # spellings such as 1e-7 / 0.00001 at the byte-budget boundary.
        return len(to_json(_schema_subset(value, allow_positional=allow_positional)))
    except ToolInputSchemaError:
        # compaction.rs treats deserialization failure as length zero; the
        # final deserialization still returns that error, without lossy repair.
        return 0


def _strip_descriptions(value: Any) -> None:
    if isinstance(value, list):
        for child in value:
            _strip_descriptions(child)
    elif isinstance(value, dict):
        value.pop("description", None)
        for child in _schema_children(value, definitions=True):
            _strip_descriptions(child)


def _rewrite_definition_refs(value: Any) -> None:
    if isinstance(value, list):
        for child in value:
            _rewrite_definition_refs(child)
    elif isinstance(value, dict):
        if _local_definition_ref(value.get("$ref")) is not None:
            value.clear()
            return
        for child in _schema_children(value):
            _rewrite_definition_refs(child)


def _drop_definitions(value: Any) -> None:
    _rewrite_definition_refs(value)
    if isinstance(value, dict):
        for key in _DEFINITION_TABLE_KEYS:
            value.pop(key, None)


def _collapse_deep_objects(value: Any, depth: int = 0) -> None:
    if isinstance(value, list):
        for child in value:
            _collapse_deep_objects(child, depth)
    elif isinstance(value, dict):
        if depth >= MAX_COMPACT_TOOL_SCHEMA_DEPTH and any(
            key in value for key in (*_SCHEMA_CHILD_KEYS, "properties", "additionalProperties", "$ref")
        ):
            value.clear()
            return
        for child in _schema_children(value):
            _collapse_deep_objects(child, depth + 1)


def _prune_compositions(value: Any) -> None:
    if isinstance(value, list):
        for child in value:
            _prune_compositions(child)
    elif isinstance(value, dict):
        if any(key in value for key in _COMPOSITION_SCHEMA_KEYS):
            value.clear()
            return
        for child in _schema_children(value):
            _prune_compositions(child)


def parse_tool_input_schema(
    input_schema: Any, *, max_bytes: int = DEFAULT_COMPACT_TOOL_SCHEMA_BYTES, allow_positional: bool = False,
) -> dict[str, Any]:
    """Apply source sanitize → prune → best-effort compact → serde subset."""
    value = _sanitize(deepcopy(input_schema))
    _prune_unreachable_definitions(value)
    for transform in (_strip_descriptions, _drop_definitions, _collapse_deep_objects, _prune_compositions):
        if _normalized_schema_len(value, allow_positional=allow_positional) <= max_bytes:
            break
        transform(value)
    schema = _schema_subset(value, allow_positional=allow_positional)
    if schema.get("type") == "null":
        raise ToolInputSchemaError("tool input schema must not be a singleton null type")
    return schema


def agent_plugin_tool_parameters(name: str, description: str, parameters: dict[str, Any]) -> dict[str, Any]:
    """responses_api.rs's fallback after normalization and namespace renaming."""
    tool = {"name": name, "description": description, "strict": False, "parameters": parameters}
    # ResponsesApiTool itself has no type discriminator; output_schema is
    # skipped and defer_loading is absent. Namespace wrappers are not measured.
    if len(to_json(tool)) > MAX_SERIALIZED_MCP_TOOL_BYTES:
        return {"type": "object", "properties": {}, "additionalProperties": True}
    return parameters


def mcp_tool_spec_bytes(namespace: str, namespace_description: str, name: str,
        description: str, parameters: dict[str, Any]) -> int:
    """handlers/mcp.rs::model_spec_bytes before search/Code Mode/namespace merge."""
    # Each source handler owns a one-tool namespace. Unlike the preceding
    # ResponsesApiTool fallback, both enum discriminators and the namespace
    # description are counted, even for tools sharing the same namespace.
    return len(to_json({"type": "namespace", "name": namespace, "description": namespace_description,
        "tools": [{"type": "function", "name": name, "description": description,
            "strict": False, "parameters": parameters}]}))
