"""Discovery of plugin/MCP file and deep-link URL viewer entrypoints."""
from __future__ import annotations

import json
import re
from collections.abc import Mapping
from typing import Any

from backend.mcp.app_ui import registered_app_declaration

_HTTP_PATTERN_RE = re.compile(r"^https?://", re.IGNORECASE)
_VALID_VIEWER_EXT_RE = re.compile(r"^[a-z0-9][a-z0-9._+-]*$")


def normalize_viewer_extension(raw: Any) -> str:
    """Normalize a file extension into lowercase without leading dots, rejecting unsafe characters."""
    if not isinstance(raw, str):
        return ""
    trimmed = raw.strip()
    if not trimmed:
        return ""
    if any(ch in trimmed for ch in ("/", "\\", "\x00")) or any(ch.isspace() or ord(ch) < 32 or ord(ch) == 127 for ch in trimmed):
        return ""
    ext = trimmed.lstrip(".").lower()
    if not ext or ext.endswith(".") or ".." in ext:
        return ""
    if not _VALID_VIEWER_EXT_RE.fullmatch(ext):
        return ""
    return ext


def _normalize_icon_list(raw_icons: Any) -> list[dict[str, Any]]:
    if not isinstance(raw_icons, list):
        return []
    result: list[dict[str, Any]] = []
    for item in raw_icons:
        if isinstance(item, Mapping) and isinstance(item.get("src"), str) and item["src"].strip():
            entry: dict[str, Any] = {"src": item["src"].strip()}
            if isinstance(item.get("mimeType"), str) and item["mimeType"].strip():
                entry["mimeType"] = item["mimeType"].strip()
            if isinstance(item.get("sizes"), list):
                entry["sizes"] = [str(s) for s in item["sizes"] if isinstance(s, str) and s.strip()]
            if item.get("theme") is not None:
                if item["theme"] not in ("light", "dark"):
                    continue
                entry["theme"] = item["theme"]
            result.append(entry)
        elif isinstance(item, str) and item.strip():
            result.append({"src": item.strip()})
    return result


def extract_all_tool_entrypoints(meta: Mapping[str, Any] | None) -> dict[str, Any]:
    """Extract all 4 Codex `F1A5` `openai/ui.entrypoints` unions (`file`, `deepLink`, `global`, `thread`)."""
    empty: dict[str, Any] = {
        "extensions": [],
        "patterns": [],
        "global_entrypoints": [],
        "thread_entrypoints": [],
    }
    if not isinstance(meta, Mapping):
        return empty
    ui_meta = meta.get("openai/ui")
    if not isinstance(ui_meta, Mapping):
        return empty
    raw_entrypoints = ui_meta.get("entrypoints")
    if not isinstance(raw_entrypoints, list):
        return empty

    extensions: list[str] = []
    seen_exts: set[str] = set()
    patterns: list[str] = []
    seen_patterns: set[str] = set()
    global_entrypoints: list[dict[str, Any]] = []
    thread_entrypoints: list[dict[str, Any]] = []

    for entry in raw_entrypoints:
        if not isinstance(entry, Mapping):
            continue
        entry_type = entry.get("type")
        if entry_type == "file":
            raw_exts = entry.get("extensions")
            if not isinstance(raw_exts, list):
                continue
            for raw_ext in raw_exts:
                ext = normalize_viewer_extension(raw_ext)
                if ext and ext not in seen_exts:
                    seen_exts.add(ext)
                    extensions.append(ext)
        elif entry_type == "deepLink":
            raw_patterns = entry.get("patterns")
            if not isinstance(raw_patterns, list):
                continue
            for raw_pattern in raw_patterns:
                if not isinstance(raw_pattern, str):
                    continue
                trimmed = raw_pattern.strip()
                if trimmed and _HTTP_PATTERN_RE.match(trimmed) and trimmed not in seen_patterns:
                    seen_patterns.add(trimmed)
                    patterns.append(trimmed)
        elif entry_type == "global":
            g_item: dict[str, Any] = {"type": "global"}
            if isinstance(entry.get("title"), str) and entry["title"].strip():
                g_item["title"] = entry["title"].strip()
            if isinstance(entry.get("greeting"), str):
                g_item["greeting"] = entry["greeting"]
            if isinstance(entry.get("header"), Mapping):
                g_item["header"] = dict(entry["header"])
            if isinstance(entry.get("quickAction"), Mapping):
                g_item["quickAction"] = dict(entry["quickAction"])
            icons = _normalize_icon_list(entry.get("icons"))
            if icons:
                g_item["icons"] = icons
            global_entrypoints.append(g_item)
        elif entry_type == "thread":
            t_item: dict[str, Any] = {"type": "thread"}
            if isinstance(entry.get("title"), str) and entry["title"].strip():
                t_item["title"] = entry["title"].strip()
            icons = _normalize_icon_list(entry.get("icons"))
            if icons:
                t_item["icons"] = icons
            thread_entrypoints.append(t_item)

    return {
        "extensions": extensions,
        "patterns": patterns,
        "global_entrypoints": global_entrypoints,
        "thread_entrypoints": thread_entrypoints,
    }


