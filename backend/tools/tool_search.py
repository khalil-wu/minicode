"""Codex's deferred BM25 discovery and native tool-search result contract."""
from __future__ import annotations

from collections import Counter, OrderedDict
from copy import deepcopy
from dataclasses import dataclass, field, fields, is_dataclass
import json
import math
from pathlib import Path
from typing import Any

from backend.tools.base import BaseTool, PermissionLevel, ToolResult, ToolSchema
from backend.tools.catalog import BRIDGE_TOOL_NAMES
from backend.tools.contracts import ToolSpec
from backend.tools.source_search_tokenizer import tokenize as _tokenize

TOOL_SEARCH_DEFAULT_LIMIT = 8
MAX_TOOL_SEARCH_SOURCE_DESCRIPTION_BYTES = 512 * 1024
DEFAULT_DEFERRED_CATALOG_SCOPE = "default"
_CATALOG_CACHE_MAX_ENTRIES = 32


def dynamic_tool_search_text(namespace: str | None, namespace_description: str,
                             name: str, description: str, parameters: dict[str, Any]) -> str:
    """tools/src/tool_search.rs::default_tool_search_text on a projected function."""
    parts = [namespace or "", namespace_description, name, name.replace("_", " "), description]

    def append_schema(schema: dict[str, Any]) -> None:
        if "description" in schema:
            parts.append(schema["description"])
        for key, nested in schema.get("properties", {}).items():
            parts.append(key)
            append_schema(nested)
        if "items" in schema:
            append_schema(schema["items"])
        for variant in schema.get("anyOf", ()):
            append_schema(variant)

    append_schema(parameters)
    return " ".join(part.strip() for part in parts if part.strip())


def _freeze_cache_value(value: Any) -> Any:
    if value is None or isinstance(value, (bool, int, float, str, bytes)):
        return value
    if isinstance(value, Path):
        return str(value)
    if isinstance(value, dict):
        return tuple(sorted((str(k), _freeze_cache_value(v)) for k, v in value.items()))
    if isinstance(value, (list, tuple)):
        return tuple(_freeze_cache_value(item) for item in value)
    if isinstance(value, (set, frozenset)):
        return tuple(sorted(repr(_freeze_cache_value(item)) for item in value))
    if is_dataclass(value) and not isinstance(value, type):
        return tuple(
            (f.name, _freeze_cache_value(getattr(value, f.name)))
            for f in fields(value)
        )
    return repr(value)


def _permission_cache_key(permission: Any) -> Any:
    if permission is None:
        return None
    if is_dataclass(permission) and not isinstance(permission, type):
        return tuple(
            (f.name, _freeze_cache_value(getattr(permission, f.name)))
            for f in fields(permission)
        )
    return _freeze_cache_value(permission)


def _parse_search_limit(raw_limit: Any) -> tuple[int | None, str | None]:
    if isinstance(raw_limit, bool):
        return None, "failed to parse tool_search arguments: limit must be a nonnegative integer"
    if isinstance(raw_limit, int):
        limit = raw_limit
    elif isinstance(raw_limit, float) and math.isfinite(raw_limit) and raw_limit.is_integer():
        limit = int(raw_limit)
    else:
        return None, "failed to parse tool_search arguments: limit must be a nonnegative integer"
    if limit < 0:
        return None, "failed to parse tool_search arguments: limit must be a nonnegative integer"
    if limit == 0:
        return None, "limit must be greater than zero"
    return limit, None


