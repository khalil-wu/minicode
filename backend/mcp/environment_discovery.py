"""MCP registrations discovered in an executor's captured URI domain."""
from __future__ import annotations

import asyncio
import json
import tomllib
from copy import deepcopy
from pathlib import Path

from backend.config_requirements import RequirementsLayerEntry, RequirementSource, compose_requirements
from backend.environments import ExecutorError
from backend.mcp.policy import mcp_policy_from_requirements
from backend.workspace.executor_paths import ExecutorPath


def _merge(target: dict, incoming: dict) -> None:
    for name, value in incoming.items():
        if isinstance(value, dict) and isinstance(target.get(name), dict):
            _merge(target[name], value)
        else:
            target[name] = deepcopy(value)


async def discover_environment_http(manager, environment, warnings) -> list:
    if not environment.is_remote:
        return []
    try:
        async with asyncio.timeout(10):
            info = await environment.environment.info()
            capabilities = (info.get("capabilities") or {}) if isinstance(info, dict) else {}
            if not capabilities.get("environmentConfigRead", False):
                return []
            client = await environment.environment.get_client()
            response = await client.request("environmentConfig/read", {"cwd": environment.selection.cwd,
                "configPaths": [["mcp_servers"]], "requirementsPaths": [["mcp_servers"]]})
        requirements = compose_requirements(RequirementsLayerEntry(RequirementSource("unknown", layer["source"]),
            tomllib.loads(layer["toml"])) for layer in response["requirements"]["layers"])
        policy = mcp_policy_from_requirements(requirements.raw, source=f"executor {environment.selection.environment_id}")
        merged = {}
        for layer in response["config"]["layers"]:
            _merge(merged, tomllib.loads(layer["toml"]))
        configs = []
        for name, raw in merged.get("mcp_servers", {}).items():
            if "url" not in raw or not capabilities.get("httpHeaderEnvVars", False) and "bearer_token_env_var" in raw:
                continue
            if raw.get("environment_id", "local") != "local" or name == "codex_apps":
                continue
            if raw.get("http_headers_helper") or raw.get("env_http_headers"):
                warnings.append(f"executor-local HTTP header helpers are not supported for {name}")
                continue
            raw = {**raw, "environment_id": environment.selection.environment_id, "transport": "http"}
            config = manager._config_from_mapping(name, raw, source="executor", priority=0, base_dir=Path.cwd(),
                credential_policy="ExecutorOnly", executor_source=True)
            if policy.requirements is not None:
                requirement = policy.requirements.get(name)
                if requirement is None or not requirement.matches(config):
                    config.enabled, config.disabled_reason = False, "Disabled by executor-local MCP requirements"
            configs.append(config)
        return configs
    except (ExecutorError, OSError, TimeoutError, ValueError) as error:
        warnings.append(f"failed to discover executor-local MCP servers in {environment.selection.environment_id}: {error}")
        return []


def parse_plugin_app_config(raw: str | dict) -> list[dict[str, str | None]]:
    """Parse Codex plugin app connector declarations (`codex-rs/connectors/src/plugin_config.rs`)."""
    parsed = json.loads(raw) if isinstance(raw, str) else raw
    if not isinstance(parsed, dict):
        raise ValueError("plugin app config must be a JSON object")
    raw_apps = parsed.get("apps", {})
    if raw_apps is None:
        return []
    if not isinstance(raw_apps, dict):
        raise ValueError("plugin app config 'apps' must be an object")
    declarations: list[dict[str, str | None]] = []
    for name, app in raw_apps.items():
        if not isinstance(app, dict):
            raise ValueError(f"plugin app '{name}' declaration must be an object")
        connector_id = app.get("id")
        if not isinstance(connector_id, str) or not connector_id.strip():
            raise ValueError(f"plugin app '{name}' requires a non-empty string 'id'")
        raw_category = app.get("category")
        if raw_category is not None and not isinstance(raw_category, str):
            raise ValueError(f"plugin app '{name}' category must be a string")
        cleaned_category = raw_category.strip() if isinstance(raw_category, str) else None
        declarations.append({
            "name": str(name),
            "connector_id": connector_id.strip(),
            "category": cleaned_category or None,
        })
    return declarations


