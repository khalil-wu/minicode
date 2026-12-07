"""Code Mode TypeScript renderer from code-mode-protocol/src/json_schema_types.rs."""
from __future__ import annotations

import json
import re
from urllib.parse import unquote_to_bytes

DEFAULT_INPUT_SCHEMA_MAX_BYTES = 16_000
_RENDERABLE = frozenset({"const", "enum", "anyOf", "oneOf", "allOf", "type", "properties",
    "additionalProperties", "required", "items", "prefixItems"})


def normalize_identifier(value: str) -> str:
    return "".join(character if character in "_$" or character.isascii() and (
        character.isalpha() or index > 0 and character.isdigit()) else "_"
        for index, character in enumerate(value)) or "_"


def _literal(value) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), sort_keys=True)


def _literal_bound(value) -> int:
    if value is None:
        return 4
    if isinstance(value, bool):
        return 4 if value else 5
    if isinstance(value, str):
        return len(value.encode()) * 6 + 2
    if isinstance(value, list):
        return 2 + sum(1 + _literal_bound(item) for item in value)
    if isinstance(value, dict):
        return 2 + sum(4 + len(key.encode()) * 6 + _literal_bound(item) for key, item in value.items())
    return len(_literal(value))


class _Renderer:
    def __init__(self, root, budget):
        self.root = root
        self.nested_resource_depth = 0
        self.active_refs = {}
        self.remaining_refs = 32
        self.remaining_work = budget * 4
        self.exhausted = False

    def consume(self, text):
        size = len(text.encode())
        if size > self.remaining_work:
            self.exhausted = True
            return False
        self.remaining_work -= size
        return True

    def render(self, schema):
        if self.exhausted:
            return "unknown"
        nested = schema is not self.root and isinstance(schema, dict) and "$id" in schema
        self.nested_resource_depth += int(nested)
        rendered = "unknown" if schema is True else "never" if schema is False else self.render_map(schema) if isinstance(schema, dict) else "unknown"
        self.nested_resource_depth -= int(nested)
        return rendered if self.consume(rendered) else "unknown"

    def render_literal(self, value):
        if _literal_bound(value) > self.remaining_work:
            self.exhausted = True
            return "unknown"
        return _literal(value)

    def render_map(self, schema):
        if self.exhausted:
            return "unknown"
        if "$ref" in schema:
            return self.render_ref(schema)
        if "const" in schema:
            return self.render_literal(schema["const"])
        if isinstance(schema.get("enum"), list):
            values = []
            for item in schema["enum"]:
                value = self.render_literal(item)
                if self.exhausted or not self.consume(value):
                    return "unknown"
                values.append(value)
            if values:
                return " | ".join(values)
        for key in ("anyOf", "oneOf", "allOf"):
            if isinstance(schema.get(key), list) and schema[key]:
                values = [self.render(item) for item in schema[key]]
                if key == "allOf":
                    values = [f"({item})" if " | " in item else item for item in values]
                return (" & " if key == "allOf" else " | ").join(values) if not self.exhausted else "unknown"
        kind = schema.get("type")
        if isinstance(kind, list):
            values = [self.render_type(schema, item) for item in kind if isinstance(item, str)]
            if values:
                return " | ".join(values)
        elif isinstance(kind, str):
            return self.render_type(schema, kind)
        if any(key in schema for key in ("properties", "additionalProperties", "required")):
            return self.render_object(schema)
        if any(key in schema for key in ("items", "prefixItems")):
            return self.render_array(schema)
        return "unknown"

    def render_ref(self, schema):
        referenced = "unknown"
        ref = schema.get("$ref")
        if self.nested_resource_depth == 0 and isinstance(ref, str) and ref.startswith("#"):
            fragment = ref[1:]
            try:
                if re.search(r"%(?![0-9a-fA-F]{2})", fragment):
                    raise ValueError("invalid percent encoding")
                pointer = unquote_to_bytes(fragment).decode()
                if pointer and not pointer.startswith("/"):
                    raise ValueError("not a local JSON pointer")
                target = self.root
                for segment in pointer.split("/")[1:]:
                    segment = segment.replace("~1", "/").replace("~0", "~")
                    if isinstance(target, list):
                        # serde_json::Value::pointer rejects signed and zero-padded array indices.
                        if not re.fullmatch(r"0|[1-9][0-9]*", segment):
                            raise ValueError("invalid JSON pointer array index")
                        target = target[int(segment)]
                    else:
                        target = target[segment]
                active = self.active_refs.get(pointer, 0)
                if active < 2 and self.remaining_refs > 0:
                    self.remaining_refs -= 1
                    self.active_refs[pointer] = active + 1
                    referenced = self.render(target)
                    if active:
                        self.active_refs[pointer] = active
                    else:
                        self.active_refs.pop(pointer, None)
            except (ValueError, UnicodeError, KeyError, TypeError, IndexError):
                pass
        if self.exhausted:
            return "unknown"
        siblings = {key: value for key, value in schema.items() if key not in {"$ref", "$defs", "definitions"}}
        if not _RENDERABLE.intersection(siblings):
            return referenced
        sibling = self.render_map(siblings)
        return sibling if referenced == "unknown" else referenced if sibling == "unknown" else f"({referenced}) & ({sibling})"

    def render_type(self, schema, kind):
        if kind in {"number", "integer"}:
            return "number"
        if kind in {"string", "boolean", "null"}:
            return kind
        if kind == "array":
            return self.render_array(schema)
        if kind == "object":
            return self.render_object(schema)
        return "unknown"

    def render_array(self, schema):
        if "items" in schema:
            value = self.render(schema["items"])
            return f"Array<{value}>" if not self.exhausted else "unknown"
        items = schema.get("prefixItems")
        if isinstance(items, list) and items:
            values = [self.render(item) for item in items]
            return "[" + ", ".join(values) + "]" if not self.exhausted else "unknown"
        return "unknown[]"

    def render_object(self, schema):
        properties = schema.get("properties")
        properties = properties if isinstance(properties, dict) else {}
        required = schema.get("required") or []
        multiline = any(isinstance(value, dict) and isinstance(value.get("description"), str)
            and value["description"] for value in properties.values())
        lines = []
        prefix = "  " if multiline else ""

        def append(line):
            if not self.consume(line):
                return False
            lines.append(line)
            return True

        if multiline and not append("{"):
            return "unknown"
        for name, value in sorted(properties.items()):
            if multiline and isinstance(value, dict) and isinstance(value.get("description"), str):
                for line in value["description"].splitlines():
                    line = line.strip()
                    if line and not append(f"  // {line}"):
                        return "unknown"
            if len(name.encode()) > self.remaining_work:
                self.exhausted = True
                return "unknown"
            property_name = name if normalize_identifier(name) == name else _literal(name)
            property_type = self.render(value)
            if self.exhausted or not append(f"{prefix}{property_name}{'' if name in required else '?'}: {property_type};"):
                return "unknown"
        additional = schema.get("additionalProperties", True if not properties else False)
        if additional is not False:
            property_type = "unknown" if additional is True else self.render(additional)
            if self.exhausted or not append(f"{prefix}[key: string]: {property_type};"):
                return "unknown"
        if multiline:
            return "\n".join(lines) if append("}") else "unknown"
        return "{ " + " ".join(lines) + " }" if lines else "{}"


def render_json_schema_to_typescript(schema, max_bytes=DEFAULT_INPUT_SCHEMA_MAX_BYTES):
    renderer = _Renderer(schema, max_bytes)
    value = renderer.render(schema)
    return value if len(value.encode()) <= max_bytes else "unknown"
