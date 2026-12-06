from __future__ import annotations

import json
import math
import os
import shutil
import threading
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from backend.mcp.manager import MCP_CONFIG_FILE
from backend.mcp.transport import MCP_REMOTE_TRANSPORTS, mcp_transport_from_mapping, normalize_mcp_remote_url
from backend.atomic_io import atomic_write_text, file_mutation_locks
from backend.mcp.value_utils import has_nonempty_value as _has_nonempty_value
from backend.mcp.value_utils import resolve_env_placeholders

DEFAULT_MCP_CONFIG = {"servers": {}}
_MCP_CONFIG_WRITE_LOCK = threading.RLock()
_SERVER_FIELDS = frozenset({
    "transport", "command", "args", "env", "env_vars", "cwd", "url",
    "headers", "headers_helper", "oauth", "oauth_resource", "scopes", "auto_start",
    "startup_timeout_sec", "startup_timeout_ms", "tool_timeout_sec", "tool_input_schema_max_bytes",
    "required", "startup_readiness", "supports_parallel_tool_calls",
    "enabled_tools", "disabled_tools", "default_tools_approval_mode", "tools", "omit_tools_from",
    "requires_user_action", "setup_hint", "docs_url",
    "environment_id", "enabled", "bearer_token_env_var", "env_http_headers", "http_headers", "http_headers_helper",
})


def read_mcp_config(config_path: Path = MCP_CONFIG_FILE) -> dict[str, Any]:
    """Read the local MCP config file without resolving secrets."""
    if not config_path.exists():
        content = _format_config(DEFAULT_MCP_CONFIG)
        return {
            "exists": False,
            "path": str(config_path),
            "content": content,
            "servers": [],
        }

    content = config_path.read_text(encoding="utf-8")
    data = _parse_and_validate_config(content)
    return {
        "exists": True,
        "path": str(config_path),
        "content": _format_config(data),
        "servers": _summarize_servers(data),
    }


def write_mcp_config(content: str, config_path: Path = MCP_CONFIG_FILE) -> dict[str, Any]:
    """Validate and persist .mcp.json, creating a timestamped backup first."""
    with _MCP_CONFIG_WRITE_LOCK:
        with file_mutation_locks([config_path]):
            data = _parse_and_validate_config(content)
            for name, server in data["servers"].items():
                if server["transport"] in MCP_REMOTE_TRANSPORTS:
                    try:
                        from backend.runtime_env import vault_subprocess_env

                        environment = {**os.environ, **vault_subprocess_env(f"mcp:{name}")}
                        normalize_mcp_remote_url(
                            resolve_env_placeholders(server["url"], environment), server["transport"]
                        )
                    except ValueError as exc:
                        raise ValueError(f"MCP server '{name}' has an invalid URL: {exc}.") from exc
            normalized = _format_config(data)
            config_path.parent.mkdir(parents=True, exist_ok=True)

            backup_path: Path | None = None
            if config_path.exists():
                timestamp = datetime.now(timezone.utc).strftime("%Y%m%d%H%M%S%f")
                backup_path = config_path.with_name(f"{config_path.name}.{timestamp}.bak")
                shutil.copy2(config_path, backup_path)

            atomic_write_text(config_path, normalized)
    return {
        "saved": True,
        "backup_path": str(backup_path) if backup_path else None,
        "config": {
            "exists": True,
            "path": str(config_path),
            "content": normalized,
            "servers": _summarize_servers(data),
        },
        "servers": _summarize_servers(data),
    }


def _parse_and_validate_config(content: str) -> dict[str, Any]:
    try:
        raw = json.loads(content)
    except json.JSONDecodeError as exc:
        raise ValueError(f"Invalid JSON: {exc.msg} at line {exc.lineno}, column {exc.colno}") from exc

    if not isinstance(raw, dict):
        raise ValueError("MCP config must be a JSON object.")

    unknown_root_fields = sorted(set(raw) - {"servers"})
    if unknown_root_fields:
        raise ValueError(
            "MCP config contains unsupported fields: " + ", ".join(unknown_root_fields)
        )
    servers = raw.get("servers", {})
    if not isinstance(servers, dict):
        raise ValueError("MCP config must contain an object field named 'servers'.")

    normalized_servers: dict[str, dict[str, Any]] = {}
    for name, server in servers.items():
        server_name = str(name).strip()
        if not server_name:
            raise ValueError("MCP server names cannot be empty.")
        if "\x00" in server_name:
            raise ValueError(f"Invalid MCP server name '{server_name}': names cannot contain NUL.")
        if server_name in normalized_servers:
            raise ValueError(f"MCP server name '{server_name}' is duplicated after trimming whitespace.")
        if not isinstance(server, dict):
            raise ValueError(f"MCP server '{server_name}' must be an object.")
        normalized_servers[server_name] = _validate_server(server_name, server)

    result = dict(raw)
    result["servers"] = normalized_servers
    return result


