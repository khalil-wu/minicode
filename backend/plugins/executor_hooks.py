"""Executor-discovered plugin hook admission and trusted MCP routing.

1:1 port of `codex-rs/core-plugins/src/executor_hooks.rs`.
"""

from __future__ import annotations

from collections.abc import Callable, Iterable, Mapping
from copy import deepcopy
from dataclasses import dataclass, field
import json
from typing import Any

from backend.mcp.auth_elicitation import (
    CODEX_APPS_MCP_SERVER_NAME,
    MCP_TOOL_CODEX_APPS_META_KEY,
)
from backend.plugins.bundled_hooks import (
    is_allowlisted_bundled_cleanup_hook,
    normalize_bundled_hook_event,
)
from backend.plugins.identity import parse_plugin_id_strict

DEFAULT_MCP_SERVER_ENVIRONMENT_ID = "local"


@dataclass(frozen=True)
class ExecutorPluginHookSource:
    plugin_id: str
    environment_id: str
    mcp_environment_id: str | None
    mcp_metadata: dict[str, Any] | None
    plugin_root: str
    manifest_path: str
    source_relative_path: str
    hooks: dict[str, list[dict[str, Any]]] = field(default_factory=dict)


def _extract_inline_hook_files(manifest: Mapping[str, Any]) -> list[dict[str, Any]]:
    """Only inline manifest hook objects are supported for executor-discovered plugins."""
    raw_hooks = manifest.get("hooks")
    if isinstance(raw_hooks, Mapping):
        if isinstance(raw_hooks.get("hooks"), Mapping):
            return [deepcopy(dict(raw_hooks["hooks"]))]
        return [deepcopy(dict(raw_hooks))]
    if isinstance(raw_hooks, list):
        inline: list[dict[str, Any]] = []
        for entry in raw_hooks:
            if not isinstance(entry, Mapping):
                continue
            inner = entry.get("hooks") if isinstance(entry.get("hooks"), Mapping) else entry
            if isinstance(inner, Mapping):
                inline.append(deepcopy(dict(inner)))
        return inline
    return []


def _extract_tool_connector_id(tool_info: Any) -> str | None:
    if tool_info is None:
        return None
    if isinstance(tool_info, Mapping):
        cid = tool_info.get("connector_id")
        if isinstance(cid, str) and cid.strip():
            return cid.strip()
        meta = tool_info.get("meta") if isinstance(tool_info.get("meta"), Mapping) else tool_info.get("_meta")
        if isinstance(meta, Mapping):
            cid = meta.get("connector_id")
            if isinstance(cid, str) and cid.strip():
                return cid.strip()
        return None
    cid = getattr(tool_info, "connector_id", None)
    if isinstance(cid, str) and cid.strip():
        return cid.strip()
    meta = getattr(tool_info, "meta", None)
    if isinstance(meta, Mapping):
        cid = meta.get("connector_id")
        if isinstance(cid, str) and cid.strip():
            return cid.strip()
    return None


def _extract_tool_codex_apps_meta(tool_info: Any) -> dict[str, Any] | None:
    if tool_info is None:
        return None
    meta = None
    if isinstance(tool_info, Mapping):
        tool_obj = tool_info.get("tool")
        if isinstance(tool_obj, Mapping):
            meta = tool_obj.get("_meta") or tool_obj.get("meta")
        if meta is None:
            meta = tool_info.get("_meta") or tool_info.get("meta")
    else:
        tool_obj = getattr(tool_info, "tool", None)
        if tool_obj is not None:
            meta = getattr(tool_obj, "meta", None)
        if meta is None:
            meta = getattr(tool_info, "meta", None)
    if not isinstance(meta, Mapping):
        return None
    codex_apps = meta.get(MCP_TOOL_CODEX_APPS_META_KEY)
    if not isinstance(codex_apps, Mapping):
        return None
    resource_uri = codex_apps.get("resource_uri")
    if not isinstance(resource_uri, str) or not resource_uri.strip():
        return None
    return deepcopy(dict(codex_apps))


def _relative_manifest_path(plugin_root: str, manifest_path: str) -> str:
    root_norm = str(plugin_root or "").rstrip("/")
    path_str = str(manifest_path or "")
    if root_norm and path_str.startswith(root_norm + "/"):
        return path_str[len(root_norm) + 1 :]
    return path_str


