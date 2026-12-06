from __future__ import annotations

import asyncio
import json
import math
import os
from collections.abc import Mapping
from pathlib import Path
from typing import Any, Awaitable, Callable

from mcp.shared.exceptions import McpError

from backend.async_cleanup import cancel_and_retire
from backend.hooks.runtime import (
    ConfigChangeHookBlocked,
    raise_if_config_change_blocked,
    run_config_change_hook,
)
from backend.mcp import config_file as config_file_mod
from backend.mcp.client import MCPAuthenticationError
from backend.mcp.manager import (
    MCP_CONFIG_FILE,
    MCP_REQUEST_TIMEOUT_SECONDS,
    MCPServerConfig,
    validate_mcp_server_config,
)
from backend.mcp.oauth import MCPAuthenticationRequired
from backend.mcp.manager import MCPOAuthLoginHandle
from backend.mcp.project_settings import (
    PROJECT_MCP_APPROVED,
    approve_project_mcp_server,
    project_local_settings_path,
    reject_project_mcp_server,
)
from backend.mcp.transport import normalize_mcp_transport

ConfigChangeHook = Callable[..., Awaitable[Any]]
_MCP_CONFIG_MUTATION_LOCK = asyncio.Lock()


class MCPServiceError(ValueError):
    """User-recoverable MCP operation failure."""


class MCPConfigApplyError(MCPServiceError):
    """The requested config is saved, but its runtime publication failed."""

    def __init__(self, phase: str, error: Exception) -> None:
        super().__init__(str(error) or type(error).__name__)
        self.phase = phase