def _validate_server(name: str, server: dict[str, Any]) -> dict[str, Any]:
    normalized = dict(server)
    unknown_fields = sorted(set(normalized) - _SERVER_FIELDS)
    if unknown_fields:
        raise ValueError(
            f"MCP server '{name}' contains unsupported fields: {', '.join(unknown_fields)}."
        )
    for native, legacy in (("http_headers", "headers"), ("http_headers_helper", "headers_helper")):
        if native in normalized:
            normalized[legacy] = normalized.pop(native)
    if "environment_id" in normalized and not isinstance(normalized["environment_id"], str):
        raise ValueError(f"MCP server '{name}' environment_id must be a string.")
    if "enabled" in normalized and not isinstance(normalized["enabled"], bool):
        raise ValueError(f"MCP server '{name}' enabled must be a boolean.")
    bearer = normalized.get("bearer_token_env_var")
    if bearer is not None and not isinstance(bearer, str):
        raise ValueError(f"MCP server '{name}' bearer_token_env_var must be a string.")
    env_headers = normalized.get("env_http_headers", {})
    if not isinstance(env_headers, dict) or any(not isinstance(key, str) or not isinstance(value, str) for key, value in env_headers.items()):
        raise ValueError(f"MCP server '{name}' env_http_headers must map strings to strings.")
    try:
        transport = mcp_transport_from_mapping(normalized)
    except ValueError as exc:
        raise ValueError(f"MCP server '{name}' has an invalid transport: {exc}.") from exc
    normalized["transport"] = transport

    stdio_only = ("command", "args", "env", "env_vars", "cwd")
    remote_only = (
        "url",
        "headers",
        "headers_helper",
        "oauth_resource",
        "scopes",
        "bearer_token_env_var",
        "env_http_headers",
    )
    if transport == "stdio":
        _reject_nonempty_fields(name, transport, normalized, (*remote_only, "oauth"))
        for field in (*remote_only, "oauth"):
            normalized.pop(field, None)
    else:
        _reject_nonempty_fields(name, transport, normalized, stdio_only)
        for field in stdio_only:
            normalized.pop(field, None)
        if transport == "ws":
            _reject_nonempty_fields(name, transport, normalized, ("oauth", "oauth_resource", "scopes"))
            for field in ("oauth", "oauth_resource", "scopes"):
                normalized.pop(field, None)

    command = normalized.get("command")
    if command is not None and not isinstance(command, str):
        raise ValueError(f"MCP server '{name}' command must be a string.")
    if transport == "stdio" and not str(command or "").strip():
        raise ValueError(f"MCP server '{name}' requires a command for stdio transport.")
    if isinstance(command, str) and "\x00" in command:
        raise ValueError(f"MCP server '{name}' command cannot contain NUL.")
    if command is not None and str(command).strip():
        normalized["command"] = command
    elif "command" in normalized:
        normalized.pop("command", None)

    if transport == "stdio":
        args = normalized.get("args", [])
        if not isinstance(args, list) or any(not isinstance(item, str) for item in args):
            raise ValueError(f"MCP server '{name}' args must be an array of strings.")
        if any("\x00" in item for item in args):
            raise ValueError(f"MCP server '{name}' args cannot contain NUL.")
        normalized["args"] = args

        env = normalized.get("env", {})
        if not isinstance(env, dict) or any(
            not isinstance(key, str) or not isinstance(value, str)
            for key, value in env.items()
        ):
            raise ValueError(f"MCP server '{name}' env must be an object of string values.")
        if any("\x00" in key or "\x00" in value for key, value in env.items()):
            raise ValueError(f"MCP server '{name}' env cannot contain NUL.")
        normalized["env"] = env

        env_vars = normalized.get("env_vars", [])
        if not isinstance(env_vars, list) or any(
            not isinstance(item, (str, dict)) for item in env_vars
        ):
            raise ValueError(f"MCP server '{name}' env_vars must be an array of names or mappings.")
        for item in env_vars:
            if isinstance(item, str):
                if not item.strip() or "\x00" in item:
                    raise ValueError(f"MCP server '{name}' env_vars contains an invalid name.")
                continue
            var_name = item.get("name")
            source = item.get("source") or "local"
            unknown_fields = sorted(set(item) - {"name", "source"})
            if unknown_fields:
                raise ValueError(
                    f"MCP server '{name}' env_vars mapping contains unsupported fields: "
                    + ", ".join(str(field) for field in unknown_fields)
                )
            if not isinstance(var_name, str) or not var_name.strip() or "\x00" in var_name:
                raise ValueError(f"MCP server '{name}' env_vars mapping requires a valid name.")
            if source not in {"local", "remote"}:
                raise ValueError(f"MCP server '{name}' env_vars source must be local or remote.")
            if source == "remote" and normalized.get("environment_id", "local") == "local":
                raise ValueError(f"MCP server '{name}' remote env_vars requires a remote environment.")
        if env_vars:
            normalized["env_vars"] = env_vars
        else:
            normalized.pop("env_vars", None)

    headers = normalized.get("headers", {})
    if not isinstance(headers, dict) or any(
        not isinstance(key, str) or not isinstance(value, str)
        for key, value in headers.items()
    ):
        raise ValueError(f"MCP server '{name}' headers must be an object of string values.")
    if any("\x00" in key or "\x00" in value for key, value in headers.items()):
        raise ValueError(f"MCP server '{name}' headers cannot contain NUL.")
    if headers:
        normalized["headers"] = headers
    else:
        normalized.pop("headers", None)
    headers_helper = normalized.get("headers_helper", "")
    if not isinstance(headers_helper, str):
        raise ValueError(f"MCP server '{name}' headers_helper must be a string.")
    if "\x00" in headers_helper:
        raise ValueError(f"MCP server '{name}' headers_helper cannot contain NUL.")
    if headers_helper.strip():
        normalized["headers_helper"] = headers_helper.strip()
    else:
        normalized.pop("headers_helper", None)
    from backend.mcp.oauth import normalize_oauth_scopes, parse_mcp_oauth_mapping, validate_oauth_resource

    normalized_oauth = (
        parse_mcp_oauth_mapping(normalized.get("oauth", {}), subject=f"MCP server '{name}'")
        if transport in {"sse", "http"}
        else {}
    )
    if normalized_oauth:
        normalized["oauth"] = normalized_oauth
    else:
        normalized.pop("oauth", None)
    if transport in {"sse", "http"}:
        oauth_resource = validate_oauth_resource(
            normalized.get("oauth_resource"),
            field_label=f"MCP server '{name}' oauth_resource",
        )
        if oauth_resource:
            normalized["oauth_resource"] = oauth_resource
        else:
            normalized.pop("oauth_resource", None)
        scopes = normalize_oauth_scopes(
            normalized.get("scopes"),
            field_label=f"MCP server '{name}' scopes",
        )
        if scopes:
            normalized["scopes"] = list(scopes)
        else:
            normalized.pop("scopes", None)

    if transport == "stdio":
        cwd = normalized.get("cwd")
        if cwd is not None and not isinstance(cwd, str):
            raise ValueError(f"MCP server '{name}' cwd must be a string.")
        if isinstance(cwd, str) and "\x00" in cwd:
            raise ValueError(f"MCP server '{name}' cwd cannot contain NUL.")
        if isinstance(cwd, str) and not cwd:
            normalized.pop("cwd", None)

    url = normalized.get("url")
    if url is not None and not isinstance(url, str):
        raise ValueError(f"MCP server '{name}' url must be a string.")
    if transport in {"sse", "http", "ws"} and not str(normalized.get("url") or "").strip():
        raise ValueError(f"MCP server '{name}' requires a url for {transport} transport.")

    if "auto_start" in normalized and not isinstance(normalized["auto_start"], bool):
        raise ValueError(f"MCP server '{name}' auto_start must be a boolean.")

    for field in ("startup_timeout_sec", "startup_timeout_ms", "tool_timeout_sec"):
        if field not in normalized:
            continue
        value = normalized[field]
        if (
            not isinstance(value, (int, float))
            or isinstance(value, bool)
            or not math.isfinite(float(value))
            or float(value) <= 0
        ):
            raise ValueError(f"MCP server '{name}' {field} must be a positive number.")
        normalized[field] = float(value)
    if "startup_timeout_sec" not in normalized and "startup_timeout_ms" in normalized:
        normalized["startup_timeout_sec"] = normalized["startup_timeout_ms"] / 1000.0
    if "tool_input_schema_max_bytes" in normalized:
        max_bytes = normalized["tool_input_schema_max_bytes"]
        if isinstance(max_bytes, bool) or not isinstance(max_bytes, int) or max_bytes <= 0:
            raise ValueError(f"MCP server '{name}' tool_input_schema_max_bytes must be a positive integer.")
        normalized["tool_input_schema_max_bytes"] = int(max_bytes)

    for field in ("required", "supports_parallel_tool_calls"):
        if field in normalized and not isinstance(normalized[field], bool):
            raise ValueError(f"MCP server '{name}' {field} must be a boolean.")
    if "startup_readiness" in normalized and normalized["startup_readiness"] not in ("connection", "catalog"):
        raise ValueError(f"MCP server '{name}' startup_readiness must be connection or catalog.")
    for field in ("enabled_tools", "disabled_tools"):
        if field not in normalized:
            continue
        values = normalized[field]
        if not isinstance(values, list) or any(
            not isinstance(value, str) or not value.strip() for value in values
        ):
            raise ValueError(
                f"MCP server '{name}' {field} must be an array of non-empty strings."
            )
        normalized[field] = list(dict.fromkeys(value.strip() for value in values))
    from backend.mcp.tool_spec_adapter import validate_omit_tools_from
    validate_omit_tools_from(normalized.get("omit_tools_from"))
    approval_modes = {"auto", "prompt", "writes", "approve"}
    default_approval = normalized.get("default_tools_approval_mode")
    if default_approval is not None and (
        not isinstance(default_approval, str) or default_approval not in approval_modes
    ):
        raise ValueError(
            f"MCP server '{name}' default_tools_approval_mode must be one of: "
            "approve, auto, prompt, writes."
        )
    tools = normalized.get("tools")
    if tools is not None:
        if not isinstance(tools, dict):
            raise ValueError(f"MCP server '{name}' tools must be an object.")
        for tool_name, tool_config in tools.items():
            if not isinstance(tool_name, str) or not tool_name.strip():
                raise ValueError(f"MCP server '{name}' tools contains an invalid name.")
            if not isinstance(tool_config, dict):
                raise ValueError(f"MCP server '{name}' tools.{tool_name} must be an object.")
            unknown_tool_fields = sorted(set(tool_config) - {"approval_mode", "output_token_limit"})
            if unknown_tool_fields:
                raise ValueError(
                    f"MCP server '{name}' tools.{tool_name} contains unsupported fields: "
                    + ", ".join(unknown_tool_fields)
                )
            mode = tool_config.get("approval_mode")
            if mode is not None and (not isinstance(mode, str) or mode not in approval_modes):
                raise ValueError(
                    f"MCP server '{name}' tools.{tool_name}.approval_mode is invalid."
                )
            limit = tool_config.get("output_token_limit")
            if limit is not None and (type(limit) is not int or limit <= 0):
                raise ValueError(f"MCP server '{name}' tools.{tool_name}.output_token_limit must be a positive integer.")

    if "requires_user_action" in normalized and not isinstance(normalized["requires_user_action"], bool):
        raise ValueError(f"MCP server '{name}' requires_user_action must be a boolean.")

    for field in ("setup_hint", "docs_url"):
        if field in normalized and not isinstance(normalized[field], str):
            raise ValueError(f"MCP server '{name}' {field} must be a string.")

    return normalized


def _reject_nonempty_fields(
    name: str,
    transport: str,
    server: dict[str, Any],
    fields: tuple[str, ...],
) -> None:
    incompatible = [field for field in fields if _has_nonempty_value(server.get(field))]
    if incompatible:
        joined = ", ".join(incompatible)
        raise ValueError(
            f"MCP server '{name}' fields {joined} are not supported for {transport} transport."
        )


def _summarize_servers(data: dict[str, Any]) -> list[dict[str, Any]]:
    return [
        {
            "name": name,
            "transport": server["transport"],
            "auto_start": server.get("auto_start", True),
            "has_env": bool(server.get("env")),
            "has_url": bool(server.get("url")),
        }
        for name, server in data["servers"].items()
    ]


def _format_config(data: dict[str, Any]) -> str:
    return json.dumps(data, ensure_ascii=False, indent=2) + "\n"
