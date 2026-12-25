from __future__ import annotations

import re
import json
from copy import deepcopy
from typing import Any, Iterable

# Aligned with codex-rs/code-mode-protocol/src/description.rs (MCP_TYPESCRIPT_PREAMBLE).
CODE_MODE_MCP_TYPESCRIPT_PREAMBLE = """type Role = "user" | "assistant";
type MetaObject = Record<string, unknown>;
type Annotations = {
  audience?: Role[];
  priority?: number;
  lastModified?: string;
};
type Icon = {
  src: string;
  mimeType?: string;
  sizes?: string[];
  theme?: "light" | "dark";
};
type TextResourceContents = {
  uri: string;
  mimeType?: string;
  _meta?: MetaObject;
  text: string;
};
type BlobResourceContents = {
  uri: string;
  mimeType?: string;
  _meta?: MetaObject;
  blob: string;
};
type TextContent = {
  type: "text";
  text: string;
  annotations?: Annotations;
  _meta?: MetaObject;
};
type ImageContent = {
  type: "image";
  data: string;
  mimeType: string;
  annotations?: Annotations;
  _meta?: MetaObject;
};
type AudioContent = {
  type: "audio";
  data: string;
  mimeType: string;
  annotations?: Annotations;
  _meta?: MetaObject;
};
type ResourceLink = {
  icons?: Icon[];
  name: string;
  title?: string;
  uri: string;
  description?: string;
  mimeType?: string;
  annotations?: Annotations;
  size?: number;
  _meta?: MetaObject;
  type: "resource_link";
};
type EmbeddedResource = {
  type: "resource";
  resource: TextResourceContents | BlobResourceContents;
  annotations?: Annotations;
  _meta?: MetaObject;
};
type ContentBlock =
  | TextContent
  | ImageContent
  | AudioContent
  | ResourceLink
  | EmbeddedResource;
type CallToolResult<TStructured = { [key: string]: unknown }> = {
  _meta?: MetaObject;
  content: ContentBlock[];
  isError?: boolean;
  structuredContent?: TStructured;
  [key: string]: unknown;
};"""


def code_mode_mcp_structured_content_schema(output_schema: Any) -> Any | None:
    """Return the structuredContent schema when output_schema describes an MCP CallToolResult."""
    if not isinstance(output_schema, dict):
        return None
    properties = output_schema.get("properties")
    if not isinstance(properties, dict):
        return None
    if "content" not in properties or "structuredContent" not in properties:
        return None
    return properties.get("structuredContent")


def code_mode_tool_name(schema: dict[str, Any]) -> str:
    """Source tool-name composition and normalize_code_mode_identifier."""
    namespace = schema.get("_minicode_namespace")
    if namespace is not None and namespace.get("top_level"):
        raw = namespace["tool_name"]
    elif namespace is not None:
        prefix, leaf = namespace["name"], namespace["tool_name"]
        raw = prefix + ("" if prefix.endswith("_") or leaf.startswith("_") else "__") + leaf
    else:
        raw = schema["function"]["name"]
    return "".join(character if character in "_$" or character.isascii() and (
        character.isalpha() or index > 0 and character.isdigit()) else "_"
        for index, character in enumerate(raw)) or "_"


def code_mode_tool_description(schema: dict[str, Any], *, tool_description_first: bool) -> str:
    """Keep namespace guidance on both code-cell and nested-search definitions."""
    description = schema["function"]["description"]
    namespace = schema.get("_minicode_namespace")
    namespace_description = namespace["description"].strip() if namespace is not None else ""
    if not namespace_description:
        return description
    return (f"{description}\n\n{namespace_description}" if tool_description_first
        else f"{namespace_description}\n\n{description}")


