"""Computer Use rows backed by actual local plugin inventory and catalog."""
from __future__ import annotations

import hashlib
import json
from pathlib import Path

from backend.config import load_config_layer_stack
from backend.config_layers import ConfigLayerSource
from backend.plugins.manager import (
    MarketplaceRegistry, PluginManager, _assert_marketplace_plugin_installable,
)
from backend.plugins.materializer import MaterializationError
from backend.plugins.policy import _plugin_policy_from_stack


ANY_APP_PLUGINS = ("computer-use@openai-bundled", "computer-use@minicode-bundled")


def computer_use_plugin_controls(workspace_root, selected_plugin_id=None, *, disabled_bundle_manager=None):
    # Desktop Hr/qr uses this complete identity, not any similarly named plugin.
    root = Path(workspace_root) if workspace_root else None
    stack = load_config_layer_stack(
        cwd=root,
        requirements_path=getattr(disabled_bundle_manager, "_requirements_path", None),
        managed_settings_dir=getattr(disabled_bundle_manager, "_managed_settings_dir", None),
    )
    inventory = PluginManager(config_stack=stack).snapshot().to_dict()
    if not inventory["plugins_enabled"]:
        return [], None, None, stack
    if disabled_bundle_manager is not None:
        from backend.feature_flags import load_feature_flags

        effective = stack.effective_config()
        flags = load_feature_flags(effective, requirements=stack.requirements)
        bundle = effective.get("plugins", {}).get(selected_plugin_id, {})
        # Desktop XEf4/m9KI and xF7i gate the visible plugin independently
        # of the hidden bundle's opt-in default.
        if (stack.requirements.raw.get("allow_browser_and_computer_use") is False
                or not flags.enabled("computer_use", default=True)
                or "enabled" in bundle.get("mcp_servers", {}).get("cua_repl", {})):
            return [], None, None, stack
        selected_plugin_id = None
    policy = _plugin_policy_from_stack(stack)
    marketplaces = MarketplaceRegistry(config_stack=stack, workspace_root=root, include_bundled=True).list(policy=policy)
    candidates = [(identity,
        next((item for item in inventory["plugins"] if item["id"] == identity), None),
        next((record for record in marketplaces if record["name"] == identity.split("@", 1)[1]
            and record.get("status") == "ready"), None)) for identity in ANY_APP_PLUGINS]
    selected = next((item for item in candidates if item[0] == selected_plugin_id and item[1] is not None), None) if selected_plugin_id else next((item for item in candidates if item[1] is not None), None)
    if selected is None and selected_plugin_id is None:
        selected = next((item for item in candidates if item[2] is not None
            and any(plugin["id"] == item[0] for plugin in item[2]["plugins"])), None)
    if selected is None:
        return [], None, None, stack
    plugin_id, installed, marketplace = selected
    catalog = next((item for item in marketplace["plugins"] if item["id"] == plugin_id), None) if marketplace else None
    if installed is None and catalog is None:
        return [], None, None, stack
    errors = list(installed["load_errors"]) if installed else []
    installable = False
    if catalog is not None:
        if catalog.get("load_error"):
            errors.append(catalog["load_error"])
        else:
            try:
                _assert_marketplace_plugin_installable(catalog, product="MINICODE")
                installable = True
            except MaterializationError as error:
                errors.append(str(error))
    metadata = installed if installed is not None else catalog.get("interface", {})
    catalog_valid = catalog is not None and not catalog.get("load_error")
    asset_source = installed if installed is not None else (catalog if catalog_valid else None)
    icon_variant = asset_source.get("iconVariant") if asset_source else None
    icon_variants = list(asset_source.get("iconVariants") or []) if asset_source else []
    asset_path = (
        asset_source.get("path") if installed is not None else asset_source.get("resolved_path")
    ) if asset_source else None
    mutable = inventory["feature_enabled"] and policy.managed_state(plugin_id) is None
    enabled_origin = stack.origins().get(f"plugins.{plugin_id}.enabled")
    writable_enabled = enabled_origin is None or enabled_origin.source.precedence <= ConfigLayerSource("user").precedence
    if disabled_bundle_manager is not None:
        from backend.mcp.cua_repl import is_computer_cua_declaration, plugin_cua_declaration

        # An already-disabled server skips MCP policy evaluation. Check the
        # actual visible declaration before offering an action on its behalf.
        if not mutable or not writable_enabled or errors or (not installed and not installable):
            return [], None, None, stack
        candidate = installed or catalog
        if not candidate.get("path") or (installed and not installed["trust"]["allowed"]):
            return [], None, None, stack
        try:
            declared = plugin_cua_declaration(disabled_bundle_manager, candidate, config_stack=stack)
        except (ValueError, OSError, RuntimeError):
            return [], None, None, stack
        if (declared is None or not declared.enabled or declared.environment_id != "local"
                or not is_computer_cua_declaration(declared.name, declared.env)):
            return [], None, None, stack
    control = {
        "kind": "plugin", "id": "any-app", "plugin_id": plugin_id,
        "plugin_name": "computer-use", "marketplace": plugin_id.split("@", 1)[1],
        "display_name": metadata.get("displayName") or "computer-use",
        "installed": installed is not None, "enabled": bool(installed and installed["enabled"]),
        "can_install": installed is None and installable and mutable,
        "can_toggle": bool(installed and installed["trust"]["allowed"] and mutable and writable_enabled),
        "icon_url": metadata.get("iconUrl") or (asset_source.get("iconUrl") if asset_source else None) or None,
        "load_errors": errors,
        "plugin_path": asset_path if asset_path and icon_variant else None,
        "icon_variant": icon_variant or None,
        "icon_variants": icon_variants,
    }
    record = [control, installed, catalog, marketplace["source"] if marketplace is not None else None]
    revision = hashlib.sha256(json.dumps(record, sort_keys=True).encode()).hexdigest()
    return [control], revision, installed, stack
