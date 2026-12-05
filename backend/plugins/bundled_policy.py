"""Bundled plugin governance policy registry, dual-surface visibility, and auto-install.

1:1 aligned with Codex Desktop `early-bootstrap.js` module `84766` and `webview 348410`:
- Distinguishes UI surface (`hidden`) from executor surface (`excludeFromExecutor`):
  system hidden plugins (`codex-app-tools`, `unified-computer-use`, `codex-dream-memory`)
  are hidden from user-facing plugin marketplaces/lists while remaining active for the
  agent executor, MCP runtime, and hooks pipeline.
- Supports `installWhenMissing`, `installWhenMissingRequiresOptIn`, and managed policy
  disable switches (`BROWSER_USE_BUNDLED_PLUGIN_AUTO_INSTALL_DISABLED`,
  `COMPUTER_USE_BUNDLED_PLUGIN_AUTO_INSTALL_DISABLED`, etc.).
- Respects explicit user uninstall / disable decisions so auto-install never overrides
  user intent.
"""
from __future__ import annotations

import json
import logging
import os
from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal

from backend.plugins.identity import normalize_plugin_id, parse_plugin_id, plugin_id

logger = logging.getLogger(__name__)

BUNDLED_MARKETPLACE_NAMES = frozenset({"minicode-bundled", "openai-bundled"})

Surface = Literal["ui", "executor"]


@dataclass(frozen=True)
class BundledPluginPolicy:
    name: str
    hidden: bool = False
    exclude_from_executor: bool = False
    install_when_missing: bool = False
    install_when_missing_requires_opt_in: bool = False
    mcp_server_name: str | None = None
    auto_install_disable_keys: tuple[str, ...] = ()
    category: str = "Productivity"

    def to_dict(self) -> dict[str, Any]:
        return {
            "name": self.name,
            "hidden": self.hidden,
            "excludeFromExecutor": self.exclude_from_executor,
            "installWhenMissing": self.install_when_missing,
            "installWhenMissingRequiresOptIn": self.install_when_missing_requires_opt_in,
            "mcpServerName": self.mcp_server_name,
            "autoInstallDisableKeys": list(self.auto_install_disable_keys),
            "category": self.category,
        }


# 1:1 16-slot registry aligned with Codex Desktop `early-bootstrap.js` module `84766`.
BUNDLED_PLUGIN_POLICIES: Mapping[str, BundledPluginPolicy] = {
    entry.name: entry
    for entry in (
        # System hidden plugins: hidden from UI, active in executor, auto-installed when missing
        BundledPluginPolicy(
            name="codex-app-tools",
            hidden=True,
            exclude_from_executor=False,
            install_when_missing=True,
            mcp_server_name="codex_app",
            category="Developer Tools",
        ),
        BundledPluginPolicy(
            name="unified-computer-use",
            hidden=True,
            exclude_from_executor=False,
            install_when_missing=True,
            mcp_server_name="cua_repl",
            auto_install_disable_keys=("COMPUTER_USE_BUNDLED_PLUGIN_AUTO_INSTALL_DISABLED",),
            category="Engineering",
        ),
        BundledPluginPolicy(
            name="codex-dream-memory",
            hidden=True,
            exclude_from_executor=False,
            install_when_missing=True,
            category="Productivity",
        ),
        # Visible plugins auto-installed when missing
        BundledPluginPolicy(
            name="browser",
            hidden=False,
            exclude_from_executor=False,
            install_when_missing=True,
            auto_install_disable_keys=("BROWSER_USE_BUNDLED_PLUGIN_AUTO_INSTALL_DISABLED",),
            category="Engineering",
        ),
        BundledPluginPolicy(
            name="plan",
            hidden=False,
            exclude_from_executor=False,
            install_when_missing=True,
            category="Productivity",
        ),
        BundledPluginPolicy(
            name="deep-research",
            hidden=False,
            exclude_from_executor=False,
            install_when_missing=True,
            category="Research",
        ),
        BundledPluginPolicy(
            name="visualize",
            hidden=False,
            exclude_from_executor=False,
            install_when_missing=True,
            category="Productivity",
        ),
        BundledPluginPolicy(
            name="notebook",
            hidden=False,
            exclude_from_executor=False,
            install_when_missing=True,
            category="Productivity",
        ),
        # Opt-in auto-install visible plugin
        BundledPluginPolicy(
            name="computer-use",
            hidden=False,
            exclude_from_executor=False,
            install_when_missing=True,
            install_when_missing_requires_opt_in=True,
            mcp_server_name="cua_repl",
            auto_install_disable_keys=("COMPUTER_USE_BUNDLED_PLUGIN_AUTO_INSTALL_DISABLED",),
            category="Developer Tools",
        ),
        # On-demand bundled plugins
        BundledPluginPolicy(name="chrome", category="Productivity"),
        BundledPluginPolicy(
            name="chrome-dev",
            hidden=True,
            exclude_from_executor=True,
            category="Productivity",
        ),
        BundledPluginPolicy(
            name="chrome-internal",
            hidden=True,
            exclude_from_executor=True,
            category="Productivity",
        ),
        BundledPluginPolicy(name="messages", category="Productivity"),
        BundledPluginPolicy(name="record-and-replay", category="Productivity"),
        BundledPluginPolicy(name="computer-history", category="Productivity"),
        BundledPluginPolicy(name="latex", category="Education & Research"),
    )
}


