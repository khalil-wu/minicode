"""
Dynamic MCP tool registration.

This module exposes MCP server tools through the main ToolRegistry so the
agent can call them like built-in tools. Tool names follow:
    mcp__{server_name}__{tool_name}
"""

from __future__ import annotations

import base64
import asyncio
import copy
import hashlib
import logging
import json
import re
import time
from collections import OrderedDict
from collections.abc import Mapping
from dataclasses import dataclass, replace
from threading import Lock
from typing import Any

from backend.mcp.codex_json_schema import (
    DEFAULT_COMPACT_TOOL_SCHEMA_BYTES,
    MAX_AGENT_PLUGIN_MCP_SPEC_BYTES,
    MAX_AGENT_PLUGIN_MCP_TOTAL_BYTES,
    ToolInputSchemaError,
    agent_plugin_tool_parameters,
    mcp_tool_spec_bytes,
    parse_tool_input_schema,
)

CONFIRMATION_POLICIES_META_KEY = "openai/confirmation_policies"


def is_node_repl_backed_server(server_name: str) -> bool:
    """Returns whether a raw MCP server name identifies a Node REPL-backed server."""
    return server_name in {"node_repl", "cua_repl"}


def is_node_repl_backed_connector(server_name: str, connector_id: str | None = None) -> bool:
    """Returns whether an MCP server or registered connector is Node REPL-backed."""
    return is_node_repl_backed_server(server_name) or (
        server_name == "codex_apps" and connector_id == "connector_openai_browser"
    )


def _is_guardian_session(context: Any | None) -> bool:
    if context is None:
        return False
    run_source = str(getattr(getattr(context, "run_context", None), "session_source", "") or "").strip().lower()
    if run_source == "guardian" or run_source.startswith("guardian"):
        return True
    metadata = getattr(context, "metadata", None)
    if isinstance(metadata, Mapping):
        meta_source = str(metadata.get("internal_session_source") or "").strip().lower()
        if meta_source == "guardian" or meta_source.startswith("guardian"):
            return True
    return False


def build_confirmation_policies_request_meta(
    context: Any | None,
    server_name: str,
    connector_id: str | None = None,
) -> dict[str, str] | None:
    """Build confirmation-policy metadata for eligible actor MCP calls.

    Policies follow the issuing step's model snapshot, including across approval
    waits. REPL-backed connectors receive them; Guardian sessions are excluded.
    Eligible calls receive an empty object when no policies are configured so
    runtimes clear startup defaults, and text stays verbatim so runtimes own
    blank-value fallback.
    """
    if not is_node_repl_backed_connector(server_name, connector_id) or _is_guardian_session(context):
        return None
    policies: dict[str, str] = {}
    model_execution = getattr(context, "model_execution", None) if context is not None else None
    model_info = getattr(model_execution, "model_info", None) if model_execution is not None else None
    model_messages = getattr(model_info, "model_messages", None) if model_info is not None else None
    raw_policies = (
        model_messages.get("confirmation_policies")
        if isinstance(model_messages, Mapping)
        else None
    )
    if isinstance(raw_policies, Mapping):
        for name in ("browser_use", "computer_use"):
            policy = raw_policies.get(name)
            if isinstance(policy, str):
                policies[name] = policy
    return policies


@dataclass(frozen=True, slots=True)
class MCPAcceptedResultIdentity:
    """Actual registered executor identity; never decoded from MCP wire data."""
    server: str
    tool: str

from jsonschema.exceptions import SchemaError
from jsonschema.validators import validator_for

from backend.artifact.store import ArtifactStore
from backend.mcp.client import MCPCallResult, MCPClient, MCPToolDef, build_mcp_request_owner
from backend.mcp.codex_apps import add_plugin_provenance_to_description, meta_string, tool_info_from_listed_tool, trim_source_whitespace
from backend.permissions.patterns import legacy_mcp_allow_aliases, mcp_policy_identity
from backend.tools.base import (
    BaseTool,
    PermissionLevel,
    TOOL_SIDE_EFFECT_DESTRUCTIVE,
    TOOL_SIDE_EFFECT_EXTERNAL,
    TOOL_SIDE_EFFECT_NONE,
    ToolResult,
    ToolSchema,
)
from backend.tools.registry import ToolRegistry

logger = logging.getLogger(__name__)


# Workspace activation creates fresh registries for recurring MCP catalogs.
# Remember only successful schema checks, never tools, permissions or schema text.
_VALID_SCHEMA_LIMIT = 256
_valid_schemas: OrderedDict[tuple[type, bytes], None] = OrderedDict()
_valid_schemas_lock = Lock()


