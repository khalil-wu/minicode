"""Codex `.app.json` App Connectors parsing, policy evaluation, runtime projection, and MCP routing."""
from __future__ import annotations

from dataclasses import dataclass, field
import json
import os
from pathlib import Path
import re
from typing import Any, Iterable, Mapping

CODEX_APPS_MCP_SERVER_NAME = "codex_apps"
DEFAULT_CODEX_APPS_MCP_PRODUCT_SKU = "codex"
CODEX_CONNECTORS_TOKEN_ENV_VAR = "CODEX_CONNECTORS_TOKEN"

_VALID_APPROVAL_MODES = frozenset({"auto", "prompt", "approve"})
_APP_MENTION_RE = re.compile(r"(?<!\\)\[\$([^\]\r\n]+)\]\(app://([^)\s]+)\)")


@dataclass(frozen=True, slots=True)
class AppDeclaration:
    """One connector declaration parsed from a plugin `.app.json` payload."""

    name: str
    connector_id: str
    category: str | None = None

    def to_dict(self) -> dict[str, Any]:
        payload: dict[str, Any] = {"name": self.name, "connector_id": self.connector_id}
        if self.category is not None:
            payload["category"] = self.category
        return payload


def _cleaned_optional_str(value: Any) -> str | None:
    if not isinstance(value, str):
        return None
    cleaned = value.strip()
    return cleaned or None


def parse_plugin_app_config(raw: str | Mapping[str, Any]) -> list[AppDeclaration]:
    """Parse ordered App Connector declarations from `.app.json` text or mapping."""
    payload = json.loads(raw) if isinstance(raw, str) else raw
    if not isinstance(payload, Mapping):
        raise ValueError("Plugin app configuration must be a JSON object")
    raw_apps = payload.get("apps") if isinstance(payload.get("apps"), Mapping) else payload
    if not isinstance(raw_apps, Mapping):
        return []
    declarations: list[AppDeclaration] = []
    for name, item in raw_apps.items():
        if not isinstance(item, Mapping):
            continue
        connector_id = item.get("id")
        if not isinstance(connector_id, str):
            continue
        declarations.append(
            AppDeclaration(
                name=str(name),
                connector_id=connector_id,
                category=_cleaned_optional_str(item.get("category")),
            )
        )
    return declarations


def _resolve_relative_app_path(plugin_dir: Path, raw_path: str) -> Path | None:
    stripped = str(raw_path or "").strip()
    if not stripped or "\x00" in stripped or stripped.startswith(("/", "\\", "~")) or re.match(r"^[A-Za-z]:", stripped):
        return None
    try:
        plugin_root = plugin_dir.resolve()
        candidate = (plugin_root / stripped).resolve()
        candidate.relative_to(plugin_root)
    except (OSError, ValueError):
        return None
    return candidate


def load_plugin_app_declarations(plugin_dir: Path, declaration: Any = None) -> list[AppDeclaration]:
    """Load App Connector declarations from an inline manifest object or relative `.app.json` file."""
    if isinstance(declaration, Mapping):
        try:
            return parse_plugin_app_config(declaration)
        except ValueError:
            return []
    raw_path = declaration if isinstance(declaration, str) and declaration.strip() else ".app.json"
    candidate = _resolve_relative_app_path(plugin_dir, raw_path)
    if candidate is None or not candidate.is_file():
        return []
    try:
        return parse_plugin_app_config(candidate.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, ValueError, json.JSONDecodeError):
        return []


@dataclass(frozen=True, slots=True)
class PluginConnectorSource:
    """Connector declarations contributed by one plugin package."""

    plugin_id: str
    plugin_display_name: str
    connector_ids: tuple[str, ...]

    @classmethod
    def from_declarations(
        cls,
        plugin_id: str,
        plugin_display_name: str,
        declarations: Iterable[AppDeclaration],
    ) -> PluginConnectorSource:
        return cls.from_connector_ids(
            plugin_id,
            plugin_display_name,
            (decl.connector_id for decl in declarations),
        )

    @classmethod
    def from_connector_ids(
        cls,
        plugin_id: str,
        plugin_display_name: str,
        connector_ids: Iterable[str],
    ) -> PluginConnectorSource:
        seen: set[str] = set()
        ordered: list[str] = []
        for raw_id in connector_ids:
            cid = str(raw_id or "")
            if not cid.strip() or cid in seen:
                continue
            seen.add(cid)
            ordered.append(cid)
        return cls(str(plugin_id), str(plugin_display_name), tuple(ordered))


