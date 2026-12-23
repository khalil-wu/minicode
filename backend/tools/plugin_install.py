"""Plugin requests use the existing owned elicitation and actual installer."""
from __future__ import annotations

from dataclasses import dataclass
import json
from pathlib import Path
from typing import Literal

from backend.async_cleanup import to_thread_cancel_safe
from backend.plugins.install_suggestions import disable_install_suggestion, installed_plugin
from backend.tools.base import BaseTool, ToolResult, ToolSchema
from backend.tools.contracts import ToolSpec
from backend.tools.subagent_context import resolve_agent_execution_profile

ToolSuggestPresentation = Literal["list_tool", "recommendation_context"]


def _candidate_tool_type(entry) -> str:
    explicit = getattr(entry, "tool_type", None)
    if isinstance(explicit, str) and explicit.strip():
        return explicit.strip().lower()
    entry_fn = getattr(entry, "entry", None)
    if callable(entry_fn):
        payload = entry_fn()
        if isinstance(payload, dict) and isinstance(payload.get("tool_type"), str) and payload["tool_type"].strip():
            return payload["tool_type"].strip().lower()
    return "plugin"


class ListAvailablePluginsToInstallTool(BaseTool):
    name = "list_available_plugins_to_install"
    read_only = True
    description = ("# List plugin/connector install candidates\n\nUse this tool only when both are true:\n"
        "- The user explicitly asks to use a specific plugin or connector that is not already available in the current context or active `tools` list.\n"
        "- `tool_search` is not available, or it has already been called and did not find or make the requested tool callable.\n\n"
        "Returns known plugins and connectors that can be passed to `request_plugin_install`. When both a plugin and a connector match, "
        "prefer the plugin; use the connector only when its corresponding plugin is already installed.\n")

    def __init__(self, candidates):
        self.candidates = candidates

    def get_spec(self):
        return ToolSpec(name=self.name, capability="plugins.discover", toolset="core", exposure="direct_model_only")

    def get_schema(self):
        return ToolSchema(self.name, self.description, {"type": "object", "properties": {}, "additionalProperties": False}, strict=False)

    async def execute(self, args, context=None):
        return ToolResult(json.dumps({"tools": [entry.entry() for entry in self.candidates]}, ensure_ascii=False))


