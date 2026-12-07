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