@dataclass(frozen=True)
class ConnectorSnapshot:
    """Resolved enabled/disabled connector IDs and plugin attribution."""

    connector_ids: tuple[str, ...] = ()
    plugin_display_names_by_connector_id: dict[str, tuple[str, ...]] = field(default_factory=dict)
    disabled_connector_ids: frozenset[str] = frozenset()

    @classmethod
    def from_plugin_sources(
        cls,
        sources: Iterable[PluginConnectorSource],
        *,
        disabled_plugin_ids: Iterable[str] = (),
        canonical_disabled_connector_ids: Iterable[str] = (),
    ) -> ConnectorSnapshot:
        disabled_plugins = {str(item) for item in disabled_plugin_ids}
        canonical_disabled = {str(item) for item in canonical_disabled_connector_ids if str(item).strip()}
        connector_ids: list[str] = []
        seen_connectors: set[str] = set()
        display_names: dict[str, list[str]] = {}
        disabled_connectors: set[str] = set()

        for source in sources:
            if source.plugin_id in disabled_plugins:
                disabled_connectors.update(source.connector_ids)
                continue
            for cid in source.connector_ids:
                if cid in canonical_disabled:
                    continue
                if cid not in seen_connectors:
                    seen_connectors.add(cid)
                    connector_ids.append(cid)
                display_names.setdefault(cid, []).append(source.plugin_display_name)

        disabled_connectors -= seen_connectors
        disabled_connectors.update(canonical_disabled)
        deduped_names = {
            cid: tuple(sorted(set(names)))
            for cid, names in display_names.items()
        }
        return cls(
            connector_ids=tuple(connector_ids),
            plugin_display_names_by_connector_id=deduped_names,
            disabled_connector_ids=frozenset(disabled_connectors),
        )

    def plugin_display_names_for_connector_id(self, connector_id: str) -> tuple[str, ...]:
        return self.plugin_display_names_by_connector_id.get(connector_id, ())


@dataclass(frozen=True, slots=True)
class AppToolPolicy:
    """Effective enablement and approval mode for one connector tool."""

    enabled: bool = True
    approval: str = "auto"


def _deep_merge_dicts(target: dict[str, Any], overlay: Mapping[str, Any]) -> None:
    for key, value in overlay.items():
        if isinstance(value, Mapping) and isinstance(target.get(key), dict):
            _deep_merge_dicts(target[key], value)
        elif isinstance(value, Mapping):
            target[key] = _clone_mapping(value)
        else:
            target[key] = value


def _clone_mapping(mapping: Mapping[str, Any]) -> dict[str, Any]:
    out: dict[str, Any] = {}
    _deep_merge_dicts(out, mapping)
    return out


def _normalize_approval_mode(raw: Any) -> str | None:
    if isinstance(raw, str):
        cleaned = raw.strip().lower()
        if cleaned in _VALID_APPROVAL_MODES:
            return cleaned
    return None


def _read_apps_config(config_stack: Any | None) -> dict[str, Any]:
    """Merge plugin `apps` overlays (alphabetical precedence) followed by top-level `apps`."""
    if config_stack is None:
        return {}
    if isinstance(config_stack, Mapping):
        effective = config_stack
    else:
        get_effective = getattr(config_stack, "effective_config", None)
        effective = get_effective() if callable(get_effective) else {}
    if not isinstance(effective, Mapping):
        return {}

    merged: dict[str, Any] = {}
    plugins = effective.get("plugins")
    if isinstance(plugins, Mapping):
        default_plugin_cfg = plugins.get("_default")
        default_plugins_enabled = (
            bool(default_plugin_cfg.get("enabled"))
            if isinstance(default_plugin_cfg, Mapping) and isinstance(default_plugin_cfg.get("enabled"), bool)
            else True
        )
        # Codex iterates plugin names in reverse alphabetical order so earlier names win.
        for name in sorted(plugins.keys(), reverse=True):
            if name == "_default":
                continue
            plugin_cfg = plugins.get(name)
            if not isinstance(plugin_cfg, Mapping):
                continue
            explicit_enabled = plugin_cfg.get("enabled")
            allowed = (
                bool(explicit_enabled)
                if isinstance(explicit_enabled, bool)
                else default_plugins_enabled
            )
            if not allowed:
                continue
            plugin_apps = plugin_cfg.get("apps")
            if isinstance(plugin_apps, Mapping):
                overlay = {k: v for k, v in plugin_apps.items() if k != "_default"}
                if overlay:
                    _deep_merge_dicts(merged, overlay)
    top_apps = effective.get("apps")
    if isinstance(top_apps, Mapping):
        _deep_merge_dicts(merged, top_apps)
    return merged