def code_mode_parameters(parameters: dict[str, Any] | bool) -> str:
    """Render the object actually accepted by tools.name(args), including unions.

    This directory is model input. Positional-looking signatures and an arbitrary
    four-field cutoff caused invalid search calls and omitted delegation prompts.
    ALL_TOOLS retains the complete JSON Schema, including numeric constraints.
    """
    if isinstance(parameters, bool):
        return "unknown" if parameters else "never"
    if "const" in parameters:
        return json.dumps(parameters["const"], ensure_ascii=False)
    if "enum" in parameters:
        return " | ".join(json.dumps(value, ensure_ascii=False) for value in parameters["enum"])
    alternatives = parameters.get("anyOf") or parameters.get("oneOf")
    if alternatives:
        base = {key: value for key, value in parameters.items() if key not in {"anyOf", "oneOf"}}
        return " | ".join(code_mode_parameters({**base, **branch} if isinstance(branch, dict) else branch) for branch in alternatives)
    if intersections := parameters.get("allOf"):
        types = [code_mode_parameters(branch) for branch in intersections]
        return " & ".join(f"({kind})" if " | " in kind else kind for kind in types)
    kind = parameters.get("type", "object" if "properties" in parameters else "unknown")
    if isinstance(kind, list):
        return " | ".join(code_mode_parameters({**parameters, "type": item}) for item in kind)
    if kind == "object" and "properties" in parameters:
        required = parameters.get("required", [])
        fields = [
            f"{name if re.fullmatch(r'[A-Za-z_$][A-Za-z0-9_$]*', name) else json.dumps(name)}"
            f"{'' if name in required else '?'}: {code_mode_parameters(value)}"
            for name, value in parameters["properties"].items()
        ]
        if any(isinstance(value, dict) and value.get("description") for value in parameters["properties"].values()):
            lines = ["{"]
            for (name, value), field in zip(parameters["properties"].items(), fields):
                if isinstance(value, dict):
                    lines.extend(f"  // {line.strip()}" for line in str(value.get("description") or "").splitlines() if line.strip())
                lines.append(f"  {field};")
            lines.append("}")
            return "\n".join(lines)
        return "{ " + ", ".join(fields) + " }"
    if kind == "array":
        return f"Array<{code_mode_parameters(parameters.get('items', {}))}>"
    return "number" if kind == "integer" else kind


def postprocess_tool_schema(schema: dict[str, Any], *, visible_tool_names: Iterable[str]) -> dict[str, Any]:
    """Return a model-facing schema adjusted to the currently visible tools.

    Tool descriptions must not instruct the model to call tools that are not in
    this request's schema. Keep this conservative: remove hard references to
    unavailable tool names, then add a small availability hint to descriptions
    that mention tool routing.
    """

    visible = {str(name) for name in visible_tool_names if str(name).strip()}
    result = deepcopy(schema)
    function = result.get("function")
    if not isinstance(function, dict):
        return result
    description = str(function.get("description") or "")
    if not description:
        return result
    stripped_description = _strip_unavailable_tool_references(description, visible)
    stripped_unavailable_reference = stripped_description != description
    description = stripped_description
    hint = _availability_hint(visible) if stripped_unavailable_reference else ""
    if hint and "Available direct tools:" not in description:
        description = f"{description.rstrip()} {hint}".strip()
    function["description"] = description
    return result


def _strip_unavailable_tool_references(description: str, visible: set[str]) -> str:
    text = description
    known_tool_names = {
        "read_file",
        "write_file",
        "edit_file",
        "list_files",
        "grep_files",
        "glob_files",
        "run_command",
        "web_search",
        "web_fetch",
        "read_artifact",
        "tool_search",
        "request_user_input",
        "task_status",
        "task_stop",
        "send_message",
        "sleep",
        "clock__sleep",
    }
    for name in sorted(known_tool_names - visible, key=len, reverse=True):
        pattern = re.compile(rf"(?<![\w.-]){re.escape(name)}(?![\w.-])")
        text = pattern.sub("an available tool", text)
    if "task" not in visible:
        text = re.sub(
            r"(?i)(\b(?:use|call|invoke|via)\s+)task\b",
            r"\1an available tool",
            text,
        )
        text = re.sub(r"`task`", "an available tool", text)
    return text


def _availability_hint(visible: set[str]) -> str:
    categories: list[str] = []
    workspace = [name for name in ("list_files", "grep_files", "glob_files", "read_file") if name in visible]
    if workspace:
        categories.append("workspace=" + ",".join(workspace))
    web = [name for name in ("web_search", "web_fetch") if name in visible]
    if web:
        categories.append("web=" + ",".join(web))
    deferred = [name for name in ("tool_search",) if name in visible]
    if deferred:
        categories.append("deferred=" + ",".join(deferred))
    if not categories:
        return ""
    return "Available direct tools: " + "; ".join(categories) + "."