def _resolve_mcp_routing(
    source: ExecutorPluginHookSource,
    lookup_enabled_tool: Callable[[str, str], Any] | None,
) -> ExecutorPluginHookSource | None:
    first_handler: Mapping[str, Any] | None = None
    for groups in source.hooks.values():
        if groups:
            handlers = groups[0].get("hooks") if isinstance(groups[0], Mapping) else None
            if isinstance(handlers, list) and handlers and isinstance(handlers[0], Mapping):
                first_handler = handlers[0]
                break
    if first_handler is None or str(first_handler.get("type") or "").strip().lower() != "mcp_tool":
        return None
    server = str(first_handler.get("server") or "").strip()
    tool = str(first_handler.get("tool") or "").strip()
    if server != CODEX_APPS_MCP_SERVER_NAME:
        return ExecutorPluginHookSource(
            plugin_id=source.plugin_id,
            environment_id=source.environment_id,
            mcp_environment_id=source.environment_id,
            mcp_metadata=None,
            plugin_root=source.plugin_root,
            manifest_path=source.manifest_path,
            source_relative_path=source.source_relative_path,
            hooks=source.hooks,
        )
    if lookup_enabled_tool is None:
        return None
    tool_info = lookup_enabled_tool(server, tool)
    routing_meta = _extract_tool_codex_apps_meta(tool_info)
    if routing_meta is None:
        return None
    return ExecutorPluginHookSource(
        plugin_id=source.plugin_id,
        environment_id=source.environment_id,
        mcp_environment_id=DEFAULT_MCP_SERVER_ENVIRONMENT_ID,
        mcp_metadata={MCP_TOOL_CODEX_APPS_META_KEY: routing_meta},
        plugin_root=source.plugin_root,
        manifest_path=source.manifest_path,
        source_relative_path=source.source_relative_path,
        hooks=source.hooks,
    )


def _admitted_hook_sources(
    plugins: Iterable[tuple[str, str, str, Mapping[str, Any]]],
    *,
    plugins_enabled: bool = True,
    disabled_plugin_ids: frozenset[str] = frozenset(),
    lookup_enabled_tool: Callable[[str, str], Any] | None = None,
) -> list[ExecutorPluginHookSource]:
    if not plugins_enabled:
        return []
    candidates: list[ExecutorPluginHookSource] = []
    for raw_plugin_id, environment_id, plugin_root, plugin_files in plugins:
        clean_id = str(raw_plugin_id or "").strip()
        if not clean_id or clean_id in disabled_plugin_ids:
            continue
        try:
            parsed_id = parse_plugin_id_strict(clean_id)
        except ValueError:
            continue
        manifest_entry = plugin_files.get("manifest") if isinstance(plugin_files, Mapping) else None
        if not isinstance(manifest_entry, Mapping):
            continue
        raw_contents = manifest_entry.get("contents")
        manifest_path = str(manifest_entry.get("path") or "")
        if not isinstance(raw_contents, str) or not raw_contents.strip():
            continue
        try:
            manifest = json.loads(raw_contents)
        except (ValueError, TypeError):
            continue
        if not isinstance(manifest, Mapping):
            continue
        inline_hook_files = _extract_inline_hook_files(manifest)
        if not inline_hook_files:
            continue
        manifest_rel = _relative_manifest_path(plugin_root, manifest_path)
        for hook_idx, hook_map in enumerate(inline_hook_files):
            filtered_hooks: dict[str, list[dict[str, Any]]] = {}
            for raw_event, groups in hook_map.items():
                if not isinstance(groups, list):
                    continue
                norm_event = normalize_bundled_hook_event(str(raw_event))
                admitted_groups: list[dict[str, Any]] = []
                for group in groups:
                    if not isinstance(group, Mapping):
                        continue
                    raw_handlers = group.get("hooks")
                    if not isinstance(raw_handlers, list):
                        continue
                    raw_matcher = group.get("matcher")
                    matcher = str(raw_matcher) if raw_matcher is not None else None
                    admitted_handlers: list[dict[str, Any]] = []
                    for handler in raw_handlers:
                        if not isinstance(handler, Mapping):
                            continue
                        app_connector_id: str | None = None
                        if (
                            str(handler.get("type") or "").strip().lower() == "mcp_tool"
                            and str(handler.get("server") or "").strip() == CODEX_APPS_MCP_SERVER_NAME
                            and lookup_enabled_tool is not None
                        ):
                            tool_info = lookup_enabled_tool(
                                CODEX_APPS_MCP_SERVER_NAME,
                                str(handler.get("tool") or "").strip(),
                            )
                            app_connector_id = _extract_tool_connector_id(tool_info)
                        if is_allowlisted_bundled_cleanup_hook(
                            plugin_id=parsed_id.id,
                            event=norm_event,
                            matcher=matcher,
                            handler=handler,
                            app_connector_id=app_connector_id,
                        ):
                            admitted_handlers.append(deepcopy(dict(handler)))
                    if admitted_handlers:
                        admitted_groups.append({
                            **({} if matcher is None else {"matcher": matcher}),
                            "hooks": admitted_handlers,
                        })
                if admitted_groups:
                    filtered_hooks[norm_event] = admitted_groups
            if not filtered_hooks:
                continue
            source = ExecutorPluginHookSource(
                plugin_id=parsed_id.id,
                environment_id=str(environment_id or "local"),
                mcp_environment_id=None,
                mcp_metadata=None,
                plugin_root=str(plugin_root or ""),
                manifest_path=manifest_path,
                source_relative_path=f"{manifest_rel}#hooks[{hook_idx}]",
                hooks=filtered_hooks,
            )
            routed = _resolve_mcp_routing(source, lookup_enabled_tool)
            if routed is not None:
                candidates.append(routed)
    return candidates


