"""Captured TurnContext checkpoints, independent of rendered WorldState context."""
from __future__ import annotations

from copy import deepcopy
from pathlib import Path
from typing import Any

from backend.permissions.environment_scope import executor_permission_profile
from backend.permissions.prompt import approval_reviewer_for_context
from backend.sandbox import sandbox_policy_for_permission_context
from backend.workspace.executor_paths import ExecutorPath


def capture_turn_context_item(context, state) -> dict[str, Any] | None:
    # Prompt previews have no receiving provider step to checkpoint.
    if context is None or context.model_execution is None:
        return None
    run = context.run_context
    if run is not None and run.captured_turn_context_item is not None:
        item = deepcopy(run.captured_turn_context_item)
    else:
        item = _capture_initial_turn_context(context, state)
        if run is not None:
            run.captured_turn_context_item = deepcopy(item)
    thread = run.environment_thread_runtime if run is not None else None
    realtime = thread.realtime_runtime if thread is not None else None
    # StepContext carries a realtime snapshot while retaining the initial
    # TurnContext's model, settings and executor permissions.
    item["realtime_active"] = realtime.active if realtime is not None else False
    return item


def _capture_initial_turn_context(context, state) -> dict[str, Any]:
    execution = context.model_execution
    run = context.run_context
    environments = run.initial_turn_environments if run is not None else None
    primary = environments.primary() if environments is not None else None
    if primary is not None:
        profile = primary.config.permission_profile
    elif context.sandbox_policy is not None:
        profile = context.sandbox_policy.permission_profile
    else:
        config_stack = getattr(getattr(execution, "config", None), "config_layer_stack", None)
        profile = sandbox_policy_for_permission_context(
            context.workspace_root or Path.cwd(),
            context.permission,
            config_stack=config_stack,
        ).permission_profile
    cwd = (ExecutorPath.parse(primary.selection.cwd, platform_os=primary.peer_info.get("platformOs")).native
        if primary is not None else str(context.workspace_root))
    effort = execution.thinking_level if execution.thinking_level not in {"", "off"} else None
    item = {
        "turn_id": context.turn_id,
        "cwd": cwd,
        "approval_policy": context.permission.approval_policy_value(),
        "approvals_reviewer": approval_reviewer_for_context(context),
        "permission_profile": executor_permission_profile(profile),
        "model": execution.model,
        "collaboration_mode": {
            "mode": "plan" if state.prompt_context.get("collaboration_mode") == "plan" else "default",
            "settings": {
                "model": execution.model,
                "reasoning_effort": effort,
                "developer_instructions": state.prompt_context.get("collaboration_mode_developer_instructions"),
            },
        },
        "summary": "none",
    }
    if state.prompt_context.get("record_collaboration_mode") is False:
        item.pop("collaboration_mode")
    if execution.model_info is not None and execution.model_info.comp_hash is not None:
        item["comp_hash"] = execution.model_info.comp_hash
    if effort is not None:
        item["effort"] = effort
    if run is not None and run.multi_agent_version:
        item["multi_agent_version"] = run.multi_agent_version
    return item


def rewind_turn_context_items(items: list[dict[str, Any]], history_end: int) -> tuple[list[dict[str, Any]], dict[str, Any] | None]:
    """Keep context-only checkpoints without counting them as user turns."""
    retained = deepcopy([item for item in items if item["history_end"] <= history_end])
    reference = deepcopy(retained[-1]["context"]) if retained else None
    return retained, reference


def rebase_turn_context_items(items: list[dict[str, Any]], removed_prefix: int) -> list[dict[str, Any]]:
    """A bounded resume snapshot still retains its captured prefix baseline."""
    preceding = [item for item in items if item["history_end"] <= removed_prefix]
    retained = [{"history_end": 0, "context": deepcopy(preceding[-1]["context"])}] if preceding else []
    retained.extend({"history_end": item["history_end"] - removed_prefix, "context": deepcopy(item["context"])}
        for item in items if item["history_end"] > removed_prefix)
    return retained
