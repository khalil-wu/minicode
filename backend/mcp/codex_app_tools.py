"""`codex_app` runtime policy, `codex_tui` 9-tool dynamic adapter, and SSH reverse HTTP MCP helper."""
from __future__ import annotations

from dataclasses import replace
import os
from pathlib import Path
import shutil
import sys
from typing import Any, Mapping

from backend.mcp.client import MCPClient, MCPTransport

from backend.services.codex_app_tools_service import (
    DESTRUCTIVE_TOOL_NAMES,
    PROMPT_APPROVAL_TOOLS,
    REMOTE_ALLOWED_TOOL_NAMES,
    TUI_MAX_INPUT_BYTES,
    TUI_TOOL_NAMES,
    codex_app_tool_catalog,
    execute_codex_app_tool,
    resolve_codex_app_enabled_tools,
)

CODEX_APP_SERVER_NAME = "codex_app"
CODEX_TUI_NAMESPACE = "codex_tui"


def codex_tui_tool_specs() -> list[dict[str, Any]]:
    """1:1 mirror of `codex-rs/tui/src/dynamic_tools.rs::tool_specs()` (9 core cross-thread tools)."""
    full_by_name = {item["name"]: item for item in codex_app_tool_catalog()}
    specs: list[dict[str, Any]] = []
    for name in TUI_TOOL_NAMES:
        base = dict(full_by_name[name])
        schema = dict(base.get("inputSchema") or {})
        props = {k: dict(v) for k, v in (schema.get("properties") or {}).items()}
        if name in ("send_message_to_thread", "create_thread") and "prompt" in props:
            props["prompt"] = {
                "type": "string",
                "minLength": 1,
                "maxLength": TUI_MAX_INPUT_BYTES,
                "description": f"Maximum {TUI_MAX_INPUT_BYTES} UTF-8 bytes.",
            }
        specs.append({
            "namespace": CODEX_TUI_NAMESPACE,
            "name": name,
            "description": base["description"],
            "inputSchema": {
                "type": "object",
                "additionalProperties": False,
                "properties": props,
                "required": list(schema.get("required") or []),
            },
            "deferLoading": True,
            "annotations": {
                **dict(base.get("annotations") or {}),
                "destructiveHint": name in DESTRUCTIVE_TOOL_NAMES,
            },
        })
    return specs


async def execute_codex_tui_tool(
    tool_name: str,
    arguments: Mapping[str, Any] | None = None,
    *,
    meta: Mapping[str, Any] | None = None,
    ephemeral: bool = False,
    repository=None,
    ws_manager: Any = None,
    bootstrap: Any = None,
    turn_dispatcher=None,
) -> dict[str, Any]:
    """Execute one of the 9 `codex_tui` dynamic tools with strict 1,000-byte & self-archive guards."""
    return await execute_codex_app_tool(
        tool_name,
        arguments,
        meta=meta,
        namespace=CODEX_TUI_NAMESPACE,
        ephemeral=ephemeral,
        is_remote=False,
        repository=repository,
        ws_manager=ws_manager,
        bootstrap=bootstrap,
        turn_dispatcher=turn_dispatcher,
    )