def _read_requirements_apps(config_stack: Any | None) -> Mapping[str, Any]:
    if config_stack is None:
        return {}
    requirements = getattr(config_stack, "requirements", None)
    if requirements is None:
        return {}
    raw_reqs = getattr(requirements, "apps", None)
    if not isinstance(raw_reqs, Mapping):
        raw_root = getattr(requirements, "raw", None)
        if isinstance(raw_root, Mapping):
            raw_reqs = raw_root.get("apps")
    if not isinstance(raw_reqs, Mapping):
        return {}
    # Support canonical flat `[apps.<connector_id>]` (AppsRequirementsToml) and legacy `{"apps": {...}}`.
    if (
        len(raw_reqs) == 1
        and isinstance(raw_reqs.get("apps"), Mapping)
        and all(isinstance(v, Mapping) for v in raw_reqs["apps"].values())
        and not any(k in raw_reqs["apps"] for k in ("enabled", "tools", "default_tools_approval_mode"))
    ):
        return raw_reqs["apps"]
    return raw_reqs


class AppToolPolicyEvaluator:
    """Resolve app enablement and per-tool approval policy from config + requirements."""

    def __init__(self, config_stack: Any | None = None) -> None:
        self._apps_config = _read_apps_config(config_stack)
        self._requirements = _read_requirements_apps(config_stack)

    def _app_entry(self, connector_id: str | None) -> Mapping[str, Any]:
        if not connector_id:
            return {}
        entry = self._apps_config.get(connector_id)
        return entry if isinstance(entry, Mapping) else {}

    def _default_entry(self) -> Mapping[str, Any]:
        entry = self._apps_config.get("_default")
        return entry if isinstance(entry, Mapping) else {}

    def _requirement_entry(self, connector_id: str | None) -> Mapping[str, Any]:
        if not connector_id:
            return {}
        entry = self._requirements.get(connector_id)
        return entry if isinstance(entry, Mapping) else {}

    def app_enabled(self, connector_id: str | None) -> bool:
        default_enabled = self._default_entry().get("enabled")
        default_val = bool(default_enabled) if isinstance(default_enabled, bool) else True
        if not connector_id:
            return default_val
        entry = self._app_entry(connector_id)
        app_val = entry.get("enabled")
        enabled = bool(app_val) if isinstance(app_val, bool) else default_val
        req_entry = self._requirement_entry(connector_id)
        if req_entry.get("enabled") is False:
            return False
        return enabled

    def resolve_explicit_approval(
        self,
        *,
        connector_id: str | None,
        tool_name: str,
        tool_title: str | None = None,
        link_id: str | None = None,
    ) -> tuple[str | None, bool]:
        """Return `(approval_mode, is_managed)` following Codex `app_tool_policy.rs:255-270`."""
        managed = self._managed_tool_approval(connector_id, tool_name, tool_title=tool_title)
        if managed is not None:
            return managed, True

        default_cfg = self._default_entry()
        app_cfg = self._app_entry(connector_id)
        tools_cfg = app_cfg.get("tools")
        tool_cfg: Any = None
        if isinstance(tools_cfg, Mapping):
            tool_cfg = tools_cfg.get(tool_name)
            if tool_cfg is None and tool_title:
                tool_cfg = tools_cfg.get(tool_title)
        tool_map = tool_cfg if isinstance(tool_cfg, Mapping) else {}

        approval = _normalize_approval_mode(tool_map.get("approval_mode"))
        if approval is None and link_id:
            links_cfg = app_cfg.get("links")
            link_cfg = links_cfg.get(link_id) if isinstance(links_cfg, Mapping) else None
            if isinstance(link_cfg, Mapping):
                approval = _normalize_approval_mode(link_cfg.get("default_tools_approval_mode"))
        if approval is None:
            approval = _normalize_approval_mode(app_cfg.get("default_tools_approval_mode"))
        if approval is None and connector_id:
            approval = _normalize_approval_mode(default_cfg.get("default_tools_approval_mode"))
        return approval, False

    def policy(
        self,
        *,
        connector_id: str | None,
        tool_name: str,
        destructive_hint: bool | None = None,
        open_world_hint: bool | None = None,
        link_id: str | None = None,
        tool_title: str | None = None,
    ) -> AppToolPolicy:
        default_cfg = self._default_entry()
        app_cfg = self._app_entry(connector_id)
        tools_cfg = app_cfg.get("tools")
        tool_cfg: Any = None
        if isinstance(tools_cfg, Mapping):
            tool_cfg = tools_cfg.get(tool_name)
            if tool_cfg is None and tool_title:
                tool_cfg = tools_cfg.get(tool_title)
        tool_map = tool_cfg if isinstance(tool_cfg, Mapping) else {}

        # Resolve approval BEFORE disabled check (codex-rs/connectors/src/app_tool_policy.rs:255-277).
        explicit_approval, _is_managed = self.resolve_explicit_approval(
            connector_id=connector_id,
            tool_name=tool_name,
            tool_title=tool_title,
            link_id=link_id,
        )
        approval = explicit_approval or "auto"

        if not self.app_enabled(connector_id):
            return AppToolPolicy(enabled=False, approval=approval)

        # 1. Per-tool explicit enabled flag takes precedence.
        explicit_enabled = tool_map.get("enabled")
        if isinstance(explicit_enabled, bool):
            return AppToolPolicy(enabled=explicit_enabled, approval=approval)

        # 2. Per-app explicit default_tools_enabled short-circuits hint filtering (L283-285).
        app_default_tools_enabled = app_cfg.get("default_tools_enabled")
        if isinstance(app_default_tools_enabled, bool):
            return AppToolPolicy(enabled=app_default_tools_enabled, approval=approval)

        # 3. Fail-closed MCP annotation hint defaults: omitted hint defaults to True (L287-305).
        destructive_enabled_raw = app_cfg.get("destructive_enabled")
        if not isinstance(destructive_enabled_raw, bool):
            destructive_enabled_raw = default_cfg.get("destructive_enabled")
        destructive_enabled = True if not isinstance(destructive_enabled_raw, bool) else destructive_enabled_raw

        open_world_enabled_raw = app_cfg.get("open_world_enabled")
        if not isinstance(open_world_enabled_raw, bool):
            open_world_enabled_raw = default_cfg.get("open_world_enabled")
        open_world_enabled = True if not isinstance(open_world_enabled_raw, bool) else open_world_enabled_raw

        eff_destructive_hint = True if destructive_hint is None else bool(destructive_hint)
        eff_open_world_hint = True if open_world_hint is None else bool(open_world_hint)
        enabled = (
            (destructive_enabled or not eff_destructive_hint)
            and (open_world_enabled or not eff_open_world_hint)
        )
        return AppToolPolicy(enabled=enabled, approval=approval)

    def _managed_tool_approval(
        self,
        connector_id: str | None,
        tool_name: str,
        *,
        tool_title: str | None = None,
    ) -> str | None:
        app_req = self._requirement_entry(connector_id)
        if not app_req:
            return None
        req_tools = app_req.get("tools")
        if isinstance(req_tools, Mapping):
            tool_req = req_tools.get(tool_name)
            if tool_req is None and tool_title:
                tool_req = req_tools.get(tool_title)
            if isinstance(tool_req, Mapping):
                mode = _normalize_approval_mode(tool_req.get("approval_mode"))
                if mode is not None:
                    return mode
        return _normalize_approval_mode(app_req.get("default_tools_approval_mode"))


