"""Cron tools — create, list, and delete scheduled jobs.

Thin wrapper over the existing TaskScheduler (backend/tasks/scheduler.py).
schedule_cron returns a job ID; schedule_cron_delete cancels a job by that ID.
"""
from __future__ import annotations

from datetime import datetime
from typing import Any

from backend.async_cleanup import to_thread_cancel_safe
from backend.permissions.context import ToolExecutionContext
from backend.tools.base import BaseTool, PermissionLevel, ToolResult, ToolSchema


def _is_remote_executor_context(context: ToolExecutionContext | None) -> bool:
    if context is None:
        return False
    turn_env = getattr(context, "turn_environment", None)
    if turn_env is not None and bool(getattr(turn_env, "is_remote", False)):
        return True
    workspace_root = str(getattr(context, "workspace_root", "") or "").strip()
    if workspace_root.startswith("file://") and turn_env is not None:
        return bool(getattr(turn_env, "is_remote", False))
    return False


class _SchedulerTool(BaseTool):
    def is_capability_available(self, context=None) -> bool:
        from backend.tasks.scheduler import get_running_scheduler

        return get_running_scheduler() is not None

    @staticmethod
    def _scheduler():
        from backend.tasks.scheduler import get_running_scheduler

        scheduler = get_running_scheduler()
        if scheduler is None:
            raise RuntimeError("This host has no running scheduler. Open the application to manage scheduled tasks.")
        return scheduler


class ScheduleCronTool(_SchedulerTool):
    """Register a recurring prompt task on a Cron or RFC 5545 schedule."""

    name = "schedule_cron"
    result_kind = "status"
    activity_kind = "genericTool"
    display_label = "Schedule task"
    mutates_workspace = False
    mutates_external_state = True
    read_only = False
    permission = PermissionLevel.CONFIRM
    description = (
        "Schedule a recurring background task using a 5-field Cron expression or an RFC 5545 RRULE. "
        "The task fires the given prompt at that schedule, e.g. '0 9 * * 1-5' for weekday mornings or "
        "'RRULE:FREQ=MINUTELY;INTERVAL=30' for every 30 minutes. Full DTSTART/TZID text is preserved; "
        "a rule without an explicit start uses the task's stable creation minute in the local timezone. "
        "Use for periodic checks/devops. Returns a job ID you can pass to schedule_cron_delete. "
        "Tasks scheduled here expire after 7 days; tell the user so they can recreate it from "
        "the scheduler if it should keep running."
    )

    def get_schema(self) -> ToolSchema:
        return ToolSchema(
            name=self.name,
            description=self.description,
            parameters={
                "type": "object",
                "properties": {
                    "name": {"type": "string", "description": "Short task name."},
                    "prompt": {"type": "string", "description": "Prompt to run on each fire."},
                    "cron": {"type": "string", "description": "5-field Cron or original RFC 5545 RRULE/DTSTART text, e.g. '0 9 * * 1-5' or 'RRULE:FREQ=MINUTELY;INTERVAL=30'."},
                },
                "required": ["name", "prompt", "cron"],
            },
        )

    async def execute(self, args: dict[str, Any], context: ToolExecutionContext | None = None) -> ToolResult:
        from backend.agent.side_conversation import is_side_chat_context

        if _is_remote_executor_context(context):
            return self._error_result(
                "Scheduled tasks are only supported for local workspaces and cannot be registered for a remote executor."
            )
        if is_side_chat_context(context):
            return self._error_result(
                "Scheduled updates cannot be created in a side conversation. Open the main chat or start a new chat to schedule recurring tasks."
            )
        name = str(args.get("name") or "").strip()
        prompt = str(args.get("prompt") or "").strip()
        cron = str(args.get("cron") or "").strip()
        if not name or not prompt or not cron:
            return self._error_result("name, prompt, and cron are all required")
        permission_mode = "confirm"

        try:
            from backend.tasks.scheduler import validate_schedule

            validate_schedule(cron, timezone="", dtstart=datetime.now().astimezone())
            scheduler = self._scheduler()
            workspace_root = str(getattr(context, "workspace_root", "") or "") if context else ""
            if not workspace_root:
                return self._error_result("Open a workspace before scheduling a recurring task")
            task = await to_thread_cancel_safe(
                scheduler.add_task,
                name=name,
                prompt=prompt,
                schedule=cron,
                permission_mode=permission_mode,
                workspace_root=workspace_root,
                conversation_id=str(getattr(context, "conversation_id", "") or ""),
                auto_expire=True,
            )
        except Exception as exc:
            return self._error_result(f"Failed to schedule task: {exc}")

        return self._success_result(
            content=(
                f"Scheduled '{name}' on '{cron}' (mode={permission_mode}).\n"
                f"Job ID: {task.id}\n"
                "This task expires automatically after 7 days."
            ),
            display_summary=f"Scheduled {name}",
        )