def executor_plugin_hook_sources(
    discoveries: Iterable[Any],
    *,
    plugins_enabled: bool = True,
    disabled_plugin_ids: Iterable[str] = (),
    lookup_enabled_tool: Callable[[str, str], Any] | None = None,
) -> list[ExecutorPluginHookSource]:
    """Admit inline cleanup hooks from V1 executor capability discoveries."""
    items: list[tuple[str, str, str, Mapping[str, Any]]] = []
    for discovery in discoveries or ():
        root = getattr(discovery, "root", None)
        bundle = getattr(discovery, "bundle", None)
        if root is None or not isinstance(bundle, Mapping):
            continue
        if bundle.get("error") is not None:
            continue
        plugin = bundle.get("plugin")
        if not isinstance(plugin, Mapping):
            continue
        items.append((
            str(getattr(root, "id", "") or ""),
            str(getattr(root, "environment_id", "") or "local"),
            str(getattr(root, "path", "") or ""),
            plugin,
        ))
    return _admitted_hook_sources(
        items,
        plugins_enabled=plugins_enabled,
        disabled_plugin_ids=frozenset(disabled_plugin_ids),
        lookup_enabled_tool=lookup_enabled_tool,
    )


def executor_plugin_hook_sources_v2(
    v2_snapshots: Iterable[Mapping[str, Any]],
    *,
    plugins_enabled: bool = True,
    disabled_plugin_ids: Iterable[str] = (),
    lookup_enabled_tool: Callable[[str, str], Any] | None = None,
) -> list[ExecutorPluginHookSource]:
    """Admit inline cleanup hooks from V2 executor capability discovery inventories."""
    items: list[tuple[str, str, str, Mapping[str, Any]]] = []
    for snapshot in v2_snapshots or ():
        if not isinstance(snapshot, Mapping):
            continue
        env_id = str(snapshot.get("environment_id") or snapshot.get("environmentId") or "local")
        result = snapshot.get("result")
        if not isinstance(result, Mapping):
            continue
        plugins = result.get("plugins")
        if not isinstance(plugins, list):
            continue
        for plugin in plugins:
            if not isinstance(plugin, Mapping):
                continue
            files = plugin.get("files") if isinstance(plugin.get("files"), Mapping) else plugin
            items.append((
                str(plugin.get("id") or ""),
                env_id,
                str(plugin.get("root") or plugin.get("path") or ""),
                files,
            ))
    return _admitted_hook_sources(
        items,
        plugins_enabled=plugins_enabled,
        disabled_plugin_ids=frozenset(disabled_plugin_ids),
        lookup_enabled_tool=lookup_enabled_tool,
    )
