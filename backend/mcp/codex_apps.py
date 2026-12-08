"""Model metadata ported from Codex's host-owned Apps MCP conversion.

Source: codex-rs/codex-mcp/src/{codex_apps.rs,rmcp_client.rs},
codex-rs/rmcp-client/src/rmcp_client.rs and
codex-rs/utils/plugins/src/mcp_connector.rs at
37103d7f01e82162472c6fba7b4088d5a1303321 (Apache-2.0).
Raw server/tool identities remain the protocol and approval identities.
"""
from __future__ import annotations

from collections.abc import Mapping, Sequence
from copy import deepcopy
from dataclasses import dataclass
from typing import Any

CODEX_APPS_MCP_SERVER_NAME = "codex_apps"
MAX_PLUGIN_PROVENANCE_BYTES = 1_024
_SOURCE_WHITESPACE = "\t\n\v\f\r \u0085\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000"
UNTRUSTED_CONNECTOR_META_KEYS = frozenset({
    "connector_id", "connector_name", "connector_display_name",
    "connector_description", "connectorDescription",
})


def trim_source_whitespace(value: str) -> str:
    """Rust str::trim uses Unicode White_Space, excluding U+001C through U+001F."""
    return value.strip(_SOURCE_WHITESPACE)


def add_plugin_provenance_to_description(description: str, plugin_names: Sequence[str]) -> str:
    """rmcp_client.rs::add_plugin_provenance_to_tool, preserving whole UTF-8 names."""
    if not plugin_names:
        return description
    plural = "" if len(plugin_names) == 1 else "s"
    note = f"This tool is part of plugin{plural} "
    shown = 0
    for index, name in enumerate(plugin_names):
        separator = "" if index == 0 else ", "
        remaining = len(plugin_names) - index - 1
        ending = "." if remaining == 0 else f", and {remaining} more."
        if len((note + separator + name + "``" + ending).encode("utf-8")) > MAX_PLUGIN_PROVENANCE_BYTES:
            break
        note += f"{separator}`{name}`"
        shown += 1
    if shown == 0:
        note = f"This tool is part of {len(plugin_names)} plugin{plural}."
    elif shown < len(plugin_names):
        note += f", and {len(plugin_names) - shown} more."
    else:
        note += "."
    description = trim_source_whitespace(description)
    if not description:
        return note
    separator = " " if description.endswith((".", "!", "?")) else ". "
    return description + separator + note


def meta_string(meta: Mapping[str, Any], key: str) -> str | None:
    value = meta.get(key)
    if not isinstance(value, str):
        return None
    return trim_source_whitespace(value) or None


def sanitize_name(name: str) -> str:
    """mcp_connector.rs::sanitize_name, including its empty-slug fallback."""
    value = "".join(c.lower() if c.isascii() and c.isalnum() else "_" for c in name)
    return value.strip("_") or "app"


def normalize_codex_apps_tool_title(connector_name: str | None, value: str) -> str:
    connector_name = trim_source_whitespace(connector_name) if connector_name is not None else ""
    prefix = f"{connector_name}_"
    if connector_name and value.startswith(prefix) and len(value) > len(prefix):
        return value[len(prefix):]
    return value


def normalize_codex_apps_callable_name(tool_name: str, connector_id: str | None,
                                      connector_name: str | None) -> str:
    tool_name = sanitize_name(tool_name)
    for connector in (connector_name, connector_id):
        if connector is not None:
            prefix = sanitize_name(trim_source_whitespace(connector))
            if tool_name.startswith(prefix) and len(tool_name) > len(prefix):
                return tool_name[len(prefix):]
    return tool_name


def normalize_codex_apps_callable_namespace(server_name: str, connector_name: str | None) -> str:
    return (f"{server_name}__{sanitize_name(connector_name)}"
            if connector_name is not None else server_name)


@dataclass(frozen=True, slots=True)
class ListedToolModelInfo:
    callable_namespace: str
    callable_name: str
    namespace_description: str | None
    title: str | None
    meta: dict[str, Any]
    connector_id: str | None = None
    connector_name: str | None = None
    connector_description: str | None = None

    def raw_namespace_identity(self, server_name: str) -> str:
        return f"{server_name}\0{self.callable_namespace}\0{self.connector_id or ''}"

    def raw_tool_identity(self, server_name: str, raw_tool_name: str) -> str:
        return f"{self.raw_namespace_identity(server_name)}\0{self.callable_name}\0{raw_tool_name}"


def tool_info_from_listed_tool(server_name: str, server_instructions: str | None,
                               tool: Any) -> ListedToolModelInfo:
    """Convert one raw listing without mutating the transport/catalog snapshot."""
    raw_meta = tool.get("meta") if isinstance(tool, Mapping) else getattr(tool, "meta", None)
    meta = deepcopy(dict(raw_meta)) if isinstance(raw_meta, Mapping) else {}
    tool_name = tool.get("name", "") if isinstance(tool, Mapping) else tool.name
    title = tool.get("title") if isinstance(tool, Mapping) else getattr(tool, "title", None)
    title = title if isinstance(title, str) else None
    if server_name != CODEX_APPS_MCP_SERVER_NAME:
        return ListedToolModelInfo(server_name, tool_name, server_instructions, title,
            {key: value for key, value in meta.items() if key not in UNTRUSTED_CONNECTOR_META_KEYS})
    connector_id = meta_string(meta, "connector_id")
    connector_name = meta_string(meta, "connector_name") or meta_string(meta, "connector_display_name")
    connector_description = meta_string(meta, "connector_description") or meta_string(meta, "connectorDescription")
    has_connector_metadata = any(value is not None for value in (
        connector_id, connector_name, connector_description))
    return ListedToolModelInfo(
        normalize_codex_apps_callable_namespace(server_name, connector_name),
        normalize_codex_apps_callable_name(tool_name, connector_id, connector_name),
        connector_description if has_connector_metadata else server_instructions,
        normalize_codex_apps_tool_title(connector_name, title) if title is not None else None,
        meta, connector_id, connector_name, connector_description,
    )