class ScheduleCronListTool(_SchedulerTool):
    """List scheduled cron jobs (cc: CronList)."""

    name = "schedule_cron_list"
    result_kind = "status"
    activity_kind = "genericTool"
    display_label = "List scheduled tasks"
    mutates_workspace = False
    read_only = True
    permission = PermissionLevel.AUTO
    description = "List all Cron and RFC 5545 jobs scheduled via schedule_cron for the active workspace."

    def get_schema(self) -> ToolSchema:
        return ToolSchema(
            name=self.name,
            description=self.description,
            parameters={"type": "object", "properties": {}, "required": []},
        )

    async def execute(self, args: dict[str, Any], context: ToolExecutionContext | None = None) -> ToolResult:
        if _is_remote_executor_context(context):
            return self._error_result(
                "Scheduled tasks are only supported for local workspaces and cannot be listed for a remote executor."
            )
        try:
            scheduler = self._scheduler()
            workspace_root = str(getattr(context, "workspace_root", "") or "") if context else ""
            if not workspace_root:
                return self._error_result("Open a workspace before listing recurring tasks")
            rows = await to_thread_cancel_safe(scheduler.list_tasks, workspace_root=workspace_root)
        except Exception as exc:
            return self._error_result(f"Failed to list scheduled tasks: {exc}")

        if not rows:
            return self._success_result(
                content="No scheduled jobs found for this workspace.",
                display_summary="No jobs",
            )

        lines = []
        for row in rows:
            status = "enabled" if row.get("enabled", True) else "disabled"
            next_run = row.get("next_run_at") or "n/a"
            lines.append(
                f"- {row.get('id')}: name={row.get('name')!r} schedule={row.get('schedule')!r} "
                f"status={status} next_run={next_run}"
            )
        return self._success_result(
            content="\n".join(lines),
            display_summary=f"{len(rows)} scheduled job(s)",
        )


class ScheduleCronDeleteTool(_SchedulerTool):
    """Cancel a scheduled cron job by ID (cc: CronDelete)."""

    name = "schedule_cron_delete"
    result_kind = "status"
    activity_kind = "genericTool"
    display_label = "Delete scheduled task"
    mutates_workspace = False
    mutates_external_state = True
    read_only = False
    permission = PermissionLevel.CONFIRM
    description = (
        "Cancel a cron job previously scheduled with schedule_cron. "
        "Takes the job ID returned by schedule_cron; use schedule_cron_list to look one up."
    )

    def get_schema(self) -> ToolSchema:
        return ToolSchema(
            name=self.name,
            description=self.description,
            parameters={
                "type": "object",
                "properties": {
                    "job_id": {
                        "type": "string",
                        "description": "Job ID returned by schedule_cron.",
                    },
                },
                "required": ["job_id"],
            },
        )

    async def execute(self, args: dict[str, Any], context: ToolExecutionContext | None = None) -> ToolResult:
        from backend.agent.side_conversation import is_side_chat_context

        if _is_remote_executor_context(context):
            return self._error_result(
                "Scheduled tasks are only supported for local workspaces and cannot be deleted for a remote executor."
            )
        if is_side_chat_context(context):
            return self._error_result(
                "Scheduled updates cannot be modified in a side conversation. Open the main chat to manage scheduled tasks."
            )
        job_id = str(args.get("job_id") or "").strip()
        if not job_id:
            return self._error_result("job_id is required")

        try:
            scheduler = self._scheduler()
            workspace_root = str(getattr(context, "workspace_root", "") or "") if context else ""
            if not workspace_root:
                return self._error_result("Open a workspace before deleting recurring tasks")
            removed = await to_thread_cancel_safe(scheduler.remove_task, job_id, workspace_root=workspace_root)
        except Exception as exc:
            return self._error_result(f"Failed to delete job '{job_id}': {exc}")

        if not removed:
            return self._error_result(
                f"Job '{job_id}' not found. Use schedule_cron_list to see scheduled jobs."
            )
        return self._success_result(
            content=f"Cancelled scheduled job '{job_id}'.",
            display_summary=f"Cancelled {job_id}",
        )