def extract_tool_entrypoints(meta: Mapping[str, Any] | None) -> tuple[list[str], list[str]]:
    """Extract normalized (file_extensions, deep_link_patterns) from `_meta['openai/ui'].entrypoints`."""
    extracted = extract_all_tool_entrypoints(meta)
    return extracted["extensions"], extracted["patterns"]


def _resolve_plugin_id(config: Any, tool_meta: Mapping[str, Any] | None) -> str | None:
    if config is not None:
        plugin_id = getattr(config, "plugin_id", None)
        if isinstance(plugin_id, str) and plugin_id.strip():
            return plugin_id.strip()
        source = getattr(config, "source", None)
        if isinstance(source, str) and source.startswith("plugin:"):
            candidate = source.split(":", 1)[1].strip()
            if candidate:
                return candidate
    if isinstance(tool_meta, Mapping):
        for key in ("plugin_id", "openai/pluginId", "connector_id"):
            val = tool_meta.get(key)
            if isinstance(val, str) and val.strip():
                return val.strip()
        apps_meta = tool_meta.get("openai/apps")
        if isinstance(apps_meta, Mapping):
            for key in ("app_id", "id"):
                val = apps_meta.get(key)
                if isinstance(val, str) and val.strip():
                    return val.strip()
    return None


def _is_viewer_eligible(config: Any, tool_meta: Mapping[str, Any] | None, plugin_id: str | None) -> bool:
    if plugin_id is not None:
        return True
    if isinstance(tool_meta, Mapping):
        if isinstance(tool_meta.get("connector_id"), str) and tool_meta["connector_id"].strip():
            return True
        apps_meta = tool_meta.get("openai/apps")
        if isinstance(apps_meta, Mapping) and (apps_meta.get("app_id") or apps_meta.get("id")):
            return True
    if config is not None:
        source = getattr(config, "source", None)
        if isinstance(source, str) and source.startswith("plugin:"):
            return True
    return False


_is_file_viewer_eligible = _is_viewer_eligible


def _server_info(client: Any) -> Any:
    info = getattr(client, "server_info", None)
    try:
        return info() if callable(info) else info
    except Exception:
        return None


def _resolve_server_title(
    server_name: str,
    config: Any,
    info: Any,
    tool_meta: Mapping[str, Any] | None,
) -> str:
    if isinstance(tool_meta, Mapping):
        connector_name = tool_meta.get("connector_name")
        if isinstance(connector_name, str) and connector_name.strip():
            return connector_name.strip()
    if info is not None:
        if isinstance(info, Mapping):
            for key in ("title", "name"):
                val = info.get(key)
                if isinstance(val, str) and val.strip():
                    return val.strip()
        else:
            for attr in ("title", "name"):
                val = getattr(info, attr, None)
                if isinstance(val, str) and val.strip():
                    return val.strip()
    if config is not None:
        for attr in ("display_name", "title", "name"):
            val = getattr(config, attr, None)
            if isinstance(val, str) and val.strip():
                return val.strip()
    return server_name


def _resolve_icons(tool_meta: Mapping[str, Any] | None, tool: Any = None) -> list[dict[str, Any]]:
    tool_icons = getattr(tool, "icons", None) if tool is not None else None
    normalized = _normalize_icon_list(tool_icons)
    if normalized:
        return normalized
    if isinstance(tool_meta, Mapping):
        meta_icons = _normalize_icon_list(tool_meta.get("icons"))
        if meta_icons:
            return meta_icons
        ui_meta = tool_meta.get("openai/ui")
        if isinstance(ui_meta, Mapping):
            ui_icons = _normalize_icon_list(ui_meta.get("icons"))
            if ui_icons:
                return ui_icons
        icon = tool_meta.get("icon") or tool_meta.get("openai/icon")
        if isinstance(icon, Mapping) and isinstance(icon.get("src"), str) and icon["src"].strip():
            return [{"src": icon["src"].strip()}]
        if isinstance(icon, str) and icon.strip():
            return [{"src": icon.strip()}]
    return []


def _resolve_icon(tool_meta: Mapping[str, Any] | None, tool: Any = None) -> dict[str, Any] | None:
    icons = _resolve_icons(tool_meta, tool=tool)
    return icons[0] if icons else None


def is_tool_viewer_eligible(config: Any, tool: Any) -> bool:
    """Return True when an MCP tool is an eligible plugin/connector viewer entrypoint."""
    tool_meta = getattr(tool, "meta", None)
    if not isinstance(tool_meta, Mapping):
        return False
    plugin_id = _resolve_plugin_id(config, tool_meta)
    return _is_viewer_eligible(config, tool_meta, plugin_id)


