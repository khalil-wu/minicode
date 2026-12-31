"""Native exec/wait prompt composition from the pinned Codex Code Mode owner."""
from __future__ import annotations

import json
from pathlib import Path

from backend.tools.source_json_schema_types import normalize_identifier, render_json_schema_to_typescript

_ASSETS = json.loads(Path(__file__).with_name("source-code-mode-descriptions.json").read_text())
EXEC_GRAMMAR = Path(__file__).with_name("source-code-mode-exec-grammar.txt").read_text()
DEFAULT_EXEC_YIELD_TIME_MS = 30_000


def code_mode_messages(policy):
    messages = policy.model_messages or {}
    return ((messages.get("tools") or {}).get("code_mode") or {})


def _selected(value, fallback):
    return fallback if value is None else value


def wait_description(policy=None):
    override = (code_mode_messages(policy).get("wait") or {}).get("description") if policy is not None else None
    return _selected(override, "Waits on a yielded `exec` cell and returns new output or completion.\n" + _ASSETS["WAIT_DESCRIPTION_TEMPLATE"].strip())


def wait_parameters(policy=None):
    parameters = {"type": "object", "properties": {
        "cell_id": {"type": "string", "description": "Identifier of the running exec cell."},
        "max_tokens": {"type": "number", "description": "Output token budget for this wait call. Defaults to 10000 tokens."},
        "terminate": {"type": "boolean", "description": "True stops the running exec cell; false or omitted waits for output."},
        "yield_time_ms": {"type": "number", "description": "Wait before yielding more output. Defaults to 10000 ms."},
    }, "required": ["cell_id"], "additionalProperties": False}
    override = (code_mode_messages(policy).get("wait") or {}).get("parameters") if policy is not None else None
    if override is not None:
        from backend.tools.mcp_tools import _catalog_parameter_schema
        try:
            candidate = json.loads(override)
            if not isinstance(candidate, dict) or candidate.get("type") != "object":
                raise ValueError("schema must declare an object type")
            parameters = _catalog_parameter_schema(candidate)
        except (TypeError, ValueError):
            pass
    return parameters


def raw_tool_name(schema):
    namespace = schema.get("_minicode_namespace")
    if namespace is not None:
        prefix, leaf = namespace["name"], namespace["tool_name"]
        if not prefix or prefix == "functions":
            return leaf
        return prefix + ("" if prefix.endswith("_") or leaf.startswith("_") else "__") + leaf
    return schema["function"]["name"]


def public_tool_name(schema):
    return normalize_identifier(raw_tool_name(schema))


def select_nested_schemas(schemas):
    """Codex 49173, core/src/tools/spec_plan.rs::code_mode_tools, in registration order."""
    selected = []
    seen = set()
    for schema in schemas:
        raw_name = raw_tool_name(schema)
        if raw_name in {"exec", "wait"}:
            continue
        name = normalize_identifier(raw_name)
        if name not in seen:
            seen.add(name)
            selected.append(schema)
    return selected


def _mcp_structured_schema(output):
    if not isinstance(output, dict) or not isinstance(output.get("properties"), dict):
        return None
    properties = output["properties"]
    content = properties.get("content")
    if not isinstance(content, dict) or content.get("type") != "array" or not isinstance(content.get("items"), dict) or content["items"].get("type") != "object":
        return None
    if not isinstance(properties.get("isError"), dict) or properties["isError"].get("type") != "boolean":
        return None
    if not isinstance(properties.get("_meta"), dict) or properties["_meta"].get("type") != "object":
        return None
    return properties.get("structuredContent", True)


def render_tool_declaration(schema, *, input_schema_max_bytes=None, description=None):
    function = schema["function"]
    name = public_tool_name(schema)
    freeform = schema.get("_minicode_freeform") is not None
    mcp_budget = (schema.get("_minicode_namespace") or {}).get("mcp_input_schema_max_bytes")
    input_type = "string" if freeform else render_json_schema_to_typescript(function.get("parameters"),
        max(16_000, input_schema_max_bytes or 0, mcp_budget or 0))
    output = schema.get("_minicode_output_schema")
    structured = _mcp_structured_schema(output)
    if structured is not None:
        result_type = render_json_schema_to_typescript(structured)
        output_type = "CallToolResult" if result_type == "unknown" else f"CallToolResult<{result_type}>"
    else:
        output_type = render_json_schema_to_typescript(output) if output is not None else "unknown"
    if description is None:
        description = _ASSETS["TOOL_SEARCH_GUIDANCE"] if function["name"] == "tool_search" else function.get("description", "")
    declaration = f"declare const tools: {{ {name}({'input' if freeform else 'args'}: {input_type}): Promise<{output_type}>; }};"
    return f"{description}\n\nexec tool declaration:\n```ts\n{declaration}\n```"