class RequestPluginInstallTool(BaseTool):
    name = "request_plugin_install"
    _LIST_TOOL_DESCRIPTION = (
        "# Request plugin/connector install\n\nUse this tool only after `list_available_plugins_to_install` returns a plugin or connector "
        "that exactly matches the user's explicit request.\n\nDo not use it for adjacent capabilities, broad recommendations, or tools that merely seem useful. "
        "Pass the returned `tool_type` through directly, and pass the returned `id` as `tool_id`.\n\n"
        "IMPORTANT: DO NOT call this tool in parallel with other tools."
    )
    _RECOMMENDATION_DESCRIPTION = (
        "# Request recommended plugin install\n\nUse this tool only when an entry in the `<recommended_plugins>` list "
        "matches the user's explicit request. Pass the recommended plugin's `id` as `plugin_id`.\n\n"
        "IMPORTANT: DO NOT call this tool in parallel with other tools."
    )
    description = _LIST_TOOL_DESCRIPTION
    idempotent = False
    # This invocation asks the client; the explicit client install action owns
    # the mutation. Like request_permissions, it must not ask twice.
    read_only = True

    def is_concurrency_safe(self, args=None):
        return False

    def __init__(self, candidates, *, presentation: ToolSuggestPresentation = "list_tool"):
        self.candidates = candidates
        self.presentation: ToolSuggestPresentation = (
            "recommendation_context" if presentation == "recommendation_context" else "list_tool"
        )
        self.description = (
            self._RECOMMENDATION_DESCRIPTION
            if self.presentation == "recommendation_context"
            else self._LIST_TOOL_DESCRIPTION
        )

    def _supported_tool_types(self) -> tuple[str, ...]:
        found = tuple(sorted({_candidate_tool_type(entry) for entry in self.candidates}))
        return found or ("plugin",)

    def get_spec(self):
        required = (
            ("plugin_id", "suggest_reason")
            if self.presentation == "recommendation_context"
            else ("tool_type", "action_type", "tool_id", "suggest_reason")
        )
        return ToolSpec(
            name=self.name,
            capability="plugins.install",
            toolset="core",
            exposure="direct_model_only",
            required_args=required,
        )

    def get_schema(self):
        if self.presentation == "recommendation_context":
            return ToolSchema(
                self.name,
                self.description,
                {
                    "type": "object",
                    "properties": {
                        "plugin_id": {
                            "type": "string",
                            "description": "Plugin id from the <recommended_plugins> list to suggest.",
                        },
                        "suggest_reason": {
                            "type": "string",
                            "description": "Concise one-line user-facing reason why this plugin can help with the current request.",
                        },
                    },
                    "required": ["plugin_id", "suggest_reason"],
                    "additionalProperties": False,
                },
                strict=False,
            )
        supported_types = self._supported_tool_types()
        type_hint = " or ".join(f'"{t}"' for t in supported_types)
        return ToolSchema(
            self.name,
            self.description,
            {
                "type": "object",
                "properties": {
                    "tool_type": {
                        "type": "string",
                        "enum": list(supported_types),
                        "description": f"Type of discoverable tool to suggest. Use {type_hint}.",
                    },
                    "action_type": {
                        "type": "string",
                        "enum": ["install"],
                        "description": 'Suggested action for the tool. Use "install".',
                    },
                    "tool_id": {"type": "string", "description": "Connector or plugin id to suggest."},
                    "suggest_reason": {
                        "type": "string",
                        "description": "Concise one-line user-facing reason why this plugin or connector can help with the current request.",
                    },
                },
                "required": ["tool_type", "action_type", "tool_id", "suggest_reason"],
                "additionalProperties": False,
            },
            strict=False,
        )

    async def execute(self, args, context=None):
        if context is None or context.emit_event is None or context.approval_handler is None:
            return self._error_result("request_plugin_install requires a client that can complete plugin installation")
        if context.run_context.is_subagent or resolve_agent_execution_profile(context.permission, context.metadata) is not None:
            return self._error_result("request_plugin_install can only be used by the root thread")
        if not isinstance(args, dict):
            return self._error_result("request_plugin_install requires an object arguments payload")

        if self.presentation == "recommendation_context":
            requested_tool_id = str(args.get("plugin_id") or args.get("tool_id") or "").strip()
            requested_tool_type: str | None = None
            action_type = "install"
        else:
            action_type = str(args.get("action_type") or "")
            if action_type != "install":
                return self._error_result('plugin install requests currently support only action_type="install"')
            requested_tool_id = str(args.get("tool_id") or "").strip()
            requested_tool_type = str(args.get("tool_type") or "").strip().lower()

        reason = str(args.get("suggest_reason") or "").strip()
        if not reason:
            return self._error_result("suggest_reason must not be empty")

        if self.presentation == "recommendation_context":
            candidate = next(
                (
                    entry
                    for entry in self.candidates
                    if entry.id == requested_tool_id and _candidate_tool_type(entry) == "plugin"
                ),
                None,
            )
            if candidate is None:
                return self._error_result("plugin_id must match one of the entries in the <recommended_plugins> list")
        else:
            candidate = next(
                (
                    entry
                    for entry in self.candidates
                    if entry.id == requested_tool_id and _candidate_tool_type(entry) == requested_tool_type
                ),
                None,
            )
            if candidate is None:
                return self._error_result("tool_id must match one of the discoverable tools returned by list_available_plugins_to_install")

        candidate_type = _candidate_tool_type(candidate)
        request_id = context.tool_call_id
        suggestion_id = f"request_plugin_install_{request_id}"
        meta = {
            "codex_approval_kind": "tool_suggestion",
            "persist": "always",
            "tool_type": candidate_type,
            "suggest_type": action_type,
            "suggest_reason": reason,
            "tool_id": candidate.id,
            "tool_name": candidate.name,
            "suggestion_id": suggestion_id,
            "app_connector_ids": list(candidate.app_connector_ids),
            "marketplace": candidate.marketplace,
            "plugin_name": candidate.plugin_name,
        }
        meta["source"] = candidate.source
        await context.emit_event(
            "ask_user",
            {
                "tool_call_id": request_id,
                "tool_name": self.name,
                "question": reason,
                "schema": {"type": "object", "properties": {}},
                "mode": "form",
                "_meta": meta,
                "workspace_root": str(context.workspace_root or ""),
            },
        )
        raw_response = await context.approval_handler(request_id)
        response = raw_response if isinstance(raw_response, dict) else {}
        action = str(response.get("elicitation_action") or response.get("action") or "").strip().lower()
        confirmed = action in {"accept", "approve"}
        completed = False
        raw_meta = response.get("_meta")
        if not isinstance(raw_meta, dict):
            raw_meta = response.get("meta")
        response_meta = raw_meta if isinstance(raw_meta, dict) else {}
        if action in {"decline", "reject"} and response_meta.get("persist") == "always":
            await to_thread_cancel_safe(disable_install_suggestion, candidate.id)
            from backend.config import load_config_layer_stack
            context.run_context.plugin_capability_config = await to_thread_cancel_safe(load_config_layer_stack, cwd=context.workspace_root)
            context.run_context.plugin_install_tools = None
        if confirmed:
            stack, completed = await to_thread_cancel_safe(installed_plugin, candidate, context.workspace_root)
            if completed:
                context.run_context.plugin_capability_config = stack
                context.run_context.plugin_capabilities_changed = True
        return ToolResult(
            json.dumps(
                {
                    "completed": completed,
                    "user_confirmed": confirmed,
                    "tool_type": candidate_type,
                    "action_type": action_type,
                    "tool_id": candidate.id,
                    "tool_name": candidate.name,
                    "suggest_reason": reason,
                },
                ensure_ascii=False,
            )
        )