@dataclass(frozen=True, slots=True)
class InstalledConnectorRuntime:
    """Projected installation and callability state for one runtime connector."""

    id: str
    runtime_name: str | None
    enabled: bool
    callable: bool


def connector_tool_is_synthetic(meta: Mapping[str, Any] | None) -> bool:
    return isinstance(meta, Mapping) and meta.get("synthetic_link") is True


def connector_tool_model_visible(meta: Mapping[str, Any] | None) -> bool:
    ui = meta.get("ui") if isinstance(meta, Mapping) else None
    visibility = ui.get("visibility") if isinstance(ui, Mapping) else None
    return not isinstance(visibility, list) or "model" in visibility


def installed_connector_runtime(
    config_stack: Any | None,
    tools: Iterable[Any],
) -> list[InstalledConnectorRuntime]:
    """Project raw `codex_apps` MCP tool definitions into connector runtime rows."""
    evaluator = AppToolPolicyEvaluator(config_stack)
    apps: dict[str, tuple[str | None, bool]] = {}

    for tool in tools:
        meta = getattr(tool, "meta", None) if not isinstance(tool, Mapping) else tool.get("meta")
        if not isinstance(meta, Mapping):
            meta = {}
        if connector_tool_is_synthetic(meta):
            continue
        raw_cid = meta.get("connector_id")
        connector_id = raw_cid.strip() if isinstance(raw_cid, str) else ""
        if not connector_id:
            continue
        raw_cname = meta.get("connector_name")
        runtime_name = raw_cname.strip() if isinstance(raw_cname, str) and raw_cname.strip() else None

        current_name, current_callable = apps.get(connector_id, (None, False))
        if current_name is None and runtime_name is not None:
            current_name = runtime_name

        tool_name = str(tool.get("name") if isinstance(tool, Mapping) else getattr(tool, "name", "") or "")
        ann = (tool.get("annotations") if isinstance(tool, Mapping) else getattr(tool, "annotations", None)) or {}
        tool_title = (
            (ann.get("title") if isinstance(ann, Mapping) else None)
            or (tool.get("title") if isinstance(tool, Mapping) else getattr(tool, "title", None))
        )
        if not isinstance(tool_title, str) or not tool_title.strip():
            tool_title = None
        raw_link_id = meta.get("link_id") or meta.get("linkId")
        link_id = raw_link_id.strip() if isinstance(raw_link_id, str) and raw_link_id.strip() else None
        destructive_hint = ann.get("destructiveHint") if isinstance(ann, Mapping) else None
        open_world_hint = ann.get("openWorldHint") if isinstance(ann, Mapping) else None
        if not isinstance(destructive_hint, bool):
            destructive_hint = None
        if not isinstance(open_world_hint, bool):
            open_world_hint = None

        policy = evaluator.policy(
            connector_id=connector_id,
            tool_name=tool_name,
            destructive_hint=destructive_hint,
            open_world_hint=open_world_hint,
            link_id=link_id,
            tool_title=tool_title,
        )
        model_visible = connector_tool_model_visible(meta)
        apps[connector_id] = (current_name, current_callable or (model_visible and policy.enabled))

    return [
        InstalledConnectorRuntime(
            id=cid,
            runtime_name=info[0],
            enabled=evaluator.app_enabled(cid),
            callable=info[1],
        )
        for cid, info in sorted(apps.items(), key=lambda pair: pair[0])
    ]


