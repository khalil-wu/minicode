"""Select CUA surfaces from the captured source and actual desktop bridge."""
from __future__ import annotations

from dataclasses import replace
import os
import shutil

import httpx

from backend.mcp.cua_repl import is_configured_cua
from backend.mcp.native_cua_runtime import NATIVE_PROVIDER, is_native_cua
from backend.tools.embedded_browser_service import EmbeddedBrowserService


SOURCE = "builtin:cua_repl-selection"
_BUNDLED_SYSTEM_CUA_SOURCES = frozenset({
    "plugin:unified-computer-use@minicode-bundled",
    "plugin:unified-computer-use@openai-bundled",
})


async def _browser_enabled(warnings) -> bool:
    try:
        service = EmbeddedBrowserService.configured()
    except ConnectionError:
        return False
    try:
        async with httpx.AsyncClient(timeout=5, follow_redirects=False, trust_env=False) as client:
            response = await client.get(service.endpoint.rstrip("/") + "/v1/health", headers=service.headers)
            response.raise_for_status()
            health = response.json()
    except (httpx.HTTPError, ValueError):
        warnings.append("The embedded browser bridge is unavailable for CUA selection")
        return False
    return isinstance(health, dict) and health.get("browserEnabled") is True


async def select_cua_config(configs, *, runtime, policy, warnings):
    """Keep explicit declarations; compose only an enabled native plugin source."""
    from backend.mcp.manager import MCPServerConfig

    selected = configs.get("cua_repl")
    if selected is not None:
        if not is_configured_cua(selected):
            return None  # The canonical name belongs to an ordinary explicit server.
        selected = runtime.apply_authority(selected)
        if (
            not selected.enabled
            and not selected.disabled_reason
            and selected.source in _BUNDLED_SYSTEM_CUA_SOURCES
        ):
            # The hidden system `unified-computer-use` bundle ships `cua_repl`
            # disabled by default so desktop computer-use remains opt-in while
            # lifecycle hooks stay available. Fall through to automatic browser
            # CUA selection unless policy denies or restricts it.
            selected = None
        elif not selected.enabled or not selected.source.startswith("plugin:") or not is_native_cua(selected):
            return selected
    if selected is None and policy.strict_plugin_only:
        return None

    attachment = runtime.snapshot.primary()
    if attachment is None or attachment.is_remote:
        return selected
    if not await _browser_enabled(warnings):
        return selected
    if selected is not None:
        surfaces = tuple(dict.fromkeys(value.strip() for value in selected.env["CUA_REPL_ENABLED_SURFACES"].split(",")
            if value.strip()))
        return replace(selected, env={**selected.env,
            "CUA_REPL_ENABLED_SURFACES": ",".join(dict.fromkeys((*surfaces, "browser")))})

    command = os.environ.get("MINICODE_EDITOR_NODE") or shutil.which("node")
    if command is None:
        return None
    selected = MCPServerConfig("cua_repl", command=command,
        env={"CUA_REPL_ENABLED_SURFACES": "browser", "MINICODE_CUA_PROVIDER": NATIVE_PROVIDER},
        source=SOURCE, cwd=attachment.selection.cwd, environment_id=attachment.selection.environment_id,
        omit_tools_from=["code_mode", "deferred"])
    if not policy.allows(selected):
        selected = replace(selected, enabled=False, disabled_reason="Blocked by MiniCode MCP policy")
    else:
        reason = policy.disabled_reason(selected)
        selected = replace(selected, enabled=reason is None, disabled_reason=reason or "")
    return runtime.apply_authority(selected)


def cua_owns_default_browser_catalog(registry, *, requested_policy, active_policy,
        permission_checker=None, permission_context=None, permission_decisions=None) -> bool:
    """Project one ready browser owner through the actual model policy boundary."""
    from backend.mcp.cua_repl import CuaReplMCPClient, SOURCE_PREFIX
    from backend.mcp.registry import MCPToolProxy
    from backend.tools.browser_control_tool import BrowserControlTool

    browser = registry.get_tool("browser_control")
    if type(browser) is not BrowserControlTool:
        return False
    spec = registry.get_tool_spec("browser_control")
    if requested_policy is not None and (
            any(name in requested_policy.enabled_tools for name in spec.policy_names)
            or spec.toolset in requested_policy.enabled_toolsets
            or any(clause.allows(spec) for clause in requested_policy.availability_filters)):
        return False
    mcp_registry = registry.mcp_tool_registry
    manager = mcp_registry._mcp_manager if mcp_registry is not None else None
    if manager is None:
        return False
    config = manager.get_server_config("cua_repl")
    if (config is None or not config.enabled or not config.source.startswith(SOURCE_PREFIX)
            or not is_native_cua(config) or "browser" not in {
                value.strip() for value in config.env.get("CUA_REPL_ENABLED_SURFACES", "").split(",")}):
        return False
    client = manager.get_client("cua_repl")
    if not isinstance(client, CuaReplMCPClient) or not client.native:
        return False

    def view(name):
        return registry.get_schema_view(name, toolset_policy=active_policy,
            permission_checker=permission_checker, permission_context=permission_context,
            permission_decisions=permission_decisions, materialize_schema=False)

    for name in mcp_registry._server_tools.get("cua_repl", ()):
        proxy = registry.get_tool(name)
        if (not isinstance(proxy, MCPToolProxy) or proxy._manager is not manager
                or proxy.server_name != "cua_repl" or proxy._tool_def.name != "js"
                or proxy._client is not client or not proxy._catalog_is_current()):
            continue
        projected = view(name)
        if not projected.schema_available:
            continue
        if projected.direct:
            return True
        if projected.code_mode_available:
            execution = view("tool_exec")
            if execution is not None and execution.direct and execution.schema_available:
                return True
        if projected.exposure in {"deferred", "deferred_model_only"}:
            search = view("tool_search")
            if search is not None and search.direct and search.schema_available:
                return True
    return False