@dataclass(frozen=True)
class PluginInstallTools:
    config_fingerprint: str
    workspace_root: Path | None
    tools: tuple[BaseTool, ...]


async def prepare_plugin_install_tools(
    owner,
    snapshot,
    workspace_root,
    *,
    approval_handler,
    presentation: ToolSuggestPresentation = "list_tool",
):
    return await plugin_install_declarations(owner, snapshot, workspace_root,
        approvals_available=approval_handler is not None, presentation=presentation)


async def plugin_install_declarations(owner, snapshot, workspace_root, *, approvals_available: bool,
        presentation: ToolSuggestPresentation = "list_tool"):
    from backend.plugins.install_suggestions import discover_install_candidates

    if (not approvals_available or owner.is_subagent or snapshot is None
            or not all(snapshot.config.feature_flags.enabled(name) for name in ("apps", "plugins", "tool_suggest"))):
        owner.plugin_install_tools = None
        return ()
    stack = owner.plugin_capability_config or snapshot.config.config_layer_stack
    if stack is None:
        owner.plugin_install_tools = None
        return ()
    fingerprint = f"{stack.fingerprint}:{presentation}"
    prepared = owner.plugin_install_tools
    if prepared is None or (prepared.config_fingerprint, prepared.workspace_root) != (fingerprint, workspace_root):
        # Join the read before cancellation returns; never publish a completed
        # catalog into a later turn after its preparation was abandoned.
        candidates = await to_thread_cancel_safe(discover_install_candidates, stack, workspace_root)
        if not candidates:
            tools: tuple[BaseTool, ...] = ()
        elif presentation == "recommendation_context":
            tools = (RequestPluginInstallTool(candidates, presentation="recommendation_context"),)
        else:
            tools = (ListAvailablePluginsToInstallTool(candidates), RequestPluginInstallTool(candidates))
        prepared = PluginInstallTools(fingerprint, workspace_root, tools)
        owner.plugin_install_tools = prepared
    return prepared.tools


async def bind_plugin_install_tools(registry, context):
    tools = await prepare_plugin_install_tools(context.run_context, context.model_execution, context.workspace_root,
        approval_handler=context.approval_handler)
    for tool in tools:
        registry.register(tool, owner="plugin-install-suggestions")