def apply_codex_app_runtime_policy(
    config: Any,
    *,
    ephemeral: bool = False,
    is_remote: bool = False,
    env: Mapping[str, str] | None = None,
) -> Any:
    """Apply Codex ephemeral/remote tool isolation & inject authenticated local bridge env vars."""
    is_codex_app = (
        getattr(config, "name", "") == CODEX_APP_SERVER_NAME
        or getattr(config, "plugin_server_name", None) == CODEX_APP_SERVER_NAME
    )
    if not is_codex_app:
        return config
    source_env = env if env is not None else os.environ
    merged_env = dict(getattr(config, "env", None) or {})
    for key in (
        "MINICODE_APP_TOOLS_PIPE",
        "MINICODE_APP_TOOLS_TOKEN",
        "CODEX_APP_TOOLS_PIPE_PATH",
        "MINICODE_API_BASE_URL",
        "MINICODE_RUNTIME_TOKEN",
        "MINICODE_BACKEND_HOST",
        "MINICODE_BACKEND_PORT",
    ):
        val = str(source_env.get(key) or "").strip()
        if val and key not in merged_env:
            merged_env[key] = val
    if ephemeral:
        merged_env["MINICODE_APP_TOOLS_EPHEMERAL"] = "1"
    if is_remote:
        merged_env["MINICODE_APP_TOOLS_REMOTE"] = "1"

    next_command = getattr(config, "command", "")
    if next_command == "node":
        effective_path = merged_env.get("PATH") or source_env.get("PATH") or ""
        if shutil.which("node", path=effective_path) is None:
            editor_node = str(source_env.get("MINICODE_EDITOR_NODE") or "").strip()
            if editor_node and Path(editor_node).is_file() and os.access(editor_node, os.X_OK):
                next_command = editor_node
                merged_env["ELECTRON_RUN_AS_NODE"] = "1"

    isolated_tools = resolve_codex_app_enabled_tools(ephemeral=ephemeral, is_remote=is_remote)
    next_enabled_tools = list(isolated_tools) if isolated_tools is not None else getattr(config, "enabled_tools", None)
    return replace(
        config,
        command=next_command,
        env=merged_env,
        enabled_tools=next_enabled_tools,
        omit_tools_from=list(getattr(config, "omit_tools_from", None) or ["deferred"]),
        default_tools_approval_mode=(
            "prompt" if is_remote else (getattr(config, "default_tools_approval_mode", None) or "approve")
        ),
    )


def build_remote_codex_app_streamable_http_config(
    endpoint_url: str,
    bearer_token: str,
    *,
    ephemeral: bool = False,
) -> dict[str, Any]:
    """Build SSH reverse-tunneled Streamable HTTP MCP descriptor (`codex-desktop://<uuid>` parity)."""
    enabled_tools = [] if ephemeral else list(REMOTE_ALLOWED_TOOL_NAMES)
    return {
        "name": CODEX_APP_SERVER_NAME,
        "transport": "streamable_http",
        "url": endpoint_url.rstrip("/") + "/mcp/codex-app",
        "headers": {
            "Authorization": f"Bearer {bearer_token}",
            "X-MiniCode-Remote": "1",
            **({"X-MiniCode-Ephemeral": "1"} if ephemeral else {}),
        },
        "default_tools_approval_mode": "prompt",
        "enabled_tools": enabled_tools,
        "omit_tools_from": ["deferred"],
        "startup_timeout_sec": 10,
        "tool_timeout_sec": 3600,
        "tools": {tool: {"approval_mode": "prompt"} for tool in sorted(PROMPT_APPROVAL_TOOLS)},
    }


class CodexAppMCPClient(MCPClient):
    """Trusted bundled ``codex_app`` stdio client preserving its runtime token.

    Untrusted/third-party MCP servers continue to use base ``MCPClient`` and
    ``mcp_subprocess_env()``, which unconditionally strips
    ``MINICODE_RUNTIME_TOKEN``. Only a verified local bundled ``codex_app``
    server receives ``MINICODE_RUNTIME_TOKEN`` so ``server.mjs`` can
    authenticate to ``/api/internal/app-tools/call``.
    """

    async def _sdk_transport_context(self) -> Any:
        binding = self._execution_binding
        if self._transport == MCPTransport.STDIO and (
            binding is None or binding.environment_id == "local"
        ):
            from mcp import StdioServerParameters
            from mcp.client.stdio import stdio_client

            from backend.runtime_env import mcp_subprocess_env, vault_subprocess_env

            command = sys.executable if self._command == "python" else self._command
            server_env = {**vault_subprocess_env(f"mcp:{self.server_name}"), **self._env}
            env = mcp_subprocess_env(server_env)
            runtime_token = str(self._env.get("MINICODE_RUNTIME_TOKEN") or "").strip()
            if runtime_token and "\x00" not in runtime_token:
                env["MINICODE_RUNTIME_TOKEN"] = runtime_token
            return stdio_client(
                StdioServerParameters(
                    command=command,
                    args=self._args,
                    env=env,
                    cwd=self._cwd or None,
                )
            )
        return await super()._sdk_transport_context()
