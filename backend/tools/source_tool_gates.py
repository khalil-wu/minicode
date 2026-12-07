"""Source utility-tool selection shared by registry construction and each step."""
from __future__ import annotations

from typing import Any

from backend.llm.model_request_policy import source_model_request_capabilities


def context_unified_exec_enabled(context: Any) -> bool:
    """Use the issuing step's policy, including for retained nested calls."""
    from backend.tools.toolsets import ACTIVE_TOOLSET_POLICY_METADATA_KEY, ToolsetPolicy

    policy = (getattr(context, "metadata", None) or {}).get(ACTIVE_TOOLSET_POLICY_METADATA_KEY)
    if isinstance(policy, ToolsetPolicy):
        return policy.unified_exec_enabled
    execution = getattr(context, "model_execution", None)
    return execution is None or execution.config.feature_flags.enabled("unified_exec", True)


def context_unified_exec_tty_enabled(context: Any) -> bool:
    """Return whether Feature::UnifiedExecTty permits PTY allocation for this step."""
    from backend.tools.toolsets import ACTIVE_TOOLSET_POLICY_METADATA_KEY, ToolsetPolicy

    policy = (getattr(context, "metadata", None) or {}).get(ACTIVE_TOOLSET_POLICY_METADATA_KEY)
    if isinstance(policy, ToolsetPolicy):
        return policy.unified_exec_tty_enabled
    execution = getattr(context, "model_execution", None)
    return execution is None or execution.config.feature_flags.enabled("unified_exec_tty", True)


def source_execution_tool_denials(config: Any, registry: Any, *, model: str = "",
                                  definition: Any = None) -> set[str]:
    """Apply source model/config gates to every receiving step's tool surface.

    A third-party model with no declaration retains MiniCode's compatibility
    surface. Explicit null patch support and disabled shells remain authoritative.
    """
    supported = source_model_request_capabilities(model or config.llm.model, definition)
    shell_available = config.feature_flags.enabled("shell_tool") and supported.get("shell_type") != "disabled"
    denied = {
        name for name in registry.list_tools()
        if not shell_available and (
            registry.get_tool_spec(name).capability.startswith("shell.") or name == "monitor"
        )
    }
    if not config.feature_flags.enabled("unified_exec", True):
        denied.add("monitor")
        denied.update(name for name in registry.list_tools()
            if getattr(registry.get_tool(name), "requires_unified_exec", False))
    if "apply_patch_tool_type" in supported and supported["apply_patch_tool_type"] is None:
        denied.add("apply_patch")
    return denied


def source_mcp_resource_tool_denials(registry: Any, tool_mode: str) -> set[str]:
    """Match spec_plan.rs:add_mcp_resource_tools for the receiving turn."""
    names = {"list_mcp_resources", "read_mcp_resource", "list_mcp_resource_templates"}
    if tool_mode == "code_mode_only":
        return set()
    for name in names:
        manager = getattr(registry.get_tool(name), "_mcp_manager", None)
        has_servers = getattr(manager, "has_enabled_servers", None)
        if callable(has_servers) and has_servers():
            return set()
    return names


def source_utility_tool_gates(config: Any, *, model: str = "", definition: Any = None,
                              is_subagent: bool = False) -> dict[str, bool]:
    effective = config.config_layer_stack.effective_config() if config.config_layer_stack is not None else {}
    features = effective.get("features", {})
    supported = source_model_request_capabilities(model or config.llm.model, definition).get("experimental_supported_tools", [])
    reminder = config.feature_flags.enabled("current_time_reminder")
    clock = "clock" in supported
    sleep_config = features.get("sleep_tool", {})
    sleep_mode = sleep_config.get("mode", "model_driven") if isinstance(sleep_config, dict) else "model_driven"
    if sleep_mode not in {"model_driven", "always_on"}:
        raise ValueError("features.sleep_tool.mode must be model_driven or always_on")
    reminder_config = features.get("current_time_reminder", {})
    reminder_sleep = reminder_config.get("sleep_tool", False) if isinstance(reminder_config, dict) else False
    tools_cfg = effective.get("tools", {})
    tools_cfg = tools_cfg if isinstance(tools_cfg, dict) else {}
    user_input_cfg = tools_cfg.get("experimental_request_user_input", {})
    user_input_enabled = (
        bool(user_input_cfg.get("enabled", True))
        if isinstance(user_input_cfg, dict)
        else True
    )
    update_plan_cfg = tools_cfg.get("update_plan", {})
    update_plan_enabled = (
        bool(update_plan_cfg.get("enabled", False))
        if isinstance(update_plan_cfg, dict)
        else False
    )
    return {
        "update_plan": update_plan_enabled,
        "request_user_input": user_input_enabled,
        "request_user_input_async": user_input_enabled and not is_subagent and any(name in supported for name in
            ("request_user_input_async", "send_user_message_async")),
        "send_message_to_user_async": not is_subagent and (
            config.feature_flags.enabled("send_message_to_user_async") or "send_message_to_user_async" in supported),
        "clock__curr_time": reminder or clock,
        "clock__sleep": config.feature_flags.enabled("sleep_tool") and (
            sleep_mode == "always_on" or (reminder_sleep if reminder else clock)),
        **{name: config.feature_flags.enabled("goals") for name in ("create_goal", "get_goal", "update_goal")},
    }
