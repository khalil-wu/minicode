"""Source-derived cases from Codex tools/json_schema*_tests.rs at 37103d7.

Expected structures below are source vectors, not snapshots of the Python port.
The boundary tests independently count compact JSON containing only JSON strings.
"""
import json
from copy import deepcopy

import pytest

from backend.mcp.codex_json_schema import (
    ToolInputSchemaError,
    agent_plugin_tool_parameters,
    parse_tool_input_schema,
)


@pytest.mark.parametrize("raw,expected", [
    (True, {"type": "string"}),
    (False, {"type": "string"}),
    ({}, {}),
    ({"description": "Ticket identifier", "title": "Ticket ID"}, {}),
    ({"properties": {"query": {"description": "search query"}}},
        {"type": "object", "properties": {"query": {}}}),
    ({"type": "integer"}, {"type": "integer"}),
    ({"type": "array"}, {"type": "array", "items": {"type": "string"}}),
    ({"additionalProperties": False}, {"type": "object", "properties": {}, "additionalProperties": False}),
    ({"additionalProperties": {"type": "string"}},
        {"type": "object", "properties": {}, "additionalProperties": {"type": "string"}}),
    ({"minimum": 1}, {"type": "number"}),
    ({"multipleOf": 5}, {"type": "number"}),
    ({"enum": ["fast", "safe"]}, {"type": "string", "enum": ["fast", "safe"]}),
    ({"const": "file", "enum": ["ignored"]}, {"type": "string", "enum": ["file"]}),
    ({"const": None}, {"type": "string", "enum": [None]}),
    ({"format": "date-time"}, {"type": "string"}),
    ({"prefixItems": [False]}, {"type": "array", "items": {"type": "string"}}),
    ({"type": ["object", "null"]}, {"type": ["object", "null"], "properties": {}}),
    ({"type": ["array", "null"]}, {"type": ["array", "null"], "items": {"type": "string"}}),
    ({"type": ["bad", 1, "string", "string", "null"]}, {"type": ["string", "string", "null"]}),
    ({"type": ["bad", "string"]}, {"type": "string"}),
    ({"type": "object", "properties": {"nullable": {"type": "null"}}},
        {"type": "object", "properties": {"nullable": {"type": "null"}}}),
    ({"anyOf": [{"type": "string"}, {"type": "null"}]},
        {"anyOf": [{"type": "string"}, {"type": "null"}]}),
    ({"oneOf": [{"type": "string"}, {"type": "number"}]},
        {"oneOf": [{"type": "string"}, {"type": "number"}]}),
    ({"allOf": [{"type": "object"}, {"properties": {"extra": {}}}]},
        {"allOf": [{"type": "object", "properties": {}}, {"type": "object", "properties": {"extra": {}}}]}),
    ({"type": "array", "items": None, "minItems": 0, "maxItems": 5}, {"type": "array", "minItems": 0}),
    ({"type": "object", "properties": None, "required": None, "additionalProperties": None}, {"type": "object"}),
    ({"type": "string", "encrypted": True, "description": "Secret"},
        {"type": "string", "description": "Secret", "encrypted": True}),
    ({"$ref": "#/$defs/Missing", "$defs": ["malformed"]}, {"$ref": "#/$defs/Missing"}),
])
def test_source_normalization_vectors(raw, expected):
    original = deepcopy(raw)
    assert parse_tool_input_schema(raw) == expected
    assert raw == original


@pytest.mark.parametrize("raw", [
    {"type": "null"}, {"type": ["null"]},
    {"type": "object", "properties": []},
    {"type": "array", "items": [{"type": "string"}]},
    {"type": "array", "minItems": -1},
    {"type": "array", "minItems": True},
    {"type": "array", "minItems": 1.0},
    {"type": "array", "minItems": 2**64},
    {"type": "string", "description": 1},
    {"type": "string", "encrypted": 1},
    {"type": "string", "enum": {}},
    {"required": [1]},
    {"$ref": 1},
    {"$ref": "#/$defs/A", "type": "unsupported"},
    {"anyOf": {}},
    {"oneOf": [None]},
    # Invalid subset measures as zero and must not be repaired by pruning the
    # composition or removing its invalid description during compaction.
    {"description": 1, "anyOf": [{"type": "string", "enum": ["x" * 6000]}]},
])
def test_source_subset_errors_are_not_lossily_repaired(raw):
    with pytest.raises(ToolInputSchemaError):
        parse_tool_input_schema(raw)