def _extract_plugin_apps(root, manifest: dict, plugin: dict, warnings: list[str]) -> list[dict[str, str | None]]:
    """Extract connector/app declarations from manifest.apps or plugin.appsConfig."""
    declaration = manifest.get("apps")
    apps_file = plugin.get("appsConfig") or plugin.get("apps_config")
    raw_source: str | dict | None = None
    if isinstance(declaration, dict):
        raw_source = declaration if "apps" in declaration else {"apps": declaration}
    elif declaration is not None:
        if not isinstance(declaration, str) or not declaration.startswith("./"):
            warnings.append(f"ignoring invalid plugin apps path for {root.id}: must use ./ syntax")
            return []
        expected = root.uri(root.path).joinpath(declaration).uri
        if not isinstance(apps_file, dict) or apps_file.get("path") != expected:
            warnings.append(f"exec-server capability bundle omitted declared connector config for {root.id}")
            return []
        raw_source = apps_file.get("contents")
    elif isinstance(apps_file, dict) and apps_file.get("contents") is not None:
        raw_source = apps_file.get("contents")
    if raw_source is None:
        return []
    try:
        return parse_plugin_app_config(raw_source)
    except ValueError as error:
        warnings.append(f"failed to parse exec-server-discovered connector config for {root.id}: {error}")
        return []


def selected_plugin_configs(
    manager,
    discoveries,
    *,
    enabled,
    disabled_plugin_ids,
    warnings,
    discovered_apps: dict[str, list[dict[str, str | None]]] | None = None,
):
    configs, disabled_roots = [], set()
    for discovery in discoveries:
        root, bundle = discovery.root, discovery.bundle
        plugin = bundle.get("plugin")
        if bundle.get("error") is not None or plugin is None:
            continue
        # Ownership survives capability parse failures; an unresolved/malformed
        # plugin root cannot bypass a denying policy (codex-rs/ext/mcp/src/plugin.rs:344-364).
        if not enabled or root.id in disabled_plugin_ids:
            disabled_roots.add(root.id)
            continue
        try:
            manifest = json.loads(plugin["manifest"]["contents"])
            if not isinstance(manifest, dict) or not isinstance(manifest.get("name", ""), str):
                raise ValueError("plugin manifest must be an object with a string name")
            if discovered_apps is not None:
                app_decls = _extract_plugin_apps(root, manifest, plugin, warnings)
                if app_decls:
                    discovered_apps[root.id] = app_decls
            else:
                # Still validate/warn on declared connector configs when caller doesn't capture apps.
                _extract_plugin_apps(root, manifest, plugin, warnings)
            declaration = (
                manifest["mcpServers"]
                if "mcpServers" in manifest
                else manifest.get("mcp_servers")
            )
            file = plugin.get("mcpConfig") or plugin.get("mcp_config")
            if isinstance(declaration, dict):
                servers = declaration
            elif declaration is not None:
                if not isinstance(declaration, str) or not declaration.startswith("./"):
                    raise ValueError("plugin MCP path must use ./ syntax")
                expected = root.uri(root.path).joinpath(declaration).uri
                if file is None or file["path"] != expected:
                    warnings.append(f"exec-server capability bundle omitted declared MCP config for {root.id}")
                    continue
                servers = json.loads(file["contents"])
            elif file is not None:
                servers = json.loads(file["contents"])
            else:
                continue
            if not isinstance(servers, dict):
                raise ValueError("plugin MCP config must be an object")
            if isinstance(servers.get("mcpServers"), dict):
                servers = servers["mcpServers"]
            elif isinstance(servers.get("mcp_servers"), dict):
                servers = servers["mcp_servers"]
            for name, raw in servers.items():
                try:
                    if not isinstance(raw, dict):
                        raise ValueError("plugin MCP server must be an object")
                    raw = deepcopy(raw)
                    raw.pop("type", None)
                    raw["environment_id"] = root.environment_id
                    if "command" in raw:
                        raw["transport"] = "stdio"
                        cwd = ExecutorPath.resolve(raw.get("cwd") or root.path, cwd_uri=root.path, platform_os=root.platform_os)
                        if not cwd.is_relative_to(root.uri(root.path)):
                            raise ValueError("executor plugin MCP cwd must remain within plugin root")
                        raw["cwd"] = cwd.uri
                    if "url" in raw:
                        raw["transport"] = "http"
                    config = manager._config_from_mapping(name, raw, source=f"plugin:{root.id}", priority=0,
                        base_dir=Path.cwd(), executor_source=True, selected_root_id=root.id,
                        plugin_id=root.id, plugin_server_name=name,
                        credential_policy="ExecutorOnly" if root.environment_id != "local" and "url" in raw else "HostFallbackAllowed")
                    configs.append(config)
                except ValueError as error:
                    warnings.append(f"ignoring invalid exec-server-discovered MCP server {root.id}/{name}: {error}")
        except ValueError as error:
            warnings.append(f"failed to parse exec-server-discovered plugin manifest {root.id}: {error}")
    return configs, disabled_roots