def is_bundled_marketplace(marketplace: str | None) -> bool:
    return str(marketplace or "").strip().casefold() in BUNDLED_MARKETPLACE_NAMES


def get_bundled_plugin_policy(
    plugin_name: str,
    marketplace: str | None = "minicode-bundled",
) -> BundledPluginPolicy | None:
    """Resolve the bundled governance policy for `(plugin_name, marketplace)`."""
    raw = str(plugin_name or "").strip()
    if not raw:
        return None
    if "@" in raw:
        parsed = parse_plugin_id(raw)
        name = parsed.name.strip().casefold()
        market = parsed.marketplace.strip().casefold()
    else:
        name = raw.casefold()
        market = str(marketplace or "").strip().casefold()
    if market and not is_bundled_marketplace(market):
        return None
    return BUNDLED_PLUGIN_POLICIES.get(name)


def is_plugin_excluded_for_surface(
    plugin_name: str,
    marketplace: str | None = "minicode-bundled",
    *,
    surface: Surface = "ui",
) -> bool:
    """Dual-surface visibility filter (`kC(name, marketplace, surface)` parity).

    - `surface == "executor"`: excludes only plugins with `exclude_from_executor=True`.
      System hidden plugins (`hidden=True, exclude_from_executor=False`) stay visible
      and runnable to the executor, MCP runtime, and hooks engine.
    - `surface == "ui"`: excludes plugins with `hidden=True`.
    """
    entry = get_bundled_plugin_policy(plugin_name, marketplace)
    if entry is None:
        return False
    if surface == "executor":
        return entry.exclude_from_executor
    return entry.hidden


def filter_plugins_for_surface(
    plugins: Iterable[Mapping[str, Any]],
    *,
    surface: Surface = "ui",
    default_marketplace: str = "",
) -> list[dict[str, Any]]:
    """Filter and annotate a plugin list for the requested surface (`ui` or `executor`)."""
    result: list[dict[str, Any]] = []
    for item in plugins:
        if not isinstance(item, Mapping):
            continue
        name = str(item.get("name") or item.get("id") or "").strip()
        marketplace = str(item.get("marketplace") or default_marketplace or "").strip()
        if not marketplace and "@" in name:
            marketplace = parse_plugin_id(name).marketplace
        if is_plugin_excluded_for_surface(name, marketplace, surface=surface):
            continue
        enriched = dict(item)
        policy = get_bundled_plugin_policy(name, marketplace)
        if policy is not None:
            enriched.setdefault("bundled_policy", policy.to_dict())
            enriched.setdefault("hidden", policy.hidden)
            enriched.setdefault("excludeFromExecutor", policy.exclude_from_executor)
            enriched.setdefault("installWhenMissing", policy.install_when_missing)
            enriched.setdefault("installWhenMissingRequiresOptIn", policy.install_when_missing_requires_opt_in)
        result.append(enriched)
    return result


def filter_marketplaces_for_surface(
    marketplaces: Iterable[Mapping[str, Any]],
    *,
    surface: Surface = "ui",
) -> list[dict[str, Any]]:
    """Filter each marketplace's plugin list according to `surface`."""
    filtered: list[dict[str, Any]] = []
    for market in marketplaces:
        if not isinstance(market, Mapping):
            continue
        market_copy = dict(market)
        market_name = str(market_copy.get("name") or "").strip()
        raw_plugins = market_copy.get("plugins")
        if isinstance(raw_plugins, list):
            market_copy["plugins"] = filter_plugins_for_surface(
                raw_plugins,
                surface=surface,
                default_marketplace=market_name,
            )
        filtered.append(market_copy)
    return filtered


def _truthy(value: Any) -> bool:
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return bool(value)
    if isinstance(value, str):
        return value.strip().lower() in {"1", "true", "yes", "on"}
    return False