def _normalize_codex_apps_base_url(base_url: str) -> str:
    trimmed = base_url.strip().rstrip("/")
    if (trimmed.startswith("https://chatgpt.com") or trimmed.startswith("https://chat.openai.com")) and "/backend-api" not in trimmed:
        return f"{trimmed}/backend-api"
    return trimmed


def codex_apps_mcp_url_for_base_url(base_url: str) -> str:
    normalized = _normalize_codex_apps_base_url(base_url)
    if "/backend-api" not in normalized and "/api/codex" not in normalized:
        normalized = f"{normalized}/api/codex"
    return f"{normalized}/ps/mcp"


def codex_apps_mcp_server_config_mapping(
    chatgpt_base_url: str,
    *,
    product_sku: str | None = None,
    originator: str | None = None,
    bearer_token_env_var: str | None = None,
    explicit_url: str | None = None,
) -> dict[str, Any]:
    """Build the Streamable HTTP configuration dict for `codex_apps`."""
    headers: dict[str, str] = {
        "X-OpenAI-Product-Sku": (product_sku or DEFAULT_CODEX_APPS_MCP_PRODUCT_SKU).strip() or DEFAULT_CODEX_APPS_MCP_PRODUCT_SKU,
    }
    if originator and originator.strip():
        headers["originator"] = originator.strip()
    token_env = bearer_token_env_var
    if token_env is None and str(os.environ.get(CODEX_CONNECTORS_TOKEN_ENV_VAR) or "").strip():
        token_env = CODEX_CONNECTORS_TOKEN_ENV_VAR
    url = explicit_url.strip() if isinstance(explicit_url, str) and explicit_url.strip() else codex_apps_mcp_url_for_base_url(chatgpt_base_url)
    payload: dict[str, Any] = {
        "transport": "http",
        "url": url,
        "http_headers": headers,
        "enabled": True,
        "required": False,
        "startup_timeout_sec": 30,
    }
    if token_env:
        payload["bearer_token_env_var"] = token_env
    return payload