def _source_description_for_runtime(runtime: Any, spec: Any, source: str) -> str | None:
    for attr in ("connector_description", "server_description", "model_namespace_description"):
        val = getattr(runtime, attr, None)
        if isinstance(val, str) and val.strip():
            return val.strip()
    spec_desc = getattr(spec, "namespace_description", None)
    if isinstance(spec_desc, str) and spec_desc.strip():
        return spec_desc.strip()
    manager = getattr(runtime, "_manager", None)
    server_name = getattr(runtime, "server_name", None)
    if manager is not None and isinstance(server_name, str) and server_name:
        get_config = getattr(manager, "get_server_config", None)
        if callable(get_config):
            cfg = get_config(server_name)
            cfg_desc = getattr(cfg, "description", None) if cfg is not None else None
            if isinstance(cfg_desc, str) and cfg_desc.strip():
                return cfg_desc.strip()
        get_instructions = getattr(manager, "get_server_instructions", None)
        if callable(get_instructions):
            instructions = get_instructions() or {}
            inst = instructions.get(server_name)
            if isinstance(inst, str) and inst.strip():
                return inst.strip().splitlines()[0].strip()
    return None


@dataclass
class DeferredToolEntry:
    name: str
    description: str
    tokens: list[str] = field(default_factory=list)
    code_mode_available: bool = True
    _term_freq: Counter[str] = field(init=False, repr=False, compare=False)

    def __post_init__(self) -> None:
        self._term_freq = Counter(self.tokens)


def _bm25_score(query_terms: list[tuple[str, float]], entry: DeferredToolEntry, avg_dl: float) -> float:
    # bm25 2.3.2 EmbedderBuilder + Scorer, with the English fitted corpus.
    score = 0.0
    for token, idf in query_terms:
        freq = entry._term_freq.get(token)
        if freq:
            score += idf * freq * 2.2 / (freq + 1.2 * (0.25 + 0.75 * len(entry.tokens) / avg_dl))
    return score


class DeferredToolCatalog:
    def __init__(self, registry: Any, *, toolset_policy: Any | None = None,
                 permission_checker: Any | None = None, permission_context: Any | None = None,
                 scope: str = DEFAULT_DEFERRED_CATALOG_SCOPE) -> None:
        self.registry = registry
        self.toolset_policy = toolset_policy
        self.permission_checker = permission_checker
        self.permission_context = permission_context
        self.scope = scope
        self._entries_cache: list[DeferredToolEntry] | None = None
        self._doc_freq: dict[str, int] = {}
        self._avg_dl = 0.0

    def entries(self) -> list[DeferredToolEntry]:
        if self._entries_cache is None:
            self._entries_cache = self._build_entries()
            for entry in self._entries_cache:
                for token in entry._term_freq:
                    self._doc_freq[token] = self._doc_freq.get(token, 0) + 1
            if self._entries_cache:
                self._avg_dl = sum(len(entry.tokens) for entry in self._entries_cache) / len(self._entries_cache)
        return list(self._entries_cache)

    def _build_entries(self) -> list[DeferredToolEntry]:
        entries = []
        stem_cache: dict[str, str] = {}
        for view in self.registry.build_schema_views(toolset_policy=self.toolset_policy,
                permission_checker=self.permission_checker, permission_context=self.permission_context,
                materialize_schema=False):
            if (view.name in BRIDGE_TOOL_NAMES or view.exposure not in {"deferred", "deferred_model_only"}
                    or not view.schema_available or not deferred_catalog_scope_allows(view.runtime_metadata, self.scope)):
                continue
            entries.append(DeferredToolEntry(name=view.name, description=view.short_description,
                tokens=_tokenize(view.catalog_text, stem_cache=stem_cache),
                code_mode_available=view.code_mode_available))
        return entries

    def search(self, query: str, limit: int, *, nested: bool = False) -> list[DeferredToolEntry]:
        entries = self.entries()
        # Compute IDF once per query term. Repeated terms contribute in their
        # original order, and nested searches still use the full corpus for IDF.
        terms = []
        for token in _tokenize(query):
            df = self._doc_freq.get(token)
            if df:
                terms.append((token, math.log(1 + (len(entries) - df + 0.5) / (df + 0.5))))
        if not terms:
            return []
        scored = []
        for entry in entries:
            if nested and not entry.code_mode_available:
                continue
            score = _bm25_score(terms, entry, self._avg_dl)
            if score > 0:
                scored.append((score, entry))
        scored.sort(key=lambda item: -item[0])
        return [entry for _, entry in scored[:limit]]