def namespace_prefixes(policy, registry):
    raw = ((policy.model_messages or {}).get("tools") or {}).get("indirect_description_prefixes") or {}
    prefixes = {namespace: (value.strip(), f"namespaces.{namespace}") for namespace, value in (raw.get("namespaces") or {}).items()}
    for tool in registry.get_tools():
        namespace = getattr(tool, "model_namespace", None)
        server = getattr(tool, "_server_name", None)
        if not namespace or server not in (raw.get("mcp_servers") or {}):
            continue
        value = raw["mcp_servers"][server].strip()
        if namespace in prefixes and prefixes[namespace][0] != value:
            raise ValueError(f"Conflicting indirect description prefixes for namespace `{namespace}`: `{prefixes[namespace][1]}` and `mcp_servers.{server}`")
        prefixes[namespace] = (value, f"mcp_servers.{server}")
    return {namespace: value for namespace, (value, _) in prefixes.items() if value}


def runtime_tool_description(schema, policy, *, prefixes=None):
    namespace = schema.get("_minicode_namespace") or {}
    description = (_ASSETS["TOOL_SEARCH_GUIDANCE"] if schema["function"]["name"] == "tool_search"
        else schema["function"].get("description", ""))
    if namespace.get("description", "").strip():
        description += "\n\n" + namespace["description"].strip()
    description = render_tool_declaration(schema, input_schema_max_bytes=policy.code_mode_input_schema_max_bytes, description=description)
    prefix = (prefixes or {}).get(namespace.get("name") or "functions")
    return f"{prefix}\n\n{description}" if prefix else description


def build_exec_description(policy=None, *, enabled_schemas=(), prefixes=None):
    messages = code_mode_messages(policy) if policy is not None else {}
    code_mode_only = bool(policy is not None and policy.code_mode_only)
    yield_time = policy.default_exec_yield_time_ms if policy is not None else DEFAULT_EXEC_YIELD_TIME_MS
    hidden_image_detail = policy.image_detail_hidden if policy is not None else False
    image = _ASSETS["UNIFIED_IMAGE_HELPER_DESCRIPTION" if hidden_image_detail else "LEGACY_IMAGE_HELPER_DESCRIPTION"]
    template = _selected((messages.get("exec") or {}).get("description"), _ASSETS["EXEC_DESCRIPTION_TEMPLATE"])
    description = template.replace("{{ default_exec_yield_time_ms }}", str(yield_time)).replace("{{ image_helper }}", image)
    sections = [description] if description else []
    guidance = _ASSETS["DEFERRED_NESTED_TOOLS_GUIDANCE"]
    if not code_mode_only and policy is not None and policy.code_mode_tool_search_enabled:
        guidance += "\n\n" + _ASSETS["TOOL_SEARCH_GUIDANCE"]
    guidance = _selected(messages.get("deferred_nested_tools_guidance"), guidance)
    if guidance:
        sections.append(guidance)
    if not code_mode_only:
        return "\n\n".join(sections)
    preamble = _selected(messages.get("mcp_typescript_preamble"), _ASSETS["MCP_TYPESCRIPT_PREAMBLE"])
    if preamble:
        sections.append(f"Shared MCP Types:\n```ts\n{preamble}\n```")
    selected_schemas = select_nested_schemas(enabled_schemas)
    namespaces = {}
    for schema in selected_schemas:
        namespace = schema.get("_minicode_namespace")
        if namespace and not namespace.get("top_level") and not namespaces.get(namespace["name"]):
            # spec_plan.rs::code_mode_namespace_descriptions keeps the first nonempty description.
            namespaces[namespace["name"]] = namespace["description"].strip()
    prefixes = prefixes or {}
    for name, prefix in prefixes.items():
        namespaces[name] = f"{prefix}\n\n{namespaces[name]}" if namespaces.get(name) else prefix
    entries = []
    current_namespace = None

    def group(schema):
        metadata = schema.get("_minicode_namespace") or {}
        namespace = None if metadata.get("top_level") else metadata.get("name")
        if not namespace and "functions" in prefixes:
            namespace = "functions"
        return namespace if namespace in namespaces else None

    for schema in sorted(selected_schemas, key=lambda item: (group(item) is not None, group(item) or "",
            (item.get("_minicode_namespace") or {}).get("tool_name", item["function"]["name"]), raw_tool_name(item))):
        raw_name = raw_tool_name(schema)
        name = normalize_identifier(raw_name)
        namespace = group(schema)
        if namespace != current_namespace and namespace is not None and namespaces[namespace].strip():
            entries.append(f"## {namespace}\n{namespaces[namespace].strip()}")
        current_namespace = namespace
        heading = f"### `{name}`" + (f" (`{raw_name}`)" if name != raw_name else "")
        sample = render_tool_declaration(schema, input_schema_max_bytes=policy.code_mode_input_schema_max_bytes).strip()
        entries.append(heading + ("\n" + sample if sample else ""))
    if entries:
        sections.append("\n\n".join(entries))
    return "\n\n".join(sections)