class MCPInventoryServiceError(MCPServiceError):
    """Typed failure for the user-initiated MCP inventory browser."""

    def __init__(
        self,
        message: str,
        *,
        code: str,
        recoverable: bool,
        details: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.recoverable = recoverable
        self.details = dict(details or {})


def _assert_config_change_allowed(
    result: Any | None,
    *,
    source: str,
    file_path: str,
) -> None:
    try:
        raise_if_config_change_blocked(result, source=source, file_path=file_path)
    except ConfigChangeHookBlocked as exc:
        raise MCPServiceError(str(exc)) from exc


def require_mcp_manager(manager: Any | None) -> Any:
    if manager is None:
        raise MCPServiceError("MCP manager not available")
    return manager


def _iter_inventory_exceptions(exc: BaseException):
    yield exc
    if isinstance(exc, BaseExceptionGroup):
        for nested in exc.exceptions:
            yield from _iter_inventory_exceptions(nested)
    cause = exc.__cause__ or exc.__context__
    if cause is not None and cause is not exc:
        yield from _iter_inventory_exceptions(cause)


def _inventory_failure(exc: BaseException) -> MCPInventoryServiceError:
    for item in _iter_inventory_exceptions(exc):
        if isinstance(item, (MCPAuthenticationRequired, MCPAuthenticationError)):
            expired = bool(getattr(item, "mcp_auth_expired", False))
            return MCPInventoryServiceError(
                "MCP authentication has expired" if expired else "MCP authentication is required",
                code="authentication_expired" if expired else "authentication_required",
                recoverable=False,
            )
        if isinstance(item, (TimeoutError, asyncio.TimeoutError)):
            return MCPInventoryServiceError(
                "MCP inventory request timed out",
                code="timeout",
                recoverable=True,
            )
        if isinstance(item, McpError):
            code = int(item.error.code)
            if code in {401, 403, -32001}:
                return MCPInventoryServiceError(
                    "MCP authentication is required",
                    code="authentication_required",
                    recoverable=False,
                    details={"mcp_code": code},
                )
            if code == 408:
                return MCPInventoryServiceError(
                    "MCP inventory request timed out",
                    code="timeout",
                    recoverable=True,
                    details={"mcp_code": code},
                )
            return MCPInventoryServiceError(
                f"MCP protocol error: {item.error.message}",
                code="protocol_error",
                recoverable=True,
                details={"mcp_code": code},
            )
        if isinstance(item, ConnectionError):
            return MCPInventoryServiceError(
                str(item) or "MCP connection failed",
                code="transport_error",
                recoverable=True,
            )
    return MCPInventoryServiceError(
        str(exc) or "MCP inventory request failed",
        code="protocol_error",
        recoverable=True,
    )


async def list_mcp_inventory(
    manager: Any | None, name: str, *, cleanup_tasks: set[asyncio.Task[Any]],
) -> dict[str, Any]:
    """List standard MCP resources, templates and prompts on explicit demand.

    This deliberately does no work during startup, ordinary status refreshes,
    or Agent turns. The independent MCP list methods run concurrently
    only after the user expands one connected server in the connector UI.
    """

    manager = require_mcp_manager(manager)
    server_name = _required_name(name, "Server name is required")
    client = manager.get_client(server_name)
    if client is None:
        lifecycle = manager.get_server_lifecycle(server_name)
        if lifecycle is None:
            raise MCPInventoryServiceError(
                f"MCP server '{server_name}' is not configured",
                code="server_not_found",
                recoverable=False,
            )
        phase = str(lifecycle.get("phase") or "")
        if phase in {"auth_required", "expired"}:
            raise MCPInventoryServiceError(
                "MCP authentication has expired" if phase == "expired" else "MCP authentication is required",
                code="authentication_expired" if phase == "expired" else "authentication_required",
                recoverable=False,
                details={"phase": phase},
            )
        raise MCPInventoryServiceError(
            f"MCP server '{server_name}' is not connected",
            code="not_connected",
            recoverable=True,
            details={"phase": phase or "stopped"},
        )

    capabilities = getattr(client, "server_capabilities", None)
    if capabilities is None:
        raise MCPInventoryServiceError(
            f"MCP server '{server_name}' has not completed capability negotiation",
            code="capabilities_unavailable",
            recoverable=True,
        )

    async def _empty() -> list[Any]:
        return []

    requests = [asyncio.create_task(operation) for operation in (
        client.list_resources() if bool(getattr(capabilities, "resources", False)) else _empty(),
        client.list_resource_templates() if bool(getattr(capabilities, "resources", False)) else _empty(),
        client.list_prompts() if bool(getattr(capabilities, "prompts", False)) else _empty(),
        client.list_tools() if bool(getattr(capabilities, "tools", False)) else _empty(),
    )]
    try:
        done, pending = await asyncio.wait(requests, timeout=MCP_REQUEST_TIMEOUT_SECONDS,
                                           return_when=asyncio.FIRST_EXCEPTION)
        for completed in done:
            completed.result()
        if pending:
            raise TimeoutError("MCP inventory request timed out")
        resources, templates, prompts, tools = [request.result() for request in requests]
    except asyncio.CancelledError:
        raise
    except BaseException as exc:
        raise _inventory_failure(exc) from exc
    finally:
        for request in requests:
            cancel_and_retire(request, owner=cleanup_tasks)

    resource_payload = [
        {
            "uri": item.uri,
            "name": item.name,
            "description": item.description,
            "mime_type": item.mime_type,
        }
        for item in resources
    ]
    template_payload = [
        {
            "uri_template": item.uri_template,
            "name": item.name,
            "description": item.description,
            "mime_type": item.mime_type,
        }
        for item in templates
    ]
    prompt_payload = [
        {
            "name": item.name,
            "description": item.description,
            "arguments": [
                {
                    "name": argument.name,
                    "description": argument.description,
                    "required": argument.required,
                }
                for argument in item.arguments
            ],
        }
        for item in prompts
    ]
    return {
        "server_name": server_name,
        "capabilities": {
            "resources": bool(getattr(capabilities, "resources", False)),
            "resources_subscribe": bool(getattr(capabilities, "resources_subscribe", False)),
            "resources_list_changed": bool(getattr(capabilities, "resources_list_changed", False)),
            "prompts": bool(getattr(capabilities, "prompts", False)),
        },
        "resources": resource_payload,
        "resource_templates": template_payload,
        "prompts": prompt_payload,
        "tools": [{"name": item.name, "description": item.description} for item in tools],
        "empty": not (resource_payload or template_payload or prompt_payload or tools),
    }


def get_mcp_status(manager: Any | None) -> list[dict[str, Any]]:
    manager = require_mcp_manager(manager)
    statuses = list(manager.get_all_status())
    servers = _read_current_config_data().get("servers", {})
    if not isinstance(servers, dict):
        raise MCPServiceError("MCP config must contain an object field named 'servers'.")
    for status in statuses:
        if status.get("source") != "user":
            continue
        entry = servers.get(str(status.get("name") or ""))
        if not isinstance(entry, dict):
            continue
        status.update({
            "command": str(entry.get("command") or ""),
            "args": [str(item) for item in (entry.get("args") or [])],
            "env": {str(key): str(value) for key, value in dict(entry.get("env") or {}).items()},
            "env_vars": list(entry.get("env_vars") or []),
            "environment_id": entry.get("environment_id", "local"),
            "bearer_token_env_var": entry.get("bearer_token_env_var"),
            "env_http_headers": dict(entry.get("env_http_headers") or {}),
            "headers": {str(key): str(value) for key, value in dict(entry.get("headers") or {}).items()},
            "headers_helper": str(entry.get("headers_helper") or ""),
            "oauth": dict(entry.get("oauth") or {}),
            "cwd": str(entry.get("cwd") or ""),
            "url": str(entry.get("url") or ""),
            "auto_start": bool(entry.get("auto_start", True)),
            "startup_timeout_sec": entry.get("startup_timeout_sec"),
            "tool_timeout_sec": entry.get("tool_timeout_sec"),
            "editable": True,
        })
    return statuses


async def _reload_saved_mcp_configuration(manager: Any, *, previous_name: str = "") -> None:
    if previous_name:
        try:
            await manager.remove_server(previous_name)
        except asyncio.CancelledError as exc:
            raise MCPConfigApplyError("retire_previous_server",
                RuntimeError("MCP configuration was saved; previous connection retirement was cancelled")) from exc
        except Exception as exc:
            raise MCPConfigApplyError("retire_previous_server", exc) from exc
    try:
        await manager.reload_config()
    except asyncio.CancelledError as exc:
        raise MCPConfigApplyError("reload", RuntimeError("MCP configuration was saved; runtime reload was cancelled")) from exc
    except Exception as exc:
        raise MCPConfigApplyError("reload", exc) from exc


async def _apply_saved_mcp_configuration(manager: Any, *, previous_name: str = "") -> list[dict[str, Any]]:
    await _reload_saved_mcp_configuration(manager, previous_name=previous_name)
    try:
        return get_mcp_status(manager)
    except Exception as exc:
        raise MCPConfigApplyError("status_projection", exc) from exc


async def add_mcp_server(
    manager: Any | None,
    data: dict[str, Any],
    *,
    config_change_hook: ConfigChangeHook = run_config_change_hook,
) -> list[dict[str, Any]]:
    manager = require_mcp_manager(manager)
    config = _manual_config_from_payload(data)
    _validate_config_for_service(config)
    async with _MCP_CONFIG_MUTATION_LOCK:
        await _upsert_mcp_config(
            config.name,
            _server_entry_from_payload(config, data),
            config_change_hook=config_change_hook,
        )
    # Reconcile the complete scope stack so a user edit cannot bypass a
    # higher-precedence project/dynamic declaration with the same name.
    return await _apply_saved_mcp_configuration(manager)


async def install_skill_mcp_servers(
    manager: Any | None,
    candidates: list[dict[str, Any]],
    *,
    config_change_hook: ConfigChangeHook = run_config_change_hook,
) -> list[str]:
    """Install approved skill dependencies through the normal global MCP config path."""
    manager = require_mcp_manager(manager)
    configs = [_manual_config_from_payload(candidate) for candidate in candidates]
    for config in configs:
        _validate_config_for_service(config)
        try:
            allowed = manager.allows_user_server_install(config)
        except (ValueError, RuntimeError) as exc:
            raise MCPServiceError(f"Could not check MCP policy for '{config.name}': {exc}") from exc
        if not allowed:
            raise MCPServiceError(f"MCP server '{config.name}' is blocked by managed policy")
    async with _MCP_CONFIG_MUTATION_LOCK:
        current_data = _read_current_config_data()
        servers = current_data.setdefault("servers", {})
        for config in configs:
            if config.name in servers:
                raise MCPServiceError(f"MCP server '{config.name}' is already configured")
            servers[config.name] = _server_entry_from_config(config)
        await _write_config_data(current_data, config_change_hook=config_change_hook)
    await _reload_saved_mcp_configuration(manager)
    return [config.name for config in configs]


async def update_mcp_server(
    manager: Any | None,
    data: dict[str, Any],
    *,
    config_change_hook: ConfigChangeHook = run_config_change_hook,
) -> list[dict[str, Any]] | None:
    manager = require_mcp_manager(manager)
    original_name = _required_name(data.get("original_name") or data.get("name"), "Server name is required")
    if data.get("tools_only") is True:
        enabled = _optional_tool_names(data.get("enabled_tools"), preserve_none=True)
        async with _MCP_CONFIG_MUTATION_LOCK:
            current_data = _read_current_config_data()
            entry = current_data.get("servers", {}).get(original_name)
            config = manager.get_server_config(original_name)
            if not isinstance(entry, dict) or config is None or config.source != "user":
                raise MCPServiceError("此工具策略由项目或管理员提供，请编辑对应来源配置。")
            if enabled is None:
                entry.pop("enabled_tools", None)
            else:
                entry["enabled_tools"] = enabled
            entry["disabled_tools"] = []
            await _write_config_data(current_data, config_change_hook=config_change_hook)
        return await _apply_saved_mcp_configuration(manager)
    async with _MCP_CONFIG_MUTATION_LOCK:
        current_data = _read_current_config_data()
        servers_data = current_data.setdefault("servers", {})
        if not isinstance(servers_data, dict):
            raise MCPServiceError("MCP config must contain an object field named 'servers'.")
        current_entry = servers_data.get(original_name)
        if not isinstance(current_entry, dict):
            raise MCPServiceError(f"MCP server '{original_name}' is not editable")
        next_entry = _updated_server_entry(current_entry, data)
        config = _manual_config_from_payload({**next_entry, "name": data.get("name") or original_name})
        _validate_config_for_service(config)
        if original_name != config.name and config.name in servers_data:
            raise MCPServiceError(f"MCP server '{config.name}' already exists. Choose a different name.")
        if original_name == config.name and next_entry == current_entry:
            return None
        if original_name != config.name:
            servers_data.pop(original_name, None)
        servers_data[config.name] = next_entry
        await _write_config_data(current_data, config_change_hook=config_change_hook)
    return await _apply_saved_mcp_configuration(manager,
        previous_name=original_name if original_name != config.name else "")


async def toggle_mcp_server(
    manager: Any | None,
    name: str,
    enabled: bool,
    *,
    config_change_hook: ConfigChangeHook = run_config_change_hook,
) -> list[dict[str, Any]]:
    manager = require_mcp_manager(manager)
    server_name = _required_name(name, "Server name is required")
    if not isinstance(enabled, bool):
        raise MCPServiceError("MCP enabled must be a boolean")
    async with _MCP_CONFIG_MUTATION_LOCK:
        current_data = _read_current_config_data()
        servers_data = current_data.setdefault("servers", {})
        entry = servers_data.get(server_name) if isinstance(servers_data, dict) else None
        if not isinstance(entry, dict):
            raise MCPServiceError(f"MCP server '{server_name}' is not editable")
        entry["enabled"] = enabled
        await _write_config_data(current_data, config_change_hook=config_change_hook)
    return await _apply_saved_mcp_configuration(manager)


async def remove_mcp_server(
    manager: Any | None,
    name: str,
    *,
    config_change_hook: ConfigChangeHook = run_config_change_hook,
) -> list[dict[str, Any]]:
    manager = require_mcp_manager(manager)
    server_name = _required_name(name, "Server name is required")
    async with _MCP_CONFIG_MUTATION_LOCK:
        current_data = _read_current_config_data()
        servers_data = current_data.setdefault("servers", {})
        if not isinstance(servers_data, dict) or server_name not in servers_data:
            raise MCPServiceError(f"MCP server '{server_name}' is not editable")
        servers_data.pop(server_name)
        await _write_config_data(current_data, config_change_hook=config_change_hook)
    return await _apply_saved_mcp_configuration(manager)


async def restart_mcp_server(manager: Any | None, name: str) -> list[dict[str, Any]]:
    manager = require_mcp_manager(manager)
    server_name = _required_name(name, "Server name is required")
    _require_connectable_server(manager, server_name)
    await manager.restart_server(server_name)
    return get_mcp_status(manager)


async def login_mcp_server(
    manager: Any | None,
    name: str,
    *,
    scopes: list[str] | tuple[str, ...] | None = None,
    timeout_secs: float | None = None,
    client_registration: Mapping[str, Any] | None = None,
) -> MCPOAuthLoginHandle:
    manager = require_mcp_manager(manager)
    server_name = _required_name(name, "Server name is required")
    _require_connectable_server(manager, server_name)
    kwargs: dict[str, Any] = {}
    if scopes is not None:
        kwargs["scopes"] = scopes
    if timeout_secs is not None:
        kwargs["timeout_secs"] = timeout_secs
    if client_registration is not None:
        kwargs["client_registration"] = client_registration
    return await manager.oauth_login(server_name, **kwargs)


async def logout_mcp_server(manager: Any | None, name: str) -> list[dict[str, Any]]:
    manager = require_mcp_manager(manager)
    server_name = _required_name(name, "Server name is required")
    _require_connectable_server(manager, server_name)
    await manager.oauth_logout(server_name)
    return get_mcp_status(manager)


async def approve_project_mcp(
    manager: Any | None,
    name: str,
    *,
    workspace_root: str | Path,
    approve_all: bool = False,
    config_change_hook: ConfigChangeHook = run_config_change_hook,
) -> list[dict[str, Any]]:
    manager = require_mcp_manager(manager)
    server_name = _required_name(name, "Server name is required")
    async with _MCP_CONFIG_MUTATION_LOCK:
        project_workspace = _active_project_mcp_workspace(manager, server_name, workspace_root)
        settings_path = project_local_settings_path(project_workspace)
        hook_result = await config_change_hook(source="mcp", file_path=str(settings_path))
        _assert_config_change_allowed(
            hook_result,
            source="mcp",
            file_path=str(settings_path),
        )
        settings_path = approve_project_mcp_server(
            server_name,
            project_workspace,
            approve_all=approve_all,
        )
    return await _apply_saved_mcp_configuration(manager)


async def reject_project_mcp(
    manager: Any | None,
    name: str,
    *,
    workspace_root: str | Path,
    config_change_hook: ConfigChangeHook = run_config_change_hook,
) -> list[dict[str, Any]]:
    manager = require_mcp_manager(manager)
    server_name = _required_name(name, "Server name is required")
    async with _MCP_CONFIG_MUTATION_LOCK:
        project_workspace = _active_project_mcp_workspace(manager, server_name, workspace_root)
        settings_path = project_local_settings_path(project_workspace)
        hook_result = await config_change_hook(source="mcp", file_path=str(settings_path))
        _assert_config_change_allowed(
            hook_result,
            source="mcp",
            file_path=str(settings_path),
        )
        settings_path = reject_project_mcp_server(server_name, project_workspace)
    return await _apply_saved_mcp_configuration(manager)


def _manual_config_from_payload(data: dict[str, Any]) -> MCPServerConfig:
    name = _required_name(data.get("name", ""), "Server name is required")
    if "\x00" in name:
        raise MCPServiceError("MCP server names cannot contain NUL")
    if "transport" not in data:
        raise MCPServiceError("MCP transport is required")
    raw_transport = data.get("transport")
    if not isinstance(raw_transport, str):
        raise MCPServiceError("MCP transport must be a string")
    try:
        transport = normalize_mcp_transport(raw_transport)
    except ValueError as exc:
        raise MCPServiceError(str(exc)) from exc
    raw_command = data.get("command")
    if raw_command is not None and not isinstance(raw_command, str):
        raise MCPServiceError("MCP command must be a string")
    raw_args = data.get("args", [])
    if not isinstance(raw_args, list) or any(not isinstance(item, str) for item in raw_args):
        raise MCPServiceError("MCP args must be an array of strings")
    raw_env = data.get("env", {})
    if not isinstance(raw_env, dict) or any(
        not isinstance(key, str) or not isinstance(value, str)
        for key, value in raw_env.items()
    ):
        raise MCPServiceError("MCP env must be an object of string values")
    raw_headers = data.get("headers", {})
    if not isinstance(raw_headers, dict) or any(
        not isinstance(key, str) or not isinstance(value, str)
        for key, value in raw_headers.items()
    ):
        raise MCPServiceError("MCP headers must be an object of string values")
    raw_headers_helper = data.get("headers_helper", "")
    if not isinstance(raw_headers_helper, str):
        raise MCPServiceError("MCP headers_helper must be a string")
    from backend.mcp.oauth import normalize_oauth_scopes, parse_mcp_oauth_mapping, validate_oauth_resource

    try:
        parsed_oauth = parse_mcp_oauth_mapping(data.get("oauth", {}), subject="MCP")
        oauth_resource = validate_oauth_resource(
            data.get("oauth_resource"),
            field_label="MCP oauth_resource",
        )
        oauth_scopes = normalize_oauth_scopes(
            data.get("scopes"),
            field_label="MCP scopes",
        )
    except ValueError as exc:
        raise MCPServiceError(str(exc)) from exc
    oauth_client_id = parsed_oauth.get("client_id", "")
    oauth_client_secret = parsed_oauth.get("client_secret", "")
    oauth_callback_port = parsed_oauth.get("callback_port")
    oauth_callback_url = parsed_oauth.get("callback_url", "")
    raw_cwd = data.get("cwd")
    if raw_cwd is not None and not isinstance(raw_cwd, str):
        raise MCPServiceError("MCP cwd must be a string")
    raw_url = data.get("url")
    if raw_url is not None and not isinstance(raw_url, str):
        raise MCPServiceError("MCP url must be a string")
    raw_auto_start = data.get("auto_start", True)
    if not isinstance(raw_auto_start, bool):
        raise MCPServiceError("MCP auto_start must be a boolean")
    startup_timeout_sec = _optional_positive_timeout(
        data.get("startup_timeout_sec"),
        "startup_timeout_sec",
    )
    tool_timeout_sec = _optional_positive_timeout(
        data.get("tool_timeout_sec"),
        "tool_timeout_sec",
    )
    required = data.get("required", False)
    supports_parallel_tool_calls = data.get("supports_parallel_tool_calls", False)
    if not isinstance(required, bool) or not isinstance(supports_parallel_tool_calls, bool):
        raise MCPServiceError("MCP lifecycle policy fields must be booleans")
    enabled_tools = _optional_tool_names(data.get("enabled_tools"), preserve_none=True)
    disabled_tools = _optional_tool_names(data.get("disabled_tools"), preserve_none=False) or []
    default_tools_approval_mode = _optional_approval_mode(
        data.get("default_tools_approval_mode"),
        "default_tools_approval_mode",
    )
    tool_approval_modes = _tool_approval_modes(data.get("tools"))
    environment_id = data.get("environment_id", "local")
    if not isinstance(environment_id, str):
        raise MCPServiceError("MCP environment_id must be a string")
    named_env_vars = []
    env_vars = data.get("env_vars", [])
    if not isinstance(env_vars, list):
        raise MCPServiceError("MCP env_vars must be an array")
    for item in env_vars:
        if isinstance(item, str):
            name_value, source_value = item, "local"
        elif isinstance(item, dict) and not set(item) - {"name", "source"}:
            name_value, source_value = item.get("name"), item.get("source") or "local"
        else:
            raise MCPServiceError("MCP env_vars entries must be names or name/source objects")
        if not isinstance(name_value, str) or not name_value.strip() or source_value not in {"local", "remote"}:
            raise MCPServiceError("MCP env_vars requires a name and local or remote source")
        if source_value == "remote" and environment_id == "local":
            raise MCPServiceError("MCP remote env_vars requires a remote environment")
        named_env_vars.append((name_value, source_value))
    return MCPServerConfig(
        name=name,
        environment_id=environment_id,
        enabled=data.get("enabled", True),
        env_vars=tuple(named_env_vars),
        bearer_token_env_var=data.get("bearer_token_env_var"),
        env_http_headers=data.get("env_http_headers", {}),
        command=raw_command if isinstance(raw_command, str) else "",
        args=list(raw_args),
        env=dict(raw_env),
        headers=dict(raw_headers),
        headers_helper=raw_headers_helper.strip(),
        oauth_client_id=oauth_client_id,
        oauth_client_secret=oauth_client_secret,
        oauth_callback_port=oauth_callback_port,
        oauth_callback_url=oauth_callback_url,
        oauth_resource=oauth_resource,
        oauth_scopes=oauth_scopes,
        cwd=raw_cwd or None if isinstance(raw_cwd, str) else None,
        transport=transport,
        url=raw_url or None if isinstance(raw_url, str) else None,
        auto_start=raw_auto_start,
        source="user",
        startup_timeout_sec=startup_timeout_sec,
        tool_timeout_sec=tool_timeout_sec,
        required=required,
        supports_parallel_tool_calls=supports_parallel_tool_calls,
        enabled_tools=enabled_tools,
        disabled_tools=disabled_tools,
        omit_tools_from=data.get("omit_tools_from"),
        default_tools_approval_mode=default_tools_approval_mode,
        tool_approval_modes=tool_approval_modes,
    )


def _validate_config_for_service(config: MCPServerConfig) -> None:
    try:
        validate_mcp_server_config(config)
    except ValueError as exc:
        raise MCPServiceError(f"Invalid MCP server configuration: {exc}") from exc


def _server_entry_from_config(config: MCPServerConfig) -> dict[str, Any]:
    server_entry: dict[str, Any] = {
        "transport": config.transport,
        "auto_start": config.auto_start,
    }
    if config.environment_id != "local":
        server_entry["environment_id"] = config.environment_id
    if not config.enabled:
        server_entry["enabled"] = False
    if config.transport == "stdio":
        server_entry["command"] = config.command
        server_entry["args"] = config.args
        if config.env:
            server_entry["env"] = config.env
        if config.cwd:
            server_entry["cwd"] = config.cwd
        if config.env_vars:
            server_entry["env_vars"] = [{"name": name, "source": source} for name, source in config.env_vars]
    else:
        server_entry["url"] = config.url
        if config.headers:
            server_entry["headers"] = config.headers
        if config.headers_helper:
            server_entry["headers_helper"] = config.headers_helper
        if config.bearer_token_env_var is not None:
            server_entry["bearer_token_env_var"] = config.bearer_token_env_var
        if config.env_http_headers:
            server_entry["env_http_headers"] = config.env_http_headers
        if config.transport in {"sse", "http"}:
            oauth: dict[str, Any] = {}
            if config.oauth_client_id:
                oauth["client_id"] = config.oauth_client_id
            if config.oauth_client_secret:
                oauth["client_secret"] = config.oauth_client_secret
            if config.oauth_callback_port is not None:
                oauth["callback_port"] = config.oauth_callback_port
            if config.oauth_callback_url:
                oauth["callback_url"] = config.oauth_callback_url
            if oauth:
                server_entry["oauth"] = oauth
            if config.oauth_resource:
                server_entry["oauth_resource"] = config.oauth_resource
            if config.oauth_scopes:
                server_entry["scopes"] = list(config.oauth_scopes)
    if config.startup_timeout_sec is not None:
        server_entry["startup_timeout_sec"] = config.startup_timeout_sec
    if config.tool_timeout_sec is not None:
        server_entry["tool_timeout_sec"] = config.tool_timeout_sec
    if config.required:
        server_entry["required"] = True
    if config.supports_parallel_tool_calls:
        server_entry["supports_parallel_tool_calls"] = True
    if config.enabled_tools is not None:
        server_entry["enabled_tools"] = list(config.enabled_tools)
    if config.disabled_tools:
        server_entry["disabled_tools"] = list(config.disabled_tools)
    if config.omit_tools_from is not None:
        server_entry["omit_tools_from"] = list(config.omit_tools_from)
    if config.default_tools_approval_mode is not None:
        server_entry["default_tools_approval_mode"] = config.default_tools_approval_mode
    if config.tool_approval_modes:
        server_entry["tools"] = {
            name: {"approval_mode": mode}
            for name, mode in config.tool_approval_modes.items()
        }
    return server_entry


def _server_entry_from_payload(
    config: MCPServerConfig,
    data: dict[str, Any],
) -> dict[str, Any]:
    entry = _server_entry_from_config(config)
    if config.transport != "stdio":
        entry["url"] = data["url"]
    env_vars = data.get("env_vars")
    if config.transport == "stdio" and isinstance(env_vars, list) and env_vars:
        entry["env_vars"] = env_vars
    return entry


def _updated_server_entry(existing: dict[str, Any], data: dict[str, Any]) -> dict[str, Any]:
    entry = dict(existing)
    changed_fields = data.get("changed_fields")
    fields = changed_fields if changed_fields is not None else [
        field for field in data if field in config_file_mod._SERVER_FIELDS
    ]
    previous = data.get("previous_config") or {}
    transport_changed = data.get("transport", existing["transport"]) != existing["transport"]
    for field in fields:
        value = data.get(field)
        if changed_fields is not None and not transport_changed and field in {"env", "headers", "env_http_headers"}:
            original_record = previous.get(field) or {}
            next_record = value or {}
            changed_keys = [key for key in original_record.keys() | next_record.keys()
                if original_record.get(key) != next_record.get(key)]
            if not changed_keys:
                continue
            record = dict(entry.get(field) or {})
            for key in changed_keys:
                if key in next_record:
                    record[key] = next_record[key]
                else:
                    record.pop(key, None)
            if record:
                entry[field] = record
            else:
                entry.pop(field, None)
        elif value is None or field == "cwd" and value == "":
            entry.pop(field, None)
        else:
            entry[field] = value
    if transport_changed:
        obsolete = ("url", "headers", "headers_helper", "oauth", "bearer_token_env_var", "env_http_headers") if entry["transport"] == "stdio" else ("command", "args", "env", "env_vars", "cwd")
        for field in obsolete:
            entry.pop(field, None)
        if entry["transport"] == "ws":
            entry.pop("oauth", None)
    return entry


async def _upsert_mcp_config(
    name: str,
    server_entry: dict[str, Any],
    *,
    config_change_hook: ConfigChangeHook,
) -> None:
    current_data = _read_current_config_data()
    servers_data = current_data.setdefault("servers", {})
    if not isinstance(servers_data, dict):
        raise MCPServiceError("MCP config must contain an object field named 'servers'.")
    servers_data[name] = server_entry
    await _write_config_data(current_data, config_change_hook=config_change_hook)


def _read_current_config_data() -> dict[str, Any]:
    current = config_file_mod.read_mcp_config()
    content = str(current.get("content") or "{}")
    try:
        parsed = json.loads(content)
    except json.JSONDecodeError as exc:
        raise MCPServiceError(f"Invalid MCP config JSON: {exc.msg}") from exc
    if not isinstance(parsed, dict):
        raise MCPServiceError("MCP config must be a JSON object.")
    return parsed


async def _write_config_data(
    data: dict[str, Any],
    *,
    config_change_hook: ConfigChangeHook,
) -> None:
    hook_result = await config_change_hook(source="mcp", file_path=str(MCP_CONFIG_FILE))
    _assert_config_change_allowed(
        hook_result,
        source="mcp",
        file_path=str(MCP_CONFIG_FILE),
    )
    config_file_mod.write_mcp_config(
        json.dumps(data, ensure_ascii=False, indent=2) + "\n",
        MCP_CONFIG_FILE,
    )


def installed_connector_names(manager: Any | None) -> set[str]:
    installed_names: set[str] = set()
    config = config_file_mod.read_mcp_config()
    config_data = json.loads(str(config.get("content") or "{}"))
    servers = config_data.get("servers", {}) if isinstance(config_data, dict) else {}
    if isinstance(servers, dict):
        installed_names.update(str(name) for name in servers.keys())
    if manager is not None:
        for status in manager.get_all_status():
            if status.get("name"):
                installed_names.add(str(status["name"]))
    return installed_names


def _required_name(value: Any, message: str) -> str:
    name = str(value or "").strip()
    if not name:
        raise MCPServiceError(message)
    return name


def _optional_positive_timeout(value: Any, field: str) -> float | None:
    if value is None:
        return None
    if (
        not isinstance(value, (int, float))
        or isinstance(value, bool)
        or not math.isfinite(float(value))
        or float(value) <= 0
    ):
        raise MCPServiceError(f"MCP {field} must be a positive number")
    return float(value)


def _optional_tool_names(value: Any, *, preserve_none: bool) -> list[str] | None:
    if value is None:
        return None if preserve_none else []
    if not isinstance(value, list) or any(
        not isinstance(item, str) or not item.strip() for item in value
    ):
        raise MCPServiceError("MCP tool filters must be arrays of non-empty strings")
    return list(dict.fromkeys(item.strip() for item in value))


def _optional_approval_mode(value: Any, field: str) -> str | None:
    if value is None:
        return None
    if not isinstance(value, str) or value not in {"auto", "prompt", "writes", "approve"}:
        raise MCPServiceError(f"MCP {field} must be auto, prompt, writes, or approve")
    return value


def _tool_approval_modes(value: Any) -> dict[str, str]:
    if value is None:
        return {}
    if not isinstance(value, Mapping):
        raise MCPServiceError("MCP tools must be an object")
    result: dict[str, str] = {}
    for tool_name, tool_config in value.items():
        if not isinstance(tool_name, str) or not tool_name.strip():
            raise MCPServiceError("MCP tools contains an invalid tool name")
        if not isinstance(tool_config, Mapping):
            raise MCPServiceError(f"MCP tools.{tool_name} must be an object")
        mode = _optional_approval_mode(
            tool_config.get("approval_mode"),
            f"tools.{tool_name}.approval_mode",
        )
        if mode is not None:
            result[tool_name] = mode
    return result


def _active_project_mcp_workspace(
    manager: Any,
    server_name: str,
    expected_workspace: str | Path,
) -> Path:
    clean_workspace = str(expected_workspace or "").strip()
    if not clean_workspace:
        raise MCPServiceError("Project MCP approval requires an explicit workspace owner")
    workspace_root = Path(clean_workspace).expanduser().resolve()
    status = next(
        (item for item in manager.get_all_status() if str(item.get("name") or "") == server_name),
        None,
    )
    if not status or status.get("source") != "project":
        raise MCPServiceError(f"MCP server '{server_name}' is not a project .mcp.json server")
    configured_workspace = str(status.get("project_workspace") or "")
    configured_root = (
        Path(configured_workspace).expanduser().resolve()
        if configured_workspace
        else None
    )
    if (
        configured_root is None
        or os.path.normcase(str(workspace_root))
        != os.path.normcase(str(configured_root))
    ):
        raise MCPServiceError("The project MCP catalog changed; refresh it before approving")
    return workspace_root


def _require_connectable_server(manager: Any, server_name: str) -> None:
    status = next(
        (item for item in manager.get_all_status() if str(item.get("name") or "") == server_name),
        None,
    )
    if status is None:
        raise MCPServiceError(f"MCP server '{server_name}' is not configured")
    if status.get("enabled") is False:
        reason = str(status.get("disabled_reason") or "managed MCP policy")
        raise MCPServiceError(f"MCP server '{server_name}' is disabled: {reason}")
    if status.get("source") == "project" and status.get("approval_status") != PROJECT_MCP_APPROVED:
        raise MCPServiceError(f"MCP server '{server_name}' has not been approved for this project")