def deferred_catalog_scope_allows(metadata: dict[str, Any], scope: str) -> bool:
    raw = metadata.get("deferred_catalog_scopes")
    if isinstance(raw, str):
        scopes = {part.strip() for part in raw.split(",") if part.strip()}
    elif isinstance(raw, (list, tuple, set, frozenset)):
        scopes = set(raw)
    else:
        scopes = {DEFAULT_DEFERRED_CATALOG_SCOPE}
    return "*" in scopes or scope in scopes


def _toolset_policy_for_context(permission_context: Any | None, metadata: dict[str, Any] | None = None) -> Any:
    from backend.tools.toolset_runtime import resolve_context_toolset_policy
    return resolve_context_toolset_policy(permission_context, metadata)


def _loadable_tools(registry: Any, entries: list[DeferredToolEntry], *, policy: Any,
                    checker: Any, permission: Any) -> list[dict[str, Any]]:
    from backend.mcp.registry import MCPToolProxy

    namespaces: dict[str, dict[str, Any]] = {}
    for entry in entries:
        schema = registry.get_tool_schema(entry.name, toolset_policy=policy,
            permission_checker=checker, permission_context=permission)
        if not isinstance(schema, dict) or not isinstance(schema.get("function"), dict):
            continue
        function = schema["function"]
        runtime = registry.get_tool(entry.name)
        ns_meta = schema.get("_minicode_namespace")
        if isinstance(ns_meta, dict) and isinstance(ns_meta.get("name"), str) and ns_meta["name"].strip():
            namespace_name = ns_meta["name"].strip()
            raw_ns_tool = ns_meta.get("tool_name")
            custom_leaf = getattr(runtime, "model_tool_name", None)
            name = (
                raw_ns_tool.strip()
                if isinstance(raw_ns_tool, str) and raw_ns_tool.strip()
                else custom_leaf.strip()
                if isinstance(custom_leaf, str) and custom_leaf.strip()
                else entry.name
            )
            ns_description = str(ns_meta.get("description") or "")
            if not getattr(runtime, "is_dynamic_tool", False):
                ns_description = ns_description.strip()
            if not ns_description.strip() and ns_meta.get("description_fallback") is not False:
                ns_description = f"Tools in the {namespace_name} namespace."
        elif isinstance(runtime, MCPToolProxy):
            namespace_name = runtime.model_namespace
            name = runtime.model_tool_name
            ns_description = f"Tools in the {namespace_name} namespace."
        else:
            custom_ns = getattr(runtime, "model_namespace", None)
            if not (isinstance(custom_ns, str) and custom_ns.strip()):
                spec = registry.get_tool_spec(entry.name) if hasattr(registry, "get_tool_spec") else None
                custom_ns = getattr(spec, "namespace", None)
            if isinstance(custom_ns, str) and custom_ns.strip():
                namespace_name = custom_ns.strip()
                custom_leaf = getattr(runtime, "model_tool_name", None)
                name = custom_leaf.strip() if isinstance(custom_leaf, str) and custom_leaf.strip() else entry.name
                raw_ns_desc = getattr(runtime, "model_namespace_description", None)
                ns_description = (
                    raw_ns_desc.strip()
                    if isinstance(raw_ns_desc, str) and raw_ns_desc.strip()
                    else f"Tools in the {namespace_name} namespace."
                )
            else:
                namespace_name = "functions"
                name = entry.name
                ns_description = f"Tools in the {namespace_name} namespace."
        namespace = namespaces.setdefault(
            namespace_name,
            {"type": "namespace", "name": namespace_name, "description": ns_description, "tools": []},
        )
        if "_minicode_freeform" in schema:
            native = schema["_minicode_freeform"]
            tool = {"type": "custom", "name": name, "description": native["description"],
                    "format": deepcopy(native["format"]), "defer_loading": True}
        else:
            tool = {"type": "function", "name": name, "description": function["description"],
                    "parameters": deepcopy(function["parameters"]), "strict": bool(function.get("strict", False)),
                    "defer_loading": True}
        namespace["tools"].append(tool)
    return list(namespaces.values())