def is_auto_install_disabled(
    entry: BundledPluginPolicy,
    *,
    config_stack: Any | None = None,
    env: Mapping[str, str] | None = None,
) -> bool:
    """Check global & per-plugin managed/environment auto-install disable switches."""
    active_env = env if env is not None else os.environ
    if _truthy(active_env.get("MINICODE_DISABLE_BUNDLED_AUTO_INSTALL")):
        return True
    for key in entry.auto_install_disable_keys:
        if _truthy(active_env.get(key)):
            return True

    if config_stack is not None:
        effective = {}
        try:
            effective = config_stack.effective_config() or {}
        except Exception:
            effective = {}
        if _truthy(effective.get("bundled_plugin_auto_install_disabled")):
            return True
        disabled_map = effective.get("bundled_plugin_auto_install")
        if isinstance(disabled_map, Mapping):
            if disabled_map.get("disabled") is True:
                return True
            if disabled_map.get(entry.name) is False:
                return True
        for key in entry.auto_install_disable_keys:
            if _truthy(effective.get(key)) or _truthy(effective.get(key.lower())):
                return True
        requirements = getattr(config_stack, "requirements", None)
        if requirements is not None:
            raw_req = getattr(requirements, "raw", None)
            if isinstance(raw_req, Mapping):
                if _truthy(raw_req.get("bundled_plugin_auto_install_disabled")):
                    return True
                for key in entry.auto_install_disable_keys:
                    if _truthy(raw_req.get(key)) or _truthy(raw_req.get(key.lower())):
                        return True
    return False


def _dismissed_registry_path() -> Path:
    from backend.config import STATE_ROOT
    return Path(STATE_ROOT).expanduser() / "extensions" / "plugins" / ".bundled-auto-install-dismissed.json"


def load_dismissed_bundled_plugins(path: Path | None = None) -> set[str]:
    target = path or _dismissed_registry_path()
    try:
        payload = json.loads(target.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError):
        return set()
    if isinstance(payload, list):
        return {normalize_plugin_id(str(item)) for item in payload if isinstance(item, str) and item.strip()}
    if isinstance(payload, Mapping) and isinstance(payload.get("dismissed"), list):
        return {normalize_plugin_id(str(item)) for item in payload["dismissed"] if isinstance(item, str) and item.strip()}
    return set()


def record_dismissed_bundled_plugin(identity: str, *, path: Path | None = None) -> None:
    """Remember an explicit user uninstall so startup auto-install won't reinstall it."""
    parsed = parse_plugin_id(identity)
    if not is_bundled_marketplace(parsed.marketplace):
        return
    target = path or _dismissed_registry_path()
    dismissed = load_dismissed_bundled_plugins(target)
    dismissed.add(normalize_plugin_id(identity))
    from backend.atomic_io import atomic_write_text
    target.parent.mkdir(parents=True, exist_ok=True)
    atomic_write_text(
        target,
        json.dumps({"dismissed": sorted(dismissed)}, ensure_ascii=False, indent=2) + "\n",
    )


def clear_dismissed_bundled_plugin(identity: str, *, path: Path | None = None) -> None:
    target = path or _dismissed_registry_path()
    if not target.is_file():
        return
    dismissed = load_dismissed_bundled_plugins(target)
    key = normalize_plugin_id(identity)
    if key not in dismissed:
        return
    dismissed.discard(key)
    from backend.atomic_io import atomic_write_text
    atomic_write_text(
        target,
        json.dumps({"dismissed": sorted(dismissed)}, ensure_ascii=False, indent=2) + "\n",
    )


def should_auto_install_bundled_plugin(
    entry: BundledPluginPolicy,
    *,
    marketplace: str = "minicode-bundled",
    installed_ids: Iterable[str] = (),
    explicitly_disabled_ids: Iterable[str] = (),
    dismissed_ids: Iterable[str] = (),
    opt_in_names: Iterable[str] = (),
    config_stack: Any | None = None,
    env: Mapping[str, str] | None = None,
) -> bool:
    if not entry.install_when_missing:
        return False
    if entry.exclude_from_executor:
        return False
    if is_auto_install_disabled(entry, config_stack=config_stack, env=env):
        return False
    canonical = normalize_plugin_id(plugin_id(entry.name, marketplace))
    installed_norm = {normalize_plugin_id(item) for item in installed_ids}
    if canonical in installed_norm:
        return False
    # Also respect an already-installed counterpart from openai-bundled/minicode-bundled
    installed_names = {
        parse_plugin_id(item).name.casefold()
        for item in installed_ids
        if is_bundled_marketplace(parse_plugin_id(item).marketplace)
    }
    if entry.name.casefold() in installed_names:
        return False
    disabled_norm = {normalize_plugin_id(item) for item in explicitly_disabled_ids}
    if canonical in disabled_norm:
        return False
    dismissed_norm = {normalize_plugin_id(item) for item in dismissed_ids}
    if canonical in dismissed_norm:
        return False
    if entry.install_when_missing_requires_opt_in:
        opt_ins = {str(item).strip().casefold() for item in opt_in_names if str(item).strip()}
        if entry.name.casefold() not in opt_ins and canonical not in opt_ins:
            return False
    return True


