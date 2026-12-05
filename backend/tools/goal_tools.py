from __future__ import annotations

import json
import logging
from pathlib import Path
from typing import Any

from backend.services.conversation_goal_service import build_goal_updated_payload
from backend.services.goal_runtime import GoalTurnAccounting, goal_response, new_goal
from backend.conversations.models import utc_now_iso
from backend.tools.base import BaseTool, PermissionLevel, ToolResult, ToolSchema
from backend.tools.contracts import ToolSpec

logger = logging.getLogger(__name__)

GOAL_OBJECTIVE_CONTEXT = "goal_objective"
COMPLETION_BUDGET_REPORT_TEXT = (
    "Goal achieved. Report final usage from this tool result's structured goal fields. "
    "If `goal.tokenBudget` is present, include token usage from `goal.tokensUsed` and `goal.tokenBudget`. "
    "If `goal.timeUsedSeconds` is greater than 0, summarize elapsed time in a concise, human-friendly form appropriate to the response language."
)


def _resolve_max_goal_token_budget(config: Any) -> int | None:
    stack = getattr(config, "config_layer_stack", None) if config is not None else None
    effective = stack.effective_config() if stack is not None else {}
    goals_cfg = effective.get("goals", {}) if isinstance(effective, dict) else {}
    if not isinstance(goals_cfg, dict):
        return None
    raw = goals_cfg.get("max_goal_token_budget")
    if isinstance(raw, int) and not isinstance(raw, bool):
        return raw
    return None


def _completion_budget_report(goal: dict[str, Any] | None) -> str | None:
    if not goal or goal.get("status") != "complete":
        return None
    token_budget = goal.get("token_budget")
    time_used_seconds = goal.get("time_used_seconds") or 0
    if token_budget is None and time_used_seconds <= 0:
        return None
    return COMPLETION_BUDGET_REPORT_TEXT


def _fill_empty_thread_preview_if_possible(repository: Any, conversation_id: str, objective: str) -> None:
    try:
        current = repository.get_conversation_summary(conversation_id)
        if current is None:
            return
        title = str(getattr(current, "title", "") or "").strip()
        if title and title != "New chat":
            return
        preview = " ".join(str(objective or "").split())[:120].strip()
        if not preview:
            return
        rename = getattr(repository, "rename_conversation", None)
        if callable(rename):
            rename(conversation_id, preview)
    except Exception:
        logger.warning(
            "failed to set empty thread preview from goal objective for %s",
            conversation_id,
            exc_info=True,
        )