def _check_input_schema(schema: dict[str, Any]) -> None:
    validator = validator_for(schema)
    try:
        encoded = json.dumps(schema, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode("utf-8")
        # Non-JSON values like tuple-valued "required" must not match a
        # previously admitted array just because they serialize identically.
        cacheable = len(encoded) <= 64 * 1024 and json.loads(encoded) == schema
    except (TypeError, ValueError, RecursionError):
        cacheable = False
    if not cacheable:
        validator.check_schema(schema)
        return

    key = (validator, hashlib.sha256(encoded).digest())
    with _valid_schemas_lock:
        if key in _valid_schemas:
            _valid_schemas.move_to_end(key)
            return

    validator.check_schema(schema)
    with _valid_schemas_lock:
        _valid_schemas[key] = None
        _valid_schemas.move_to_end(key)
        if len(_valid_schemas) > _VALID_SCHEMA_LIMIT:
            _valid_schemas.popitem(last=False)


def normalize_name_for_mcp(name: str) -> str:
    """mcp/mod.rs::sanitize_responses_api_tool_name; protocol names stay raw."""
    return re.sub(r"[^a-zA-Z0-9_]", "_", str(name or "")) or "_"


def _callable_namespace_with_prefix(namespace: str, use_mcp_prefix: bool) -> str:
    return namespace if not use_mcp_prefix or namespace.startswith("mcp__") else f"mcp__{namespace}"


def _model_tool_names(
    proxies: list[MCPToolProxy],
    used_names: set[str],
    *,
    use_mcp_prefix: bool = True,
    non_prefixed_servers: frozenset[str] = frozenset(),
) -> dict[str, str]:
    """Codex's catalog-wide namespace/name collision hashing and 128-byte cap."""
    namespaces: dict[str, set[str]] = {}
    tools: dict[tuple[str, str], set[str]] = {}
    candidates: list[tuple[str, str, str, str]] = []
    by_identity = {proxy._raw_tool_identity: proxy for proxy in proxies}
    seen_raw_names: set[str] = set()
    for proxy in proxies:
        raw_identity = proxy._raw_tool_identity
        if raw_identity in seen_raw_names:
            continue
        seen_raw_names.add(raw_identity)
        namespace_identity = proxy._raw_namespace_identity
        namespace = _callable_namespace_with_prefix(normalize_name_for_mcp(proxy._callable_namespace),
            use_mcp_prefix and proxy._server_name not in non_prefixed_servers)
        namespaces.setdefault(namespace, set()).add(namespace_identity)
        candidates.append((namespace, normalize_name_for_mcp(proxy._callable_name), namespace_identity, raw_identity))

    def suffix(identity: str) -> str:
        return "_" + hashlib.sha1(identity.encode("utf-8")).hexdigest()[:12]

    resolved: list[tuple[str, str, str]] = []
    for namespace, tool_name, namespace_identity, raw_identity in candidates:
        if len(namespaces[namespace]) > 1:
            namespace = (namespace[:-2] + suffix(namespace_identity) + "__"
                if namespace.endswith("__") else namespace + suffix(namespace_identity))
        tools.setdefault((namespace, tool_name), set()).add(raw_identity)
        resolved.append((namespace, tool_name, raw_identity))

    names: dict[str, str] = {}
    source_used_names: set[str] = set()
    for namespace, tool_name, raw_identity in sorted(resolved, key=lambda item: item[2]):
        if len(tools[(namespace, tool_name)]) > 1:
            tool_name += suffix(raw_identity)
        name = f"{namespace}__{tool_name}"
        allocated_namespace, allocated_tool_name = namespace, tool_name
        attempt = 0
        # tools.rs compares concatenated parts, reserving two bytes for the
        # flat delimiter. Keep the existing native registry collision guard.
        while len(name) > 128 or allocated_namespace + allocated_tool_name in source_used_names or name in used_names:
            hash_suffix = suffix(raw_identity if attempt == 0 else f"{raw_identity}\0{attempt}")
            room = 128 - len(namespace) - 2
            if room >= len(hash_suffix):
                allocated_namespace, allocated_tool_name = namespace, tool_name[:room - len(hash_suffix)] + hash_suffix
            else:
                allocated_namespace, allocated_tool_name = namespace[:128 - len(hash_suffix) - 2], hash_suffix
            name = f"{allocated_namespace}__{allocated_tool_name}"
            attempt += 1
        source_used_names.add(allocated_namespace + allocated_tool_name)
        used_names.add(name)
        names[raw_identity] = name
        by_identity[raw_identity].model_namespace = allocated_namespace
        by_identity[raw_identity].model_tool_name = allocated_tool_name
    return names


def _model_visible(tool_def: MCPToolDef) -> bool:
    ui = (tool_def.meta or {}).get("ui")
    visibility = ui.get("visibility") if isinstance(ui, dict) else None
    return not isinstance(visibility, list) or "model" in visibility

class MCPToolProxy(BaseTool):
    """Adapter that exposes an MCP tool through the local tool registry.

    Discovery resolves through the manager. Admission binds a separate call
    proxy to the exact live client and catalog reviewed for that invocation.
    """

    third_party = True

    def __init__(
        self,
        server_name: str,
        tool_def: MCPToolDef,
        client_or_manager: MCPClient | Any,
        artifact_store: ArtifactStore | None = None,
        manager: Any | None = None,
        prepare_call=None,
        *,
        use_mcp_prefix: bool = True,
    ) -> None:
        self._server_name = server_name
        # Model schema and permission hints must describe the same admitted
        # catalog, even when the manager's next refresh changes nested fields.
        tool_def = copy.deepcopy(tool_def)
        self._tool_def = tool_def
        self._artifact_store = artifact_store

        # Prefer the manager reference for dynamic client lookup (reconnection-safe).
        # Fall back to a direct client pointer for backward compatibility.
        self._manager = manager
        self._prepare_call = prepare_call
        self._static_client: MCPClient | None = client_or_manager if manager is None else None
        self._prepared_client: MCPClient | None = None
        self._catalog_revision = (
            int(getattr(manager, "registry_version", 0) or 0)
            if manager is not None
            else 0
        )
        self._server_contract = manager.get_server_contract(server_name) if manager is not None else None
        self._from_cached_catalog = manager.catalog_is_cached(server_name) if manager is not None else False
        server_config = copy.deepcopy(
            manager.get_server_config(server_name)
            if manager is not None and hasattr(manager, "get_server_config")
            else None
        )
        self._agent_plugin = bool(getattr(server_config, "agent_plugin", False))
        # create_tool_spec uses the admitted ordinary server's budget only for
        # its model projection. Agent Plugin conversion has its own limits.
        self._mcp_input_schema_max_bytes = (
            None if self._agent_plugin else getattr(server_config, "tool_input_schema_max_bytes", None)
        )
        self._agent_plugin_budget_hidden = False
        self._model_input_schema: dict[str, Any] | None = None

        instructions = (self._server_contract[1]
            if isinstance(self._server_contract, tuple) and len(self._server_contract) > 1
            else getattr(self._static_client, "instructions", None))
        model_info = tool_info_from_listed_tool(server_name, instructions, tool_def)
        self._callable_namespace = model_info.callable_namespace
        self._callable_name = model_info.callable_name
        self._raw_namespace_identity = model_info.raw_namespace_identity(server_name)
        self._raw_tool_identity = model_info.raw_tool_identity(server_name, tool_def.name)
        self._model_tool_title = model_info.title
        self._model_meta = model_info.meta
        sanitized_server = normalize_name_for_mcp(server_name)
        self.model_namespace = _callable_namespace_with_prefix(normalize_name_for_mcp(self._callable_namespace), use_mcp_prefix)
        self.model_tool_name = normalize_name_for_mcp(self._callable_name)
        self.name = f"{self.model_namespace}__{self.model_tool_name}"
        self.policy_aliases = (
            self.policy_identity,
            *legacy_mcp_allow_aliases(server_name, tool_def.name),
        )
        self.policy_deny_aliases = tuple(dict.fromkeys((
            f"mcp__{server_name}__{tool_def.name}",
            f"mcp__{sanitized_server}__{self.model_tool_name}",
            self.name,
        )))
        plugin_names = getattr(manager, "tool_plugin_display_names", None)
        self.plugin_display_names = tuple(plugin_names(server_name, model_info.connector_id)) if callable(plugin_names) else ()
        self.description = add_plugin_provenance_to_description(tool_def.description, self.plugin_display_names)
        # Map MCP annotations/_meta to local capability hints (Phase 3.2).
        ann = getattr(tool_def, "annotations", {}) or {}
        meta = model_info.meta
        from backend.mcp.app_ui import registered_app_declaration

        self.app_declaration = registered_app_declaration(meta)
        raw_link_id = meta.get("link_id")
        self._connector_id = model_info.connector_id
        self._connector_name = model_info.connector_name
        self._connector_description = model_info.connector_description
        self._link_id: str | None = (
            raw_link_id.strip() if isinstance(raw_link_id, str) and raw_link_id.strip() else None
        )
        # rmcp_client.rs::tool_info_from_listed_tool: capture namespace metadata
        # with the same server contract/catalog as the admitted tool definition.
        namespace_description = model_info.namespace_description
        # handlers/mcp.rs::effective_namespace_description caps Agent Plugins
        # before trimming, for both namespace exposure and search consumers.
        effective_description = str(namespace_description or "")
        if self._agent_plugin:
            effective_description = effective_description.encode("utf-8")[:1000].decode("utf-8", errors="ignore")
        namespace_search_description = trim_source_whitespace(effective_description)
        self.model_namespace_description = namespace_search_description
        if not self.model_namespace_description and server_name == "codex_apps" and self._connector_name:
            self.model_namespace_description = f"Tools for working with {self._connector_name}."
        # handlers/mcp.rs::create_tool_spec uses a UTF-8 character boundary.
        self.model_namespace_description = self.model_namespace_description.encode("utf-8")[:512 * 1024].decode("utf-8", errors="ignore")
        self._namespace_search_description = namespace_search_description
        self.search_hint = self._build_search_hint()
        # Keep the qualified protocol name for execution and policy matching,
        # while projecting MCP calls the same way Codex does in its activity UI.
        self.activity_kind = "mcpToolCall"
        self.display_label = f"{server_name}.{tool_def.name}"
        self._destructive_hint = ann.get("destructiveHint")
        self._open_world_hint = ann.get("openWorldHint")
        self._read_only_hint = ann.get("readOnlyHint")
        self.destructive = self._destructive_hint is True
        self.open_world = self._open_world_hint is True
        self.read_only = self._read_only_hint is True
        # MCP _meta vendor extensions are namespaced; "anthropic/alwaysLoad" is
        # the only key with a cross-harness convention (cc Tool.ts).
        self.always_load = bool(meta.get("anthropic/alwaysLoad"))

        self._omit_tools_from = frozenset(server_config.omit_tools_from or ()) if server_config is not None else frozenset()
        self._supports_parallel_tool_calls = bool(
            getattr(server_config, "supports_parallel_tool_calls", False)
        )
        tool_modes = getattr(server_config, "tool_approval_modes", {}) or {}
        self._output_token_limit = server_config.tool_output_token_limits.get(tool_def.name) if server_config is not None else None
        approval_mode = tool_modes.get(tool_def.name) or getattr(
            server_config,
            "default_tools_approval_mode",
            None,
        ) or "auto"
        if server_name == "codex_apps" and self._connector_id and manager is not None:
            stack = getattr(manager, "_last_config_stack", None)
            if stack is not None:
                from backend.plugins.app_connectors import AppToolPolicyEvaluator

                tool_title = self._model_tool_title
                raw_link_id = meta.get("link_id") or meta.get("linkId")
                link_id = raw_link_id.strip() if isinstance(raw_link_id, str) and raw_link_id.strip() else None
                evaluator = AppToolPolicyEvaluator(stack)
                explicit_app_approval, _is_managed = evaluator.resolve_explicit_approval(
                    connector_id=self._connector_id,
                    tool_name=tool_def.name,
                    tool_title=tool_title if isinstance(tool_title, str) and tool_title.strip() else None,
                    link_id=link_id,
                )
                # Managed/per-tool/per-app/link app policy takes precedence over generic codex_apps server default.
                if explicit_app_approval is not None:
                    approval_mode = explicit_app_approval
        self._approval_mode = approval_mode
        # The per-proxy copy above already owns this approval snapshot.
        self._approval_config = server_config
        runtime = getattr(manager, "environment_runtime", None)
        self._permission_scope = runtime.permission_scope(server_config.environment_id) if runtime is not None else None
        self._plugin_id = (server_config.plugin_id or
            (server_config.source.removeprefix("plugin:") if server_config.source.startswith("plugin:") else None)) if server_config is not None else None

        # Source Auto preserves Option<bool>: D=true first, then R=true,
        # otherwise only an explicit D=false and O=false need no approval.
        auto_requires_approval = self.destructive or not self.read_only and not (
            self._destructive_hint is False and self._open_world_hint is False)
        if approval_mode == "approve":
            requires_approval = False
        elif approval_mode == "prompt":
            requires_approval = True
        elif approval_mode == "writes":
            requires_approval = not self.read_only
        else:
            requires_approval = auto_requires_approval
        self.permission = (
            PermissionLevel.CONFIRM if requires_approval else PermissionLevel.AUTO
        )

    @property
    def server_name(self) -> str:
        return self._server_name

    def _build_search_hint(self) -> str:
        properties = self._tool_def.input_schema.get("properties")
        parts = [self.name, self.model_tool_name, self._tool_def.name, self._server_name]
        parts.extend(part for part in (
            trim_source_whitespace(self._model_tool_title or ""), trim_source_whitespace(self.description), self._connector_name or "",
            self._namespace_search_description,
        ) if part)
        parts.extend(value for name in self.plugin_display_names if (value := trim_source_whitespace(name)))
        parts.extend(sorted(properties if isinstance(properties, dict) else ()))
        return " ".join(parts)

    @property
    def connector_name(self) -> str | None:
        return self._connector_name

    def invocation_source(self) -> dict[str, Any]:
        """The registered invocation identity, before any MCP result exists."""
        source: dict[str, Any] = {
            "server": self._server_name,
            "tool": self._tool_def.name,
            "result_meta": {},
        }
        if self._plugin_id is not None:
            source["plugin_id"] = self._plugin_id
        if self._connector_id is not None:
            source["connector_id"] = self._connector_id
        if self._connector_name is not None:
            source["connector_name"] = self._connector_name
        return source

    @property
    def environment_id(self) -> str:
        return self._approval_config.environment_id if self._approval_config is not None else "local"

    @property
    def permission_scope(self):
        """The issuing server's captured attachment, retained by this proxy."""
        return self._permission_scope

    @property
    def policy_identity(self) -> str:
        return mcp_policy_identity(self._server_name, self._tool_def.name)

    @property
    def _client(self) -> MCPClient | None:
        if self._prepared_client is not None:
            return self._prepared_client
        if self._manager is not None:
            return self._manager.get_client(self._server_name)
        return self._static_client

    def is_read_only(self, args: dict[str, Any] | None = None) -> bool:
        # Source read-only and parallel routing use this hint independently
        # from Auto's destructive/open-world approval decision.
        return self.read_only

    def check_permission(
        self, args: dict[str, Any] | None = None, context: Any | None = None,
    ) -> PermissionLevel | None:
        # Source strict review precedes configured Approve, annotations,
        # remembered approvals and Never's actual-profile preapproval.
        if context is not None and context.strict_auto_review:
            return PermissionLevel.CONFIRM
        if self._approval_mode == "approve":
            return PermissionLevel.AUTO
        profile = context.captured_mcp_permission_profile if context is not None else None
        if context is not None and context.approval_policy == "never" and self._permission_scope is not None:
            if self._permission_scope.has_full_disk_write_access():
                return PermissionLevel.AUTO
        elif context is not None and context.approval_policy == "never" and self.environment_id == "local" and profile is not None:
            from backend.sandbox.policy import SandboxEnforcement

            if profile.enforcement in {SandboxEnforcement.DISABLED, SandboxEnforcement.EXTERNAL} or profile.full_disk_write:
                return PermissionLevel.AUTO
        key = self.session_approval_key()
        store = context.captured_mcp_approval_store if context is not None else None
        if key is not None and store is not None and key in store.session_approved:
            return PermissionLevel.AUTO
        return self.permission

    def session_approval_key(self):
        # mcp_tool_call.rs::session_mcp_tool_approval_key: only Auto can
        # remember a tool; Prompt and Writes always normalize to one approval.
        if self._approval_mode != "auto":
            return None
        # Hosted Apps keys require trusted account/connector metadata. This
        # local MCP facade has no hosted Apps account producer; raw server meta
        # is not account authority. Custom tools have no connector/link key.
        if self._server_name == "codex_apps":
            return None
        return (self._server_name, self._plugin_id, None, None, self._tool_def.name)

    def approval_snapshot(self) -> dict[str, Any]:
        snapshot: dict[str, Any] = {
            "server": self._server_name,
            "tool_name": self._tool_def.name,
            "approval_mode": self._approval_mode,
            "allow_session_remember": self.session_approval_key() is not None,
            "allow_persistent_approval": self.session_approval_key() is not None and self.persistent_approval_target() is not None,
        }
        if self._model_tool_title:
            snapshot["tool_title"] = self._model_tool_title
        if self.description:
            snapshot["tool_description"] = self.description
        ann = getattr(self._tool_def, "annotations", None)
        if isinstance(ann, dict) and ann:
            snapshot["annotations"] = copy.deepcopy(ann)
        if self._connector_id is not None:
            snapshot["connector_id"] = self._connector_id
        if self._connector_name is not None:
            snapshot["connector_name"] = self._connector_name
        if self._connector_description is not None:
            snapshot["connector_description"] = self._connector_description
        if self._link_id is not None:
            snapshot["link_id"] = self._link_id
        return snapshot

    def persistent_approval_target(self) -> dict[str, str] | None:
        config = self._approval_config
        if config is None or self._manager is None:
            return None
        if self._plugin_id is not None:
            return {"kind": "plugin", "plugin_id": self._plugin_id,
                "server": config.plugin_server_name or self._server_name.removeprefix(f"plugin:{self._plugin_id}:")}
        if config.source in {"user", "project"} and config.config_path:
            return {"kind": "custom", "path": config.config_path, "server": config.name}
        return None

    def get_side_effect_kind(self, args: dict[str, Any] | None = None) -> str:
        # Remote tools that are not positively identified as reads are external
        # mutations. MCP annotations may advertise a read, but an absent hint
        # must never become side-effect-free through the BaseTool default.
        if self.destructive:
            return TOOL_SIDE_EFFECT_DESTRUCTIVE
        if self.is_read_only(args):
            return TOOL_SIDE_EFFECT_NONE
        return TOOL_SIDE_EFFECT_EXTERNAL

    def is_concurrency_safe(self, args: dict[str, Any] | None = None) -> bool:
        # core/tools/registry.rs keeps Hidden runtimes dispatchable but does
        # not advertise parallel execution support for them.
        return not self._agent_plugin_budget_hidden and (self._supports_parallel_tool_calls or self.read_only)

    def get_schema(self) -> ToolSchema:
        """Build a ToolSchema from the MCP tool definition."""
        params = copy.deepcopy(self._tool_def.input_schema or {"type": "object", "properties": {}})
        # tools/mcp_tool.rs inserts an object for missing or null root
        # properties. Model projection derives a separate normalized copy.
        if params.get("properties") is None:
            params["properties"] = {}
        description = (
            f"[MCP:{self._server_name}] {self.description}\n"
            f"Original tool: {self._tool_def.name}"
        )
        return ToolSchema(
            name=self.name,
            description=description,
            parameters=params,
            namespace=self.model_namespace,
            namespace_description=self.model_namespace_description,
            namespace_description_fallback=False,
            namespace_tool_name=self.model_tool_name,
            # tools/mcp_tool.rs::mcp_call_tool_result_output_schema. This is
            # Code Mode's result declaration, not a provider wire extension.
            output_schema={"type": "object", "properties": {
                "content": {"type": "array", "items": {"type": "object"}},
                "structuredContent": copy.deepcopy(self._tool_def.output_schema or {}),
                "isError": {"type": "boolean"}, "_meta": {"type": "object"},
            }, "required": ["content"], "additionalProperties": False},
        )

    def model_description(self) -> str:
        # tools/mcp_tool.rs::parse_agent_plugin_mcp_tool caps only the model
        # definition; search and approval retain the admitted original text.
        if self._agent_plugin:
            return self.description.encode("utf-8")[:1000].decode("utf-8", errors="ignore")
        return self.description

    def model_schema(self) -> ToolSchema:
        return self._model_schema_from(self.get_schema())

    def _model_schema_from(self, schema: ToolSchema) -> ToolSchema:
        if self._model_input_schema is None:
            self._model_input_schema = parse_tool_input_schema(schema.parameters,
                max_bytes=self._mcp_input_schema_max_bytes or DEFAULT_COMPACT_TOOL_SCHEMA_BYTES)
        parameters = copy.deepcopy(self._model_input_schema)
        description = self.model_description()
        if self._agent_plugin:
            # Check the current allocated namespace-child name, including any
            # collision rename, after the shared 5000-byte schema compaction.
            parameters = agent_plugin_tool_parameters(self.model_tool_name, description, parameters)
        return ToolSchema(name=self.name, description=description, parameters=parameters,
            output_schema=schema.output_schema, namespace=schema.namespace,
            namespace_description=schema.namespace_description, namespace_tool_name=schema.namespace_tool_name,
            namespace_description_fallback=schema.namespace_description_fallback,
            mcp_input_schema_max_bytes=self._mcp_input_schema_max_bytes)

    def to_runtime_metadata(self) -> dict[str, Any]:
        metadata = super().to_runtime_metadata()
        metadata["title"] = self._model_tool_title
        metadata["output_schema"] = copy.deepcopy(self._tool_def.output_schema)
        return metadata

    def model_spec_bytes(self) -> int:
        schema = self.model_schema()
        return mcp_tool_spec_bytes(schema.namespace, schema.namespace_description,
            schema.namespace_tool_name, schema.description, schema.parameters)

    def get_spec(self):
        from backend.mcp.tool_spec_adapter import MCPToolSpecAdapter

        spec = MCPToolSpecAdapter.from_tool_def(self._server_name, self._tool_def).build_spec(
            self.name, policy_aliases=self.policy_aliases,
        )
        return replace(
            spec,
            exposure="hidden" if self._agent_plugin_budget_hidden else spec.exposure,
            policy_identity=self.policy_identity,
            policy_deny_aliases=self.policy_deny_aliases,
            third_party=True, namespace=self.model_namespace, mcp_omit_tools_from=self._omit_tools_from,
        )

    def _catalog_is_current(self, context=None) -> bool:
        """Reject a call whose model-visible MCP schema crossed a catalog change.

        Codex binds prepared MCP calls to a catalog revision.  Keep the same
        fail-closed rule while allowing status-only reconnects when the tool
        definition is unchanged.
        """
        if self._manager is None:
            return True
        if self._manager.get_server_contract(self._server_name) != self._server_contract:
            return False
        current_revision = int(getattr(self._manager, "registry_version", 0) or 0)
        if current_revision == self._catalog_revision:
            return True
        get_all_tools = getattr(self._manager, "get_all_tools", None)
        if not callable(get_all_tools):
            return False
        current_tools = (get_all_tools() or {}).get(self._server_name, ())
        current = next(
            (item for item in current_tools
             if tool_info_from_listed_tool(self._server_name, None, item).raw_tool_identity(self._server_name, item.name)
             == self._raw_tool_identity),
            None,
        )
        if current is None:
            return False
        current_server_config = (
            self._manager.get_server_config(self._server_name)
            if hasattr(self._manager, "get_server_config")
            else None
        )
        current_tool_modes = getattr(current_server_config, "tool_approval_modes", {}) or {}
        current_approval_mode = current_tool_modes.get(self._tool_def.name) or getattr(
            current_server_config,
            "default_tools_approval_mode",
            None,
        ) or "auto"
        if self._server_name == "codex_apps":
            model_info = tool_info_from_listed_tool(self._server_name, None, current)
            stack = getattr(self._manager, "_last_config_stack", None)
            if model_info.connector_id and stack is not None:
                from backend.plugins.app_connectors import AppToolPolicyEvaluator

                explicit_approval, _is_managed = AppToolPolicyEvaluator(stack).resolve_explicit_approval(
                    connector_id=model_info.connector_id, tool_name=current.name, tool_title=model_info.title,
                    link_id=meta_string(model_info.meta, "link_id") or meta_string(model_info.meta, "linkId"))
                if explicit_approval is not None:
                    current_approval_mode = explicit_approval
        from backend.permissions.context import ToolExecutionContext
        # Persisting this exact approved request changes its own policy to
        # Approve before dispatch. Its bound receipt survives that edit; other
        # requests and any schema/connection change still need fresh admission.
        own_persistent_approval = current_approval_mode == "approve" and isinstance(context, ToolExecutionContext) and (
            context.authorization_policy_identity == self.policy_identity
            and context.authorization_digest in context.metadata.get("_approved_request_digests", set()))
        same_contract = (
            dict(getattr(current, "input_schema", {}) or {})
            == dict(getattr(self._tool_def, "input_schema", {}) or {})
            and str(getattr(current, "description", "") or "")
            == str(getattr(self._tool_def, "description", "") or "")
            and dict(getattr(current, "annotations", {}) or {})
            == dict(getattr(self._tool_def, "annotations", {}) or {})
            and dict(getattr(current, "meta", {}) or {})
            == dict(getattr(self._tool_def, "meta", {}) or {})
            and bool(getattr(current_server_config, "supports_parallel_tool_calls", False))
            == self._supports_parallel_tool_calls
            and (current_approval_mode == self._approval_mode or own_persistent_approval)
            and current.title == self._tool_def.title
            and current.output_schema == self._tool_def.output_schema
            and (frozenset(current_server_config.omit_tools_from or ()) if current_server_config is not None else frozenset())
            == self._omit_tools_from
            and (current_server_config.tool_output_token_limits.get(self._tool_def.name) if current_server_config is not None else None)
            == self._output_token_limit
        )
        if same_contract:
            self._catalog_revision = current_revision
        return same_contract

    def _assert_plugin_available(self, context=None) -> None:
        """Fail closed before spawning or calling a disabled plugin MCP server."""
        live_server_cfg = (
            self._manager.get_server_config(self._server_name)
            if self._manager is not None and hasattr(self._manager, "get_server_config")
            else None
        )
        effective_cfg = live_server_cfg or self._approval_config
        plugin_id = self._plugin_id or (
            getattr(effective_cfg, "plugin_id", None) if effective_cfg is not None else None
        )
        source = str(getattr(effective_cfg, "source", "") or "")
        if not plugin_id and not source.startswith("plugin:") and not self._server_name.startswith("plugin:"):
            return

        if (
            self._manager is not None
            and (source.startswith("plugin:") or self._server_name.startswith("plugin:"))
            and (effective_cfg is None or getattr(effective_cfg, "selected_root_id", None) is None)
        ):
            if live_server_cfg is not None and not getattr(live_server_cfg, "enabled", True):
                raise ValueError(
                    f"MCP tool '{self._server_name}/{self._tool_def.name}' is unavailable because its plugin was disabled"
                )
            if live_server_cfg is None and (
                self._approval_config is not None
                or self._server_name in getattr(self._manager, "_removed_servers", ())
            ):
                raise ValueError(
                    f"MCP tool '{self._server_name}/{self._tool_def.name}' is unavailable because its plugin was disabled"
                )
            source_manager = getattr(self._manager, "source_manager", None)
            if source_manager is not None and hasattr(source_manager, "get_server_config"):
                source_cfg = source_manager.get_server_config(self._server_name)
                if (source_cfg is not None and not getattr(source_cfg, "enabled", True)) or (
                    source_cfg is None and self._server_name in getattr(source_manager, "_removed_servers", ())
                ):
                    raise ValueError(
                        f"MCP tool '{self._server_name}/{self._tool_def.name}' is unavailable because its plugin was disabled"
                    )

        run_context = getattr(context, "run_context", None) if context is not None else None
        if run_context is not None and (
            getattr(run_context, "plugin_mcp_dirty", False)
            or getattr(run_context, "plugin_capabilities_changed", False)
        ):
            effective_plugin_id = plugin_id
            if not effective_plugin_id and self._server_name.startswith("plugin:"):
                parts = self._server_name.split(":", 2)
                if len(parts) >= 3:
                    effective_plugin_id = parts[1]
            if effective_plugin_id:
                from backend.plugins.manager import PluginManager

                config_stack = getattr(run_context, "plugin_capability_config", None)
                if PluginManager(config_stack=config_stack).resolve(effective_plugin_id) is None:
                    raise ValueError(
                        f"MCP tool '{self._server_name}/{self._tool_def.name}' is unavailable because plugin '{effective_plugin_id}' is disabled"
                    )

    async def prepare_for_execution(self, context=None):
        """Resolve cached definitions before permission review, binding this call to live hints."""
        self._assert_plugin_available(context)
        if self._prepared_client is not None:
            if not self._prepared_client.connected or not self._catalog_is_current(context):
                raise ConnectionError(f"The prepared MCP call for '{self._server_name}' is no longer current")
            return self
        if self._prepare_call is not None:
            if context is not None:
                from backend.agent.loop_preflight import await_preflight
                await await_preflight(self._prepare_call(self._server_name),
                    deadline=context.deadline_monotonic, cancel_event=context.cancel_event,
                    run_context=context.run_context, llm=context.llm)
            else:
                await self._prepare_call(self._server_name)
        if self._manager is None:
            return self
        client = self._manager.get_client(self._server_name)
        if client is None:
            raise ConnectionError(f"MCP server '{self._server_name}' has no ready connection")
        if self._from_cached_catalog:
            contract = self._manager.get_server_contract(self._server_name)
            current = next((tool for tool in self._manager.get_all_tools().get(self._server_name, ())
                if tool_info_from_listed_tool(self._server_name, None, tool).raw_tool_identity(self._server_name, tool.name)
                == self._raw_tool_identity and _model_visible(tool)), None)
            if current is None or contract is None or contract[0] != self._server_contract[0]:
                raise ValueError(f"The advertised MCP tool '{self._server_name}/{self._tool_def.name}' is unavailable")
            prepared = MCPToolProxy(server_name=self._server_name, tool_def=current, client_or_manager=self._manager,
                artifact_store=self._artifact_store, manager=self._manager)
            prepared.name, prepared.model_namespace, prepared.model_tool_name = self.name, self.model_namespace, self.model_tool_name
            prepared.policy_aliases, prepared.policy_deny_aliases = self.policy_aliases, self.policy_deny_aliases
        else:
            if not self._catalog_is_current(context):
                raise ValueError(f"MCP catalog changed for '{self._server_name}'. Refresh tools before calling '{self._tool_def.name}'.")
            prepared = copy.copy(self)
        prepared._prepared_client = client
        return prepared

    async def execute(self, args: dict[str, Any], *, context: Any | None = None) -> ToolResult:
        """Execute the MCP tool and normalize the result into ToolResult.

        Tool annotations describe permission risk, not result immutability.
        Every invocation reaches the server so mutable remote state stays fresh.
        """
        try:
            prepared = await self.prepare_for_execution(context)
        except (ValueError, ConnectionError) as exc:
            return self._error_result(
                str(exc)
            )
        if prepared is not self:
            return await prepared.execute(args, context=context)
        client = self._client
        if client is None or not client.connected:
            return self._error_result(
                f"MCP server '{self._server_name}' is not connected. "
                "Check .mcp.json or restart the server."
            )

        app_runtime = (context.run_context.mcp_app_runtime if context is not None and context.run_context is not None else None)
        app_source = (app_runtime.retain_source(self, client)
            if self.app_declaration is not None and self._manager is not None and app_runtime is not None else None)
        browser_invocation = None

        try:
            request_owner = build_mcp_request_owner(
                context,
                manager=self._manager,
                approval_config=self._approval_config,
                permission_scope=self._permission_scope,
                environment_id=self.environment_id,
            )
            from backend.mcp.cua_browser_invocation import cua_browser_invocation

            browser_invocation = cua_browser_invocation(self, client, context, args)
            if browser_invocation is not None:
                request_owner = {**(request_owner or {}), "_cua_browser_invocation": browser_invocation}
            request_meta: dict[str, Any] = {}
            confirmation_policies = build_confirmation_policies_request_meta(
                context,
                self._server_name,
                self._connector_id,
            )
            if confirmation_policies is not None:
                request_meta[CONFIRMATION_POLICIES_META_KEY] = confirmation_policies
            call_kwargs: dict[str, Any] = {"request_owner": request_owner}
            if request_meta:
                call_kwargs["request_meta"] = request_meta
            call_started = time.monotonic()
            result: MCPCallResult = await client.call_tool(
                self._tool_def.name,
                args,
                **call_kwargs,
            )
        except asyncio.CancelledError as exc:
            if app_source is not None:
                await app_source.aclose()
            if browser_invocation is not None:
                exc.cleanup_receipt = copy.deepcopy(browser_invocation.cleanup_receipt)
            raise
        except Exception as exc:
            if app_source is not None:
                await app_source.aclose()
            error = self._error_result(f"MCP tool '{self._tool_def.name}' failed: {exc}")
            if browser_invocation is not None:
                error.cleanup_receipt = copy.deepcopy(browser_invocation.cleanup_receipt)
            return error

        wall_time = time.monotonic() - call_started
        if result.is_error:
            result = await self._maybe_handle_auth_elicitation(
                result,
                client=client,
                context=context,
                request_owner=request_owner,
            )
        if result.is_error and app_source is not None:
            await app_source.aclose()
            app_source = None
        images: list[dict[str, str]] = []
        audios: list[dict[str, str]] = []
        resource_artifacts: list[dict[str, Any]] = []
        for block in result.content:
            if not isinstance(block, dict):
                continue
            block_type = str(block.get("type") or "").strip().lower()
            if block_type in {"image", "audio"}:
                data = str(block.get("data") or "").strip()
                if data:
                    (images if block_type == "image" else audios).append({
                        "media_type": str(
                            block.get("mimeType")
                            or block.get("media_type")
                            or ("image/png" if block_type == "image" else "")
                        ),
                        "data": data,
                    })
                continue
            if block_type == "resource_link":
                continue
            if block_type != "resource":
                continue
            resource = block.get("resource")
            if not isinstance(resource, dict):
                continue
            uri = str(resource.get("uri") or "resource").strip() or "resource"
            media_type = str(
                resource.get("mimeType") or resource.get("media_type") or ""
            ).strip()
            text_content = resource.get("text")
            if isinstance(text_content, str):
                continue
            blob = resource.get("blob")
            if isinstance(blob, str) and self._artifact_store is not None:
                body = base64.b64decode(blob, validate=True)
                artifact_id = self._artifact_store.save(
                    blob,
                    source=f"mcp:{self._server_name}:{uri}",
                    type="mcp_resource",
                    media_type=media_type or "application/octet-stream",
                )
                resource_artifacts.append({
                    "artifact_id": artifact_id,
                    "uri": uri,
                    "media_type": media_type or "application/octet-stream",
                    "bytes": len(body),
                })

        from backend.mcp.result_projection import mcp_log_output

        public_result = result.public_result()
        plain_log = mcp_log_output(public_result)
        typed_content = f"Wall time: {wall_time:.4f} seconds\nOutput:" + ("\n" + plain_log if plain_log else "")
        first_artifact = resource_artifacts[0] if resource_artifacts else None
        app_receipt = None
        if app_source is not None:
            app_receipt = app_runtime.capture(self, app_source, args, result, context, request_owner)

        result_meta = copy.deepcopy(result.meta)
        if browser_invocation is not None:
            result_meta.update(copy.deepcopy(browser_invocation.result_meta))
        source = self.invocation_source()
        source["result_meta"] = {
            key: copy.deepcopy(result_meta[key])
            for key in ("openai/resourceActivities", "openai/toolSource", "codex/toolSurface")
            if key in result_meta
        }

        # Raw CallToolResult is retained for Code Mode and AppServer projection.
        # Client/transport failures (transport_error=True, no peer CallToolResult)
        # must NOT fabricate a typed mcp_result so protocol errors stay distinct
        # from peer-returned isError=True tool errors.
        has_peer_result = not getattr(result, "transport_error", False)
        return ToolResult(
            content=typed_content,
            mcp_result=public_result if has_peer_result else None,
            is_error=result.is_error,
            external_context=True,
            images=images,
            audios=audios,
            artifact_id=first_artifact["artifact_id"] if first_artifact else None,
            artifact_kind=(
                "image" if first_artifact["media_type"].startswith("image/")
                else "file" if first_artifact["media_type"].startswith("audio/") or first_artifact["media_type"] == "application/pdf"
                else "binary"
            ) if first_artifact else None,
            artifact_media_type=first_artifact["media_type"] if first_artifact else None,
            artifact_bytes=first_artifact["bytes"] if first_artifact else None,
            status="failed" if result.is_error else "success",
            cleanup_receipt=copy.deepcopy(browser_invocation.cleanup_receipt) if browser_invocation is not None else {},
            runtime_metadata={
                "mcp_accepted_result_identity": MCPAcceptedResultIdentity(self._server_name, self._tool_def.name),
                "mcp_source": source,
                "mcp": {"structuredContent": result.structured_content, "_meta": result_meta},
                "mcp_output_token_limit": self._output_token_limit,
                "mcp_wall_time_seconds": wall_time,
                "mcp_resource_artifacts": resource_artifacts,
                "mcp_app_receipt": app_receipt,
            },
        )

    async def _maybe_handle_auth_elicitation(
        self,
        result: MCPCallResult,
        *,
        client: MCPClient,
        context: Any | None,
        request_owner: dict[str, Any] | None,
    ) -> MCPCallResult:
        """Handle `Feature::AuthElicitation` (`codex-rs/core/src/mcp_tool_call.rs:905-987`)."""
        from backend.mcp.auth_elicitation import (
            auth_elicitation_completed_payload,
            build_auth_elicitation_plan,
            should_attempt_auth_elicitation,
        )

        feature_flags = None
        approval_policy = None
        if context is not None:
            run_ctx = getattr(context, "run_context", None)
            model_exec = getattr(context, "model_execution", None) or getattr(
                run_ctx, "model_execution", None
            )
            feature_flags = getattr(getattr(model_exec, "config", None), "feature_flags", None)
            perm = getattr(context, "permission", None)
            approval_policy = getattr(perm, "approval_policy", None) if perm is not None else None
        if feature_flags is None and self._manager is not None:
            feature_flags = getattr(self._manager, "_feature_flags", None)

        if not should_attempt_auth_elicitation(
            server_name=self._server_name,
            feature_flags=feature_flags,
            approval_policy=approval_policy,
        ):
            return result

        call_id = (
            str(getattr(context, "tool_call_id", "") or "").strip()
            if context is not None
            else ""
        ) or self._tool_def.name
        plan = build_auth_elicitation_plan(
            call_id,
            result,
            connector_id=self._connector_id,
            connector_name=self._connector_name,
        )
        if plan is None:
            return result

        elicitation_handler = getattr(client, "_elicitation_handler", None)
        if elicitation_handler is None and self._manager is not None:
            elicitation_handler = getattr(self._manager, "_elicitation_handler", None)
        if not callable(elicitation_handler):
            return result

        payload: dict[str, Any] = {
            "mode": "url",
            "message": plan.elicitation.message,
            "prompt": plan.elicitation.message,
            "url": plan.elicitation.url,
            "elicitationId": plan.elicitation.elicitation_id,
            "elicitation_id": plan.elicitation.elicitation_id,
            "_meta": copy.deepcopy(plan.elicitation.meta),
            "_minicode_owner": request_owner or {},
            "_mcp_server_name": self._server_name,
            "_mcp_request_id": plan.elicitation.elicitation_id,
        }
        try:
            response = await elicitation_handler(payload)
        except Exception:
            return result
        if not isinstance(response, dict):
            return result
        action = str(response.get("action") or "").strip().lower()
        if action not in {"accept", "approve", "submit"}:
            return result

        if self._manager is not None:
            refresher = getattr(self._manager, "refresh_server", None) or getattr(
                self._manager, "reload_config", None
            )
            if callable(refresher):
                try:
                    maybe_coro = (
                        refresher(self._server_name)
                        if refresher is getattr(self._manager, "refresh_server", None)
                        else refresher()
                    )
                    if hasattr(maybe_coro, "__await__"):
                        await maybe_coro
                except Exception:
                    logger.warning(
                        "Failed to refresh MCP server '%s' after connector auth elicitation",
                        self._server_name,
                        exc_info=True,
                    )

        completed = auth_elicitation_completed_payload(plan.auth_failure, result.meta)
        return MCPCallResult(
            content=completed["content"],
            is_error=True,
            structured_content=None,
            meta=completed["_meta"],
            wire_result={
                "content": copy.deepcopy(completed["content"]),
                "isError": True,
            },
            transport_error=False,
        )


class MCPToolRegistry:
    """Manage MCP tool proxy registration and cleanup."""

    def __init__(
        self,
        tool_registry: ToolRegistry,
        artifact_store: ArtifactStore | None = None,
        mcp_manager: Any | None = None,
        prepare_call=None,
        *,
        use_mcp_prefix: bool = True,
        non_prefixed_servers: frozenset[str] = frozenset(),
    ) -> None:
        self._tool_registry = tool_registry
        self._artifact_store = artifact_store
        self._mcp_manager = mcp_manager
        self._prepare_call = prepare_call
        self._use_mcp_prefix = bool(use_mcp_prefix)
        self._non_prefixed_servers = frozenset(non_prefixed_servers)
        self._server_tools: dict[str, list[str]] = {}
        self._wire_name_owner: dict[str, str] = {}
        self._version = mcp_manager.registry_version if mcp_manager is not None else 0
        tool_registry.mcp_tool_registry = self

    def fork(self, tool_registry: ToolRegistry) -> "MCPToolRegistry":
        clone = MCPToolRegistry(
            tool_registry,
            self._artifact_store,
            self._mcp_manager,
            self._prepare_call,
            use_mcp_prefix=self._use_mcp_prefix,
            non_prefixed_servers=self._non_prefixed_servers,
        )
        clone._server_tools = {name: list(tools) for name, tools in self._server_tools.items()}
        clone._wire_name_owner = dict(self._wire_name_owner)
        clone._version = self._version
        return clone

    def sync(self) -> None:
        manager = self._mcp_manager
        if manager is None or self._version == manager.registry_version:
            return
        tools_by_server = manager.get_all_tools()
        proxies = [
            proxy for server_name, tools in tools_by_server.items()
            for proxy in self._admitted_proxies(server_name, tools, manager.get_client(server_name))
        ]
        self._publish_catalog(proxies)
        self._version = manager.registry_version

    def register_server_tools(
        self,
        server_name: str,
        tools: list[MCPToolDef],
        client: MCPClient,
    ) -> int:
        """Register all tools exposed by one MCP server."""
        proxies = [
            self._tool_registry.get_tool(name)
            for owner, names in self._server_tools.items() if owner != server_name
            for name in names
        ]
        proxies.extend(self._admitted_proxies(server_name, tools, client))
        self._publish_catalog(proxies)
        return len(self._server_tools.get(server_name, []))

    def _admitted_proxies(self, server_name: str, tools: list[MCPToolDef], client: MCPClient) -> list[MCPToolProxy]:
        proxies: list[MCPToolProxy] = []
        seen: set[str] = set()
        for tool_def in tools:
            if not _model_visible(tool_def):
                continue
            use_prefix_for_server = self._use_mcp_prefix and (
                server_name not in self._non_prefixed_servers
            )
            proxy = MCPToolProxy(
                server_name=server_name,
                tool_def=tool_def,
                client_or_manager=client,
                artifact_store=self._artifact_store,
                manager=self._mcp_manager,
                prepare_call=self._prepare_call,
                use_mcp_prefix=use_prefix_for_server,
            )
            if proxy._raw_tool_identity in seen:
                continue
            seen.add(proxy._raw_tool_identity)
            schema = proxy.get_schema()
            if schema.parameters.get("type", "object") != "object":
                logger.warning("[MCPRegistry] Skipped %s: input schema must describe an object", proxy.name)
                continue
            try:
                _check_input_schema(schema.parameters)
            except SchemaError as exc:
                logger.warning("[MCPRegistry] Skipped %s: invalid input schema: %s", proxy.name, exc.message)
                continue
            try:
                proxy._model_schema_from(schema)
            except ToolInputSchemaError as exc:
                # core/mcp_tool_exposure.rs::append_mcp_tools skips only this
                # tool when its handler definition cannot build the source spec.
                logger.warning("[MCPRegistry] Skipped %s: failed to build tool spec: %s", proxy.name, exc)
                continue
            proxies.append(proxy)
        return proxies

    def _publish_catalog(self, proxies: list[MCPToolProxy]) -> None:
        current_names = set(self._wire_name_owner)
        previous = {
            proxy._raw_tool_identity: proxy
            for name in current_names
            if (proxy := self._tool_registry.get_tool(name)) is not None
        }
        # Name allocation and exposure are properties of this publication.
        # Existing owner forks keep their admitted proxy's names and budget
        # result even when another server changes the global allocation.
        proxies = [copy.copy(proxy) for proxy in proxies]
        names = _model_tool_names(
            proxies,
            set(self._tool_registry.list_tools()) - current_names,
            use_mcp_prefix=self._use_mcp_prefix,
            non_prefixed_servers=self._non_prefixed_servers,
        )
        desired: dict[str, MCPToolProxy] = {}
        by_identity = {proxy._raw_tool_identity: proxy for proxy in proxies}
        agent_plugin_bytes = 0
        # names retains normalize_tools_for_model's raw-identity ordering.
        # append_mcp_tools processes non-Apps tools first, then Apps tools.
        ordered = [identity for identity in names if by_identity[identity]._server_name != "codex_apps"]
        ordered.extend(identity for identity in names if by_identity[identity]._server_name == "codex_apps")
        for identity in ordered:
            proxy, name = by_identity[identity], names[identity]
            old = previous.get(identity)
            deny_aliases = tuple(dict.fromkeys((
                *proxy.policy_deny_aliases,
                *(old.policy_deny_aliases if old is not None else ()),
                *((old.name,) if old is not None else ()),
                name,
            )))
            proxy.name = name
            proxy.search_hint = proxy._build_search_hint()
            proxy.policy_deny_aliases = deny_aliases
            proxy._agent_plugin_budget_hidden = False
            if proxy._agent_plugin:
                try:
                    size = proxy.model_spec_bytes()
                except ValueError:
                    # Source model_spec_bytes().is_ok_and(...) also keeps an
                    # unserializable handler registered with Hidden exposure.
                    size = None
                if size is None or size > MAX_AGENT_PLUGIN_MCP_SPEC_BYTES or agent_plugin_bytes + size > MAX_AGENT_PLUGIN_MCP_TOTAL_BYTES:
                    proxy._agent_plugin_budget_hidden = True
                else:
                    # Rejected items consume no budget; a later smaller item
                    # can still fit. Ordinary/legacy tools are never charged.
                    agent_plugin_bytes += size
            desired[name] = proxy
        for name in current_names:
            if name not in desired or self._tool_registry.get_tool(name) is not desired[name]:
                self._tool_registry.unregister(name)
        self._server_tools = {}
        self._wire_name_owner = {}
        for name, proxy in desired.items():
            server = proxy._server_name
            if self._tool_registry.get_tool(name) is not proxy:
                self._tool_registry.register(proxy, owner=f"mcp:{server}")
            self._wire_name_owner[name] = server
            self._server_tools.setdefault(server, []).append(name)

    def unregister_server_tools(self, server_name: str) -> None:
        """Remove a server and recompute the shared Agent Plugin exposure budget."""
        if server_name not in self._server_tools:
            return
        remaining = [self._tool_registry.get_tool(name)
            for owner, names in self._server_tools.items() if owner != server_name
            for name in names]
        self._publish_catalog(remaining)

    def get_server_tool_count(self, server_name: str) -> int:
        """Return the number of tools registered for one server."""
        return len(self._server_tools.get(server_name, []))

    def get_all_mcp_tools(self) -> dict[str, list[str]]:
        """Return the current server-to-tool mapping."""
        return dict(self._server_tools)

    def source_tool_namespace(self, server: str, tool: str, *, manager: Any) -> str | None:
        """Read attribution from this owner's already-published callable catalog."""
        if self._mcp_manager is not manager:
            return None
        for name in self._server_tools.get(server, ()):
            proxy = self._tool_registry.get_tool(name)
            if proxy._tool_def.name == tool:
                return proxy.model_namespace
        return None