async def sync_bundled_plugins_when_missing(
    *,
    config_stack: Any | None = None,
    workspace_root: Path | None = None,
    settings_file: Path | None = None,
    opt_in_names: Iterable[str] = (),
    include_hidden: bool = True,
    env: Mapping[str, str] | None = None,
) -> dict[str, Any]:
    """Install any missing bundled plugins eligible under `BUNDLED_PLUGIN_POLICIES`.

    Idempotent: skips plugins that are already installed, explicitly disabled,
    user-dismissed (uninstalled), blocked by managed policy, or lacking opt-in.
    """
    from backend.config import SETTINGS_FILE, load_config_layer_stack
    from backend.feature_flags import load_feature_flags
    from backend.plugins.manager import BUNDLED_MARKETPLACE_ROOT, MarketplaceRegistry, PluginManager
    from backend.plugins.policy import _plugin_policy_from_stack

    stack = config_stack if config_stack is not None else load_config_layer_stack(cwd=workspace_root)
    flags = load_feature_flags(
        stack.effective_config(),
        managed_requirements=stack.requirements.feature_requirements,
    )
    if not flags.enabled("plugins"):
        return {"installed": [], "skipped": [], "errors": [], "plugins_enabled": False}

    policy = _plugin_policy_from_stack(stack)
    if policy.policy_errors:
        return {"installed": [], "skipped": [], "errors": list(policy.policy_errors), "plugins_enabled": True}

    manager = PluginManager(config_stack=stack, workspace_root=workspace_root)
    snapshot = manager.snapshot(force_refresh=True)
    installed_ids = [str(item.get("id") or "") for item in snapshot.plugins if item.get("id")]
    explicitly_disabled_ids = [
        str(item.get("id") or "")
        for item in snapshot.plugins
        if item.get("id") and item.get("enabled") is False
    ]
    effective_plugins = stack.effective_config().get("plugins")
    if isinstance(effective_plugins, Mapping):
        for raw_pid, raw_cfg in effective_plugins.items():
            if isinstance(raw_cfg, Mapping) and raw_cfg.get("enabled") is False:
                explicitly_disabled_ids.append(str(raw_pid))
            elif raw_cfg is False:
                explicitly_disabled_ids.append(str(raw_pid))

    dismissed_ids = load_dismissed_bundled_plugins()
    registry = MarketplaceRegistry(config_stack=stack, workspace_root=workspace_root, include_bundled=True)
    bundled_market = registry.get("minicode-bundled", policy=policy)
    if bundled_market is None or bundled_market.get("status") != "ready":
        return {"installed": [], "skipped": [], "errors": [], "plugins_enabled": True}

    available_names = {
        str(item.get("name") or "").strip().casefold(): item
        for item in (bundled_market.get("plugins") or [])
        if isinstance(item, Mapping) and str(item.get("name") or "").strip() and not item.get("load_error")
    }

    installed_now: list[str] = []
    skipped: list[str] = []
    errors: list[dict[str, str]] = []

    async def _noop_config_hook(**_kwargs):
        return None

    for name, entry in BUNDLED_PLUGIN_POLICIES.items():
        if not include_hidden and entry.hidden:
            skipped.append(name)
            continue
        if name.casefold() not in available_names:
            continue
        if not should_auto_install_bundled_plugin(
            entry,
            marketplace="minicode-bundled",
            installed_ids=[*installed_ids, *installed_now],
            explicitly_disabled_ids=explicitly_disabled_ids,
            dismissed_ids=dismissed_ids,
            opt_in_names=opt_in_names,
            config_stack=stack,
            env=env,
        ):
            skipped.append(name)
            continue
        canonical_id = plugin_id(entry.name, "minicode-bundled")
        if policy.managed_state(canonical_id) is False:
            skipped.append(name)
            continue
        try:
            await manager.install_marketplace_plugin(
                "minicode-bundled",
                entry.name,
                overwrite=False,
                settings_file=settings_file or SETTINGS_FILE,
                config_change_hook=_noop_config_hook,
                refresh=False,
            )
            installed_now.append(canonical_id)
        except Exception as exc:
            logger.warning("Bundled plugin auto-install skipped for %s: %s", canonical_id, exc)
            errors.append({"plugin": canonical_id, "error": str(exc)})

    return {
        "installed": installed_now,
        "skipped": skipped,
        "errors": errors,
        "plugins_enabled": True,
        "bundled_root": str(BUNDLED_MARKETPLACE_ROOT),
    }