class GoalTool(BaseTool):
    names = frozenset({"get_goal", "create_goal", "update_goal"})
    should_defer = False
    permission = PermissionLevel.AUTO
    read_only = False
    mutates_workspace = False
    idempotent = False
    result_kind = "status"
    # Goal handlers publish goal.updated, not ordinary tool UI items. Their
    # model outputs and failures remain in the execution journal.
    projection_visibility = "debug"
    projection_failure_visibility = "debug"

    def __init__(self, name, config):
        self.name = name
        self.config = config
        self.read_only = name == "get_goal"
        self.max_budget = _resolve_max_goal_token_budget(config)
        self.description = {
            "get_goal": "Get the current goal for this thread, including status, budgets, token and elapsed-time usage, and remaining token budget.",
            "create_goal": "Create a goal only when explicitly requested by the user or system/developer instructions; do not infer goals from ordinary tasks. Set token_budget only when an explicit token budget is requested. Fails if an unfinished goal exists; use update_goal only for status.",
            "update_goal": Path(__file__).with_name("goal_update_instructions.txt").read_text(encoding="utf-8"),
        }[name]

    def is_concurrency_safe(self, args=None):
        # Match codex-rs/ext/goal/src/tool.rs: get_goal is read-only and supports
        # parallel tool calls; create_goal and update_goal serialize mutations.
        return self.name == "get_goal"

    def get_spec(self):
        required = {"create_goal": ("objective",), "update_goal": ("status",)}.get(self.name, ())
        return ToolSpec(name=self.name, capability="agent.goal", toolset="core", exposure="core", required_args=required)

    def get_schema(self):
        properties = {"create_goal": {"objective": {"type": "string", "minLength": 1, "maxLength": 4000},
            "token_budget": {"type": "integer", "minimum": 1}},
            "update_goal": {"status": {"type": "string", "enum": ["complete", "blocked", "paused"]}}}.get(self.name, {})
        return ToolSchema(name=self.name, description=self.description, parameters={"type": "object", "properties": properties,
            "required": list(self.get_spec().required_args), "additionalProperties": False})

    async def execute(self, args, context=None):
        config = context.model_execution.config if context is not None and context.model_execution is not None else self.config
        if not config.feature_flags.enabled("goals"):
            return self._error_result("goals feature is disabled")
        owner = context.run_context if context is not None else None
        if owner is None or owner.conversation_repository is None or not context.conversation_id:
            return self._error_result("Goal tools require a persistent conversation")
        if owner.goal_accounting is None:
            owner.goal_accounting = GoalTurnAccounting(owner.conversation_repository, context.conversation_id,
                wall_clock=owner.environment_thread_runtime.goal_wall_clock)
        accounting = owner.goal_accounting
        repository = owner.conversation_repository
        max_budget = _resolve_max_goal_token_budget(config)
        if self.name == "create_goal":
            objective = str(args.get("objective") or "").strip()
            raw_budget = args.get("token_budget")
            budget = max_budget if raw_budget is None else raw_budget
            if not objective:
                return self._error_result("objective must not be blank")
            if max_budget is not None and budget is not None and budget > max_budget:
                return self._error_result(f"token_budget exceeds the configured maximum {max_budget}")
            def create(current):
                if current and current.get("status") != "complete":
                    raise ValueError("An unfinished goal exists; complete it before creating another")
                return new_goal(objective, token_budget=budget)
            try:
                record = repository.mutate_goal(context.conversation_id, create)
            except ValueError as error:
                return self._error_result(str(error))
            if record is None:
                return self._error_result("Conversation not found")
            _fill_empty_thread_preview_if_possible(repository, context.conversation_id, objective)
            accounting.mark_active(record.goal)
            pending_untrusted = getattr(owner, "pending_untrusted_turn_context", None)
            if isinstance(pending_untrusted, list):
                pending_untrusted.append(
                    (str(getattr(context, "turn_id", "") or ""), GOAL_OBJECTIVE_CONTEXT, objective)
                )
        elif self.name == "update_goal":
            try:
                existing_record = repository.get_conversation_summary(context.conversation_id)
            except ValueError as error:
                return self._error_result(str(error))
            if existing_record is None:
                return self._error_result("Conversation not found")
            if not existing_record.goal:
                return self._error_result("No goal exists for this conversation")
            accounting.account(mode="active_or_complete" if args["status"] == "complete" else "active_or_stopped",
                clear_budget_limited=True)
            def update(current):
                if not current:
                    raise ValueError("No goal exists for this conversation")
                status = args["status"]
                if current["status"] == "budget_limited" and status in {"paused", "blocked"}:
                    status = "budget_limited"
                current.update(status=status, updated_at=utc_now_iso(), _continuation_pending=False)
                return current
            try:
                record = repository.mutate_goal(context.conversation_id, update)
            except ValueError as error:
                return self._error_result(str(error))
            if record is None:
                return self._error_result("Conversation not found")
            accounting.clear_active()
        else:
            try:
                record = repository.get_conversation(context.conversation_id)
            except ValueError as error:
                return self._error_result(str(error))
            if record is None:
                return self._error_result("Conversation not found")
        if context.emit_event is not None and self.name != "get_goal":
            await context.emit_event("goal.updated", {key: value for key, value in build_goal_updated_payload(
                conversation_id=context.conversation_id, goal=record.goal, source=self.name, revision=record.revision).items() if key != "type"})
        response = goal_response(record.goal, context.conversation_id)
        if self.name == "update_goal":
            report = _completion_budget_report(record.goal)
            if report is not None:
                response["completion_budget_report"] = report
        return ToolResult(content=json.dumps(response), result_kind="status")