@pytest.mark.parametrize("raw,reason", [
    (None, "invalid type: null, expected struct JsonSchema"),
    (42, "invalid type: number, expected struct JsonSchema"),
    ({"properties": {"private_field": 7}}, "invalid type: number, expected struct JsonSchema"),
    ({"properties": "private_payload"}, "invalid type: string, expected a map"),
    ({"required": 4}, "invalid type: number, expected a sequence"),
    ({"required": [7]}, "invalid type: number, expected a string"),
    ({"$ref": 1}, "invalid type: number, expected a string"),
    ({"type": "array", "minItems": -1}, "invalid number"),
    ({"type": "array", "minItems": []}, "invalid type: sequence, expected usize"),
    ({"type": "string", "encrypted": 2}, "invalid type: number, expected a boolean"),
    ({"$ref": "private_payload", "type": "private_field"},
     "data did not match any variant of untagged enum JsonSchemaType"),
    ({"additionalProperties": 2}, "data did not match any variant of untagged enum AdditionalProperties"),
    ({"type": "null"}, "tool input schema must not be a singleton null type"),
    ({"items": [{}]}, "invalid type: map, expected a string"),
    ([], "invalid length 0, expected struct JsonSchema with 15 elements"),
    ([None] * 16, "invalid length 16, expected fewer elements in array"),
])
def test_dynamic_schema_errors_keep_mcp_diagnostics_and_omit_argument_values(raw, reason):
    with pytest.raises(ToolInputSchemaError) as direct:
        parse_tool_input_schema(raw)
    with pytest.raises(ToolInputSchemaError) as wire:
        parse_tool_input_schema(raw, allow_positional=True)
    assert str(wire.value) == str(direct.value)
    assert wire.value.reason == reason
    assert "private_" not in repr(wire.value) + wire.value.reason


def test_positional_json_schema_decoding_is_opt_in_and_preserves_the_raw_entry():
    raw = {"items": [None, "integer", "Count"] + [None] * 12}
    original = deepcopy(raw)
    with pytest.raises(ToolInputSchemaError, match="expected a JSON Schema object"):
        parse_tool_input_schema(raw)
    assert parse_tool_input_schema(raw, allow_positional=True) == {
        "type": "array", "items": {"type": "integer", "description": "Count"},
    }
    assert parse_tool_input_schema([None] * 15, allow_positional=True) == {}
    assert raw == original


def test_source_ref_reachability_including_cycles_escaped_and_nested_pointers():
    raw = {"type": "object", "properties": {
        "description": {"$ref": "#/$defs/User%20Name/properties/name"},
        "$defs": {"$ref": "#/%24defs/Profile%7E0Name"},
        "definitions": {"$ref": "#/definitions/a~1b"},
        "dangling": {"$ref": "#/$defs/Missing"},
        "remote": {"$ref": "https://example.com/schema.json"},
        "invalid": {"$ref": "#/$defs/Unused/bad~2token"},
        "invalid_utf8": {"$ref": "#/$defs/%FF"},
    }, "$defs": {
        "User Name": {"type": "object", "properties": {"name": {"$ref": "#/$defs/Profile%7E0Name"}}},
        "Profile~Name": {"type": "object", "properties": {"next": {"$ref": "#/$defs/User%20Name"}}},
        "Unused": {"type": "string"},
    }, "definitions": {"a/b": {"type": "integer"}, "Unused": {"type": "string"}}}
    expected = deepcopy(raw)
    del expected["$defs"]["Unused"]
    del expected["definitions"]["Unused"]
    assert parse_tool_input_schema(raw) == expected


def test_references_in_enum_instances_follow_source_outer_and_definition_walks():
    raw = {"type": "object", "properties": {
        "picked": {"$ref": "#/$defs/Picked"},
        "literal": {"enum": [{"$ref": "#/$defs/Unused"}]},
    }, "$defs": {
        "Picked": {"enum": [{"$ref": "#/$defs/Reachable"}]},
        "Reachable": {"type": "string"},
        "Unused": {"type": "string"},
    }}
    result = parse_tool_input_schema(raw)
    assert set(result["$defs"]) == {"Picked", "Reachable"}
    assert result["properties"]["literal"]["enum"] == [{"$ref": "#/$defs/Unused"}]


def _many_properties(count):
    return {f"field_{index:03}": {"type": "string"} for index in range(count)}


def test_source_budget_ignores_dropped_metadata_and_unreachable_definitions():
    raw = {"type": "object", "description": "retain", "properties": {
        "event": {"type": "object", "title": "x" * 5500, "properties": {
            "recurrence": {"type": "object", "examples": [{"payload": "x" * 5500}], "properties": {
                "pattern": {"type": "string", "title": "Recurrence pattern"}}}}}},
        "$defs": {"Unused": {"type": "object", "properties": _many_properties(300)}}}
    assert parse_tool_input_schema(raw) == {"type": "object", "description": "retain", "properties": {
        "event": {"type": "object", "properties": {"recurrence": {"type": "object", "properties": {
            "pattern": {"type": "string"}}}}}}}