class ToolSearchTool(BaseTool):
    name = "tool_search"
    read_only = True
    permission = PermissionLevel.AUTO
    result_kind = "generic"
    activity_kind = "genericTool"
    display_label = "Find tools"
    projection_visibility = "debug"
    description = "Searches over deferred tool metadata with BM25 and exposes matching tools for the next model call."

    def __init__(self, registry: Any | None = None) -> None:
        self._registry = registry
        self._catalogs: OrderedDict[Any, DeferredToolCatalog] = OrderedDict()

    def model_description(self) -> str:
        return self._description({})

    def model_description_for_policy(self, policy: Any, *, registry=None, tool_specs=None) -> str:
        sources: dict[str, str | None] = {}
        registry = registry if registry is not None else self._registry
        if registry is not None:
            for runtime in registry.get_tools():
                spec = policy.project_tool_spec(tool_specs[runtime.name] if tool_specs is not None else registry.get_tool_spec(runtime.name))
                if spec.exposure not in {"deferred", "deferred_model_only"} or not policy.is_available(spec):
                    continue
                source = (
                    getattr(runtime, "connector_name", None)
                    or getattr(runtime, "server_name", None)
                    or getattr(runtime, "model_namespace", None)
                    or getattr(spec, "namespace", None)
                )
                if isinstance(source, str) and source.strip() and source.strip() != "functions":
                    clean_source = source.strip()
                    desc = _source_description_for_runtime(runtime, spec, clean_source)
                    if clean_source not in sources or (sources[clean_source] is None and desc is not None):
                        sources[clean_source] = desc
        return self._description(sources)

    @staticmethod
    def _description(sources: dict[str, str | None]) -> str:
        reserved = sum(2 + len(name.encode("utf-8")) for name in sources) + max(0, len(sources) - 1)
        budget = max(0, MAX_TOOL_SEARCH_SOURCE_DESCRIPTION_BYTES - reserved)
        lines: list[str] = []
        used = 0
        for name, description in sorted(sources.items()):
            line = "- " + name
            if used + len(line.encode("utf-8")) + bool(lines) > MAX_TOOL_SEARCH_SOURCE_DESCRIPTION_BYTES:
                continue
            if description is not None and budget >= 2:
                bounded = description.encode("utf-8")[:budget - 2].decode("utf-8", errors="ignore")
                line += ": " + bounded
                budget -= 2 + len(bounded.encode("utf-8"))
            used += len(line.encode("utf-8")) + bool(lines)
            lines.append(line)
        listing = "\n".join(lines) if lines else "None currently enabled."
        return ("# Tool discovery\n\nSearches over deferred tool metadata with BM25 and exposes matching tools for the next model call."
                "\n\nYou have access to tools from the following sources:\n" + listing + "\n"
                "Some of the tools may not have been provided to you upfront, and you should use this tool (`tool_search`) to search for the required tools. "
                "For MCP tool discovery, always use `tool_search` instead of `list_mcp_resources` or `list_mcp_resource_templates`.")

    def model_schema(self) -> ToolSchema:
        return self.get_schema()

    def get_schema(self) -> ToolSchema:
        return ToolSchema(self.name, self.model_description(), {"type": "object", "properties": {
            "query": {"type": "string", "description": "Search query for deferred tools."},
            "limit": {"type": "number", "description": "Maximum number of tools to return. Defaults to 8."}},
            "required": ["query"], "additionalProperties": False})

    def get_spec(self) -> ToolSpec:
        return ToolSpec(name=self.name, capability="tool.discovery", toolset="core", exposure="core", required_args=("query",))

    async def execute(self, args: dict[str, Any], context: Any = None) -> ToolResult:
        registry = context.tool_registry if context is not None and context.tool_registry is not None else self._registry
        if registry is None:
            return self._error_result("tool_search requires an active tool registry")
        raw_query = args.get("query") if isinstance(args, dict) else None
        if not isinstance(raw_query, str):
            return self._error_result("failed to parse tool_search arguments: query must be a string")
        query = raw_query.strip()
        if not query:
            return self._error_result("query must not be empty")
        raw_limit = args.get("limit", TOOL_SEARCH_DEFAULT_LIMIT)
        limit, limit_error = _parse_search_limit(raw_limit)
        if limit_error is not None or limit is None:
            return self._error_result(limit_error or "limit must be greater than zero")
        permission = context.permission if context is not None else None
        checker = context.permission_checker if context is not None else None
        policy = _toolset_policy_for_context(permission, context.metadata if context is not None else None)
        key = (
            id(registry),
            getattr(registry, "version", 0),
            policy.cache_key(),
            _permission_cache_key(permission),
            _freeze_cache_value(checker.policy_snapshot()) if checker is not None else None,
        )
        catalog = self._catalogs.get(key)
        if catalog is None:
            catalog = DeferredToolCatalog(
                registry,
                toolset_policy=policy,
                permission_checker=checker,
                permission_context=permission,
            )
            self._catalogs[key] = catalog
            if len(self._catalogs) > _CATALOG_CACHE_MAX_ENTRIES:
                self._catalogs.popitem(last=False)
        else:
            self._catalogs.move_to_end(key)
        nested = context is not None and context.source_for_call(context.tool_call_id).kind == "code_mode"
        entries = catalog.search(query, limit, nested=nested)
        if nested:
            from backend.tools.schema import code_mode_parameters, code_mode_tool_description, code_mode_tool_name
            from backend.tools.source_code_mode import namespace_prefixes, public_tool_name, runtime_tool_description
            tools = []
            model = context.model_execution
            description_first = model is not None and model.config.feature_flags.enabled("code_mode_tool_description_first")
            source_native = bool(context.metadata.get("_native_code_mode"))
            prefixes = namespace_prefixes(policy, registry) if source_native else {}
            for entry in entries:
                schema = registry.get_tool_schema(entry.name, toolset_policy=policy,
                    permission_checker=checker, permission_context=permission)
                if not isinstance(schema, dict) or not isinstance(schema.get("function"), dict):
                    continue
                function = schema["function"]
                if source_native:
                    tools.append({"name": public_tool_name(schema),
                        "description": runtime_tool_description(schema, policy, prefixes=prefixes)})
                    continue
                if schema.get("_minicode_freeform"):
                    parameters = "input: string"
                else:
                    parameters = code_mode_parameters(function["parameters"])
                output_schema = schema.get("_minicode_output_schema")
                output = f" -> Promise<{code_mode_parameters(output_schema)}>" if output_schema is not None else ""
                public_name = code_mode_tool_name(schema)
                accessor = f"tools.{public_name}" if public_name.isidentifier() else f"tools[{json.dumps(public_name)}]"
                description = code_mode_tool_description(schema, tool_description_first=description_first)
                description += f"\n\nDeclaration: {accessor}({parameters}){output}"
                tools.append({"name": public_name, "description": description})
            payload = {"tools": tools}
            return ToolResult(json.dumps(payload, ensure_ascii=False), runtime_metadata={"code_mode_result": payload})
        tools = _loadable_tools(registry, entries, policy=policy, checker=checker, permission=permission)
        state = context.metadata.get("_agent_state") if context is not None else None
        if state is not None:
            state.loaded_deferred_tools.update(entry.name for entry in entries
                if not getattr(registry.get_tool(entry.name), "is_dynamic_tool", False))
        return ToolResult(json.dumps(tools, ensure_ascii=False), display_summary=f"Found {len(entries)} tools",
                          tool_search_output=tools)