def resolve_codex_apps_gateway(config_stack: Any | None) -> tuple[bool, dict[str, Any] | None]:
    """Return `(route_available, server_config_mapping)` when `codex_apps` gateway is configured."""
    if config_stack is None:
        return False, None
    effective = config_stack.effective_config() if hasattr(config_stack, "effective_config") else (
        config_stack if isinstance(config_stack, Mapping) else {}
    )
    if not isinstance(effective, Mapping):
        return False, None

    from backend.feature_flags import load_feature_flags

    reqs = getattr(getattr(config_stack, "requirements", None), "feature_requirements", None)
    flags = load_feature_flags(effective, managed_requirements=reqs or {})
    if not flags.enabled("apps"):
        return False, None

    mcp_servers = effective.get("mcp_servers")
    explicit_server = mcp_servers.get(CODEX_APPS_MCP_SERVER_NAME) if isinstance(mcp_servers, Mapping) else None
    if isinstance(explicit_server, Mapping) and explicit_server.get("url"):
        if explicit_server.get("enabled") is False:
            return False, None
        return True, {
            **dict(explicit_server),
            "transport": str(explicit_server.get("transport") or "http"),
        }

    apps_section = effective.get("apps") if isinstance(effective.get("apps"), Mapping) else {}
    apps_url = apps_section.get("codex_apps_url") or effective.get("codex_apps_url")
    base_url = effective.get("chatgpt_base_url") or os.environ.get("CODEX_CHATGPT_BASE_URL", "")
    token_present = bool(str(os.environ.get(CODEX_CONNECTORS_TOKEN_ENV_VAR) or "").strip())

    if isinstance(apps_url, str) and apps_url.strip():
        return True, codex_apps_mcp_server_config_mapping(
            "",
            explicit_url=apps_url.strip(),
            product_sku=_cleaned_optional_str(effective.get("apps_mcp_product_sku")),
            originator=_cleaned_optional_str(effective.get("originator")),
        )
    if token_present and isinstance(base_url, str) and base_url.strip():
        return True, codex_apps_mcp_server_config_mapping(
            base_url,
            product_sku=_cleaned_optional_str(effective.get("apps_mcp_product_sku")),
            originator=_cleaned_optional_str(effective.get("originator")),
        )
    return False, None


def apply_app_mcp_routing_policy(
    apps: list[AppDeclaration],
    mcp_servers: dict[str, Any],
    *,
    apps_route_available: bool,
    plugin_active: bool,
) -> list[AppDeclaration]:
    """Enforce Codex `app_mcp_routing.rs` deduplication between `.app.json` and `.mcp.json`."""
    if not apps_route_available:
        apps.clear()
        return apps
    if plugin_active and apps:
        declared_names = {app.name for app in apps}
        for server_name in list(mcp_servers.keys()):
            if server_name in declared_names:
                mcp_servers.pop(server_name, None)
    return apps


def extract_app_mentions(text: str) -> list[dict[str, str]]:
    """Extract `[$app-name](app://connector_id)` mentions in source order, deduplicated by id."""
    seen: set[str] = set()
    mentions: list[dict[str, str]] = []
    for match in _APP_MENTION_RE.finditer(str(text or "")):
        name = match.group(1).strip()
        connector_id = match.group(2).strip()
        if not name or not connector_id or connector_id in seen:
            continue
        seen.add(connector_id)
        mentions.append({
            "name": name,
            "connector_id": connector_id,
            "path": f"app://{connector_id}",
        })
    return mentions