def test_source_compaction_strips_only_schema_descriptions_then_stops():
    raw = {"type": "object", "description": "x" * 5500, "properties": {
        "description": {"type": "string", "description": "property hint"},
        "metadata": {"$ref": "#/$defs/metadata"},
        "choice": {"enum": [{"description": "literal", "id": 1}]},
    }, "$defs": {"metadata": {"type": "string", "description": "Metadata value"}}}
    assert parse_tool_input_schema(raw) == {"type": "object", "properties": {
        "description": {"type": "string"}, "metadata": {"$ref": "#/$defs/metadata"},
        "choice": {"type": "string", "enum": [{"description": "literal", "id": 1}]},
    }, "$defs": {"metadata": {"type": "string"}}}


def test_source_compaction_stops_after_dropping_definitions():
    event = {"type": "object", "properties": {"recurrence": {"type": "object", "properties": {
        "pattern": {"type": "object", "properties": {"leaf": {"type": "string"}}}}}}}
    raw = {"type": "object", "description": "x" * 5500,
        "properties": {"event": event, "metadata": {"$ref": "#/$defs/metadata"}},
        "$defs": {"metadata": {"type": "object", "properties": _many_properties(300)}}}
    assert parse_tool_input_schema(raw) == {"type": "object", "properties": {"event": event, "metadata": {}}}


def test_source_depth_counts_schema_children_but_not_composition_array_container():
    nested = {"type": "object", "properties": {"nested": {"type": "object", "properties": _many_properties(300)}}}
    raw = {"type": "object", "properties": {
        "object_parent": {"type": "object", "properties": {"complex": nested, "scalar": {"type": "string"}}},
        "array_parent": {"type": "array", "items": nested},
        "map_parent": {"type": "object", "additionalProperties": nested},
        "union_parent": {"anyOf": [nested, {"type": "string"}]},
    }}
    collapsed = {"type": "object", "properties": {"nested": {}}}
    assert parse_tool_input_schema(raw) == {"type": "object", "properties": {
        "object_parent": {"type": "object", "properties": {"complex": collapsed, "scalar": {"type": "string"}}},
        "array_parent": {"type": "array", "items": collapsed},
        "map_parent": {"type": "object", "properties": {}, "additionalProperties": collapsed},
        "union_parent": {"anyOf": [collapsed, {"type": "string"}]},
    }}


@pytest.mark.parametrize("key", ["anyOf", "oneOf", "allOf"])
def test_source_composition_pruning_is_last_resort(key):
    raw = {"type": "object", "properties": {"choice": {key: [{"type": "string", "enum": ["x" * 5500]}]}}}
    assert parse_tool_input_schema(raw) == {"type": "object", "properties": {"choice": {}}}


@pytest.mark.parametrize("byte_count", [4999, 5000, 5001])
def test_normalized_schema_budget_is_utf8_bytes_with_inclusive_limit(byte_count):
    raw = {"type": "object", "description": "", "properties": {}}
    base = len(json.dumps(raw, ensure_ascii=False, separators=(",", ":")).encode())
    remaining = byte_count - base
    raw["description"] = "界" * (remaining // 3) + "x" * (remaining % 3)
    assert len(json.dumps(raw, ensure_ascii=False, separators=(",", ":")).encode()) == byte_count
    result = parse_tool_input_schema(raw)
    assert ("description" in result) is (byte_count <= 5000)


@pytest.mark.parametrize("byte_count", [7999, 8000, 8001])
def test_agent_tool_budget_measures_full_renamed_tool_after_best_effort_compaction(byte_count):
    tool = {"name": "leaf", "description": "", "strict": False,
        "parameters": {"type": "object", "properties": {"": {"type": "string"}}}}
    base = len(json.dumps(tool, ensure_ascii=False, separators=(",", ":")).encode())
    remaining = byte_count - base
    property_name = "界" * (remaining // 3) + "x" * (remaining % 3)
    raw = {"type": "object", "properties": {property_name: {"type": "string"}}}
    normalized = parse_tool_input_schema(raw)
    assert normalized == raw  # the 5000-byte pass is explicitly best-effort
    tool["parameters"] = normalized
    assert len(json.dumps(tool, ensure_ascii=False, separators=(",", ":")).encode()) == byte_count
    projected = agent_plugin_tool_parameters("leaf", "", normalized)
    assert projected == (raw if byte_count <= 8000 else {"type": "object", "properties": {}, "additionalProperties": True})
    if byte_count == 8000:
        assert agent_plugin_tool_parameters("leaf_renamed", "", normalized)["additionalProperties"] is True


def test_flat_large_ordinary_schema_is_not_a_hard_cap_or_agent_fallback():
    raw = {"type": "object", "properties": _many_properties(1024)}
    result = parse_tool_input_schema(raw)
    assert result == raw
    assert len(json.dumps(result, separators=(",", ":"))) > 8000
    assert list(result["properties"]) == sorted(result["properties"])