def discover_plugin_viewers(manager: Any, *, host_id: str = "local") -> dict[str, Any]:
    """Discover installed plugin file viewers, deep-link URL viewers, and global/thread entrypoints."""
    file_viewers: list[dict[str, Any]] = []
    url_viewers: list[dict[str, Any]] = []
    global_entrypoints: list[dict[str, Any]] = []
    thread_entrypoints: list[dict[str, Any]] = []

    if manager is None:
        return {
            "hostId": host_id,
            "fileViewers": file_viewers,
            "urlViewers": url_viewers,
            "globalEntrypoints": global_entrypoints,
            "threadEntrypoints": thread_entrypoints,
        }

    get_all_tools = getattr(manager, "get_all_tools", None)
    tools_by_server = get_all_tools() if callable(get_all_tools) else {}
    if not isinstance(tools_by_server, Mapping):
        return {
            "hostId": host_id,
            "fileViewers": file_viewers,
            "urlViewers": url_viewers,
            "globalEntrypoints": global_entrypoints,
            "threadEntrypoints": thread_entrypoints,
        }

    get_config = getattr(manager, "get_server_config", None)
    get_client = getattr(manager, "get_client", None)

    for server_name in sorted(tools_by_server.keys()):
        tools = tools_by_server.get(server_name) or []
        config = get_config(server_name) if callable(get_config) else None
        if config is not None and not getattr(config, "enabled", True):
            continue
        client = get_client(server_name) if callable(get_client) else None

        info = _server_info(client)
        server_icons = _normalize_icon_list(
            info.get("icons") if isinstance(info, Mapping) else getattr(info, "icons", None)
        )
        for tool in tools:
            tool_meta = getattr(tool, "meta", None)
            if not isinstance(tool_meta, Mapping):
                continue
            declaration = registered_app_declaration(tool_meta)
            if declaration is None:
                continue
            extracted = extract_all_tool_entrypoints(tool_meta)
            extensions = extracted["extensions"]
            patterns = extracted["patterns"]
            g_entries = extracted["global_entrypoints"]
            t_entries = extracted["thread_entrypoints"]
            if not extensions and not patterns and not g_entries and not t_entries:
                continue

            tool_name = str(getattr(tool, "name", "") or "").strip()
            if not tool_name:
                continue
            tool_title = str(getattr(tool, "title", None) or "").strip() or tool_name
            tool_desc = str(getattr(tool, "description", None) or "").strip()
            plugin_id = _resolve_plugin_id(config, tool_meta)
            if not _is_viewer_eligible(config, tool_meta, plugin_id):
                continue
            server_title = _resolve_server_title(server_name, config, info, tool_meta)
            icons = _resolve_icons(tool_meta, tool=tool)
            icon = icons[0] if icons else None

            tool_summary = {
                "name": tool_name,
                "title": tool_title,
                "description": tool_desc,
                **({"icons": icons} if icons else {}),
            }

            if extensions:
                file_viewers.append({
                    "hostId": host_id,
                    "server": server_name,
                    "serverTitle": server_title,
                    "tool": dict(tool_summary),
                    "resourceUri": declaration.resource_uri,
                    "pluginId": plugin_id,
                    "title": tool_title,
                    "extensions": extensions,
                    **({"serverIcons": server_icons} if server_icons else {}),
                    "icon": icon,
                    **({"icons": icons} if icons else {}),
                })

            if patterns:
                url_viewers.append({
                    "hostId": host_id,
                    "server": server_name,
                    "serverKey": json.dumps([server_name], separators=(",", ":")),
                    "serverTitle": server_title,
                    "tool": dict(tool_summary),
                    "resourceUri": declaration.resource_uri,
                    "pluginId": plugin_id,
                    "title": tool_title,
                    "patterns": patterns,
                    "icon": icon,
                    **({"icons": icons} if icons else {}),
                })

            for g_entry in g_entries:
                global_entrypoints.append({
                    "hostId": host_id,
                    "server": server_name,
                    "serverTitle": server_title,
                    "tool": dict(tool_summary),
                    "resourceUri": declaration.resource_uri,
                    "pluginId": plugin_id,
                    "title": g_entry.get("title") or tool_title,
                    "icons": g_entry.get("icons") or icons,
                    **({k: g_entry[k] for k in ("greeting", "header", "quickAction") if k in g_entry}),
                })

            for t_entry in t_entries:
                thread_entrypoints.append({
                    "hostId": host_id,
                    "server": server_name,
                    "serverTitle": server_title,
                    "tool": dict(tool_summary),
                    "resourceUri": declaration.resource_uri,
                    "pluginId": plugin_id,
                    "title": t_entry.get("title") or tool_title,
                    "icons": t_entry.get("icons") or icons,
                })

    return {
        "hostId": host_id,
        "fileViewers": file_viewers,
        "urlViewers": url_viewers,
        "globalEntrypoints": global_entrypoints,
        "threadEntrypoints": thread_entrypoints,
    }
