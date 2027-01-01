from __future__ import annotations

from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any
import asyncio

HEARTBEAT_START_TIMEOUT_SECONDS = 30


class SchedulerServiceError(ValueError):
    """User-recoverable scheduler operation failure."""


def scheduled_permission_mode(value: Any, *, reject_unsafe: bool = False) -> str:
    """Scheduled runs may be interactive-confirm or normal auto, never bypass."""
    raw = str(value or "confirm").strip().lower()
    if raw in {"confirm", "auto"}:
        return raw
    if reject_unsafe:
        raise SchedulerServiceError("Scheduled task permission mode must be 'confirm' or 'auto'")
    return "confirm"


@dataclass
class SchedulerOperationResult:
    tasks: list[dict[str, Any]]
    runs: list[dict[str, Any]]


@dataclass
class SchedulerTaskMutationResult(SchedulerOperationResult):
    task: dict[str, Any]


def get_scheduler_from_bootstrap() -> Any:
    from backend.api import _state as api_state

    bootstrap = api_state.bootstrap
    if bootstrap and getattr(bootstrap, "task_scheduler", None):
        return bootstrap.task_scheduler
    from backend.tasks.scheduler import get_global_scheduler

    return get_global_scheduler()


def list_scheduled_tasks(scheduler: Any, *, workspace_root: str | None = None, target_conversation_id: str | None = None) -> SchedulerOperationResult:
    if target_conversation_id is not None and workspace_root is not None:
        from backend.tasks.scheduler import _normalize_workspace_root

        root = _normalize_workspace_root(workspace_root)
        tasks = list(scheduler.list_tasks())
        extra = [task for task in tasks if task["workspace_root"] != root
            and task["kind"] == "heartbeat" and task["conversation_id"] == target_conversation_id]
        visible = [task for task in tasks if task["workspace_root"] == root or task in extra]
        runs = list(scheduler.list_runs(workspace_root=workspace_root))
        for task in extra:
            runs.extend(scheduler.list_runs(task_id=task["id"], workspace_root=task["workspace_root"]))
        runs.sort(key=lambda run: run["started_at"] or run["scheduled_at"], reverse=True)
        return SchedulerOperationResult(visible, _attach_run_conversation_state(runs[:100]))
    return SchedulerOperationResult(
        tasks=list(scheduler.list_tasks(workspace_root=workspace_root)),
        runs=_attach_run_conversation_state(list(scheduler.list_runs(workspace_root=workspace_root))),
    )


def _attach_run_conversation_state(runs: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Archived chats and legacy read cursors remain owned by the repository."""
    if not runs:
        return runs
    try:
        from backend.conversations.repository import ConversationRepository

        repository = ConversationRepository()
    except Exception:
        return runs
    summaries: dict[str, Any] = {}
    for run in runs:
        if "read_at" not in run:
            # Distinguish inherited results from an older server where the
            # only available mutation is the thread read cursor.
            run["inherits_chat_read_state"] = True
        conversation_id = str(run.get("conversation_id") or "").strip()
        if not conversation_id:
            continue
        if conversation_id not in summaries:
            try:
                summaries[conversation_id] = repository.get_conversation_summary(conversation_id)
            except Exception:
                summaries[conversation_id] = None
        summary = summaries[conversation_id]
        if summary is None:
            continue
        run["conversation_title"] = str(getattr(summary, "title", "") or "")
        run["conversation_archived"] = bool(getattr(summary, "archived", False))
        run["conversation_unread"] = bool(getattr(summary, "has_unread_turn", False))
        run["conversation_read_state"] = dict(getattr(summary, "read_state", None) or {})
        run["conversation_revision"] = int(getattr(summary, "revision", 0) or 0)
    return runs


def scheduled_unread_counts(scheduler: Any, *, workspace_root: str | None) -> dict[str, Any]:
    # Desktop 49173 early-bootstrap-53: unread counts exclude archived
    # threads. Mark-all also clears their read flags for later unarchive.
    rows = scheduler.unread_run_candidates(workspace_root=workspace_root)
    unread_runs: dict[str, list[str]] = {}
    for row in _attach_run_conversation_state(rows):
        if row.get("conversation_archived") or ("read_at" not in row and not row.get("conversation_unread")):
            continue
        unread_runs.setdefault(row["task_id"], []).append(row["id"])
    # 49173 readAutomationUnreadRunCounts also identifies unread items. This
    # keeps already loaded history pages in sync without re-fetching them all.
    return {"counts": {key: len(ids) for key, ids in unread_runs.items()}, "unread_runs": unread_runs}


def mark_scheduled_runs_read(scheduler: Any, data: dict[str, Any], *, workspace_root: str | None) -> int:
    cutoff = data.get("read_at")
    if type(cutoff) is not int or not 0 < cutoff <= 2**53 - 1:
        raise SchedulerServiceError("read_at must be a positive millisecond timestamp")
    task_id = _task_id_from_payload(data) if "task_id" in data else None
    if "run_id" in data:
        raise SchedulerServiceError("Use set_run_read_state to update an individual result")
    return scheduler.set_runs_read(read_at=cutoff, task_id=task_id, workspace_root=workspace_root)


def set_scheduled_run_read_state(scheduler: Any, data: dict[str, Any], *, workspace_root: str | None) -> int:
    is_read = data.get("is_read")
    if not isinstance(is_read, bool):
        raise SchedulerServiceError("is_read must be a boolean")
    return scheduler.set_runs_read(
        task_id=_task_id_from_payload(data), run_id=_required_field(data.get("run_id"), "Run ID is required"),
        read_at=int(datetime.now(UTC).timestamp() * 1000) if is_read else None, workspace_root=workspace_root,
    )


def _task_configuration(data: dict[str, Any], *, default_timezone: str = "UTC") -> dict[str, Any]:
    from backend.tasks.scheduler import is_rrule_schedule, is_valid_timezone, next_run_after, validate_schedule

    name = _required_field(data.get("name"), "Task name is required")
    prompt = str(data.get("prompt") or "")
    if not prompt.strip():
        raise SchedulerServiceError("Task prompt is required")
    schedule = _required_field(data.get("schedule"), "Task schedule is required")
    permission_mode = scheduled_permission_mode(data.get("permission_mode"), reject_unsafe=True)
    raw_timezone = data.get("timezone") if "timezone" in data else None
    timezone = str(default_timezone or "").strip() if raw_timezone is None else str(raw_timezone).strip()
    isolation = str(data.get("isolation") or "worktree").strip().lower()
    if timezone and not is_valid_timezone(timezone):
        raise SchedulerServiceError(f"Unknown timezone '{timezone}'")
    try:
        validate_schedule(schedule, timezone=timezone, dtstart=datetime.now(UTC))
    except ValueError as exc:
        raise SchedulerServiceError(str(exc)) from exc
    if not is_rrule_schedule(schedule) and next_run_after(schedule, datetime.now(UTC), timezone=timezone) is None:
        raise SchedulerServiceError("Task schedule must be a valid 5-field cron expression")
    if isolation not in {"worktree", "workspace"}:
        raise SchedulerServiceError("Task isolation must be 'worktree' or 'workspace'")
    configuration = dict(name=name, prompt=prompt, schedule=schedule, permission_mode=permission_mode,
                         conversation_id=str(data.get("conversation_id") or "").strip(), timezone=timezone, isolation=isolation)
    if "kind" in data:
        if data["kind"] not in {"cron", "heartbeat"}:
            raise SchedulerServiceError("Scheduled task kind must be 'cron' or 'heartbeat'")
        if data["kind"] == "heartbeat" and not configuration["conversation_id"]:
            raise SchedulerServiceError("A heartbeat requires its target conversation")
        configuration["kind"] = data["kind"]
    if "notification_policy" in data:
        if data["notification_policy"] not in {None, "failed_runs_only"}:
            raise SchedulerServiceError("Unknown scheduled task notification policy")
        configuration["notification_policy"] = data["notification_policy"]
    if "auto_archive" in data:
        if not isinstance(data["auto_archive"], bool):
            raise SchedulerServiceError("Scheduled task auto_archive must be a boolean")
        configuration["auto_archive"] = data["auto_archive"]
    for key in ("execution_workspace_root", "projectless_base", "provider", "model", "reasoning_effort"):
        if key in data:
            configuration[key] = data[key]
    return configuration


def add_scheduled_task(scheduler: Any, data: dict[str, Any], *, workspace_root: str | None) -> SchedulerTaskMutationResult:
    configuration = _task_configuration(data)
    # ``None`` is reserved for embedded/legacy API callers that do not expose
    # a workspace accessor. A real WebSocket session passes an empty string
    # when no folder is open and is rejected below.
    if workspace_root == "" and not (
        data.get("scheduler_scope") == "global"
        and (
            configuration.get("execution_workspace_root") == ""
            or bool(configuration.get("projectless_base"))
            or configuration.get("kind") == "heartbeat"
        )
    ):
        raise SchedulerServiceError("Open a workspace before creating a scheduled task")
    try:
        task = scheduler.add_task(
            **configuration,
            workspace_root=workspace_root or "",
        )
    except (ValueError, RuntimeError) as exc:
        raise SchedulerServiceError(str(exc)) from exc
    snapshot = list_scheduled_tasks(scheduler, workspace_root=workspace_root)
    record = next((item for item in snapshot.tasks if item["id"] == task.id), task.to_dict())
    return SchedulerTaskMutationResult(snapshot.tasks, snapshot.runs, record)


def update_scheduled_task(scheduler: Any, data: dict[str, Any], *, workspace_root: str | None) -> SchedulerTaskMutationResult:
    task_id = _task_id_from_payload(data)
    existing_task = next(
        (task for task in scheduler.list_tasks(workspace_root=workspace_root) if task.get("id") == task_id),
        None,
    )
    default_timezone = (
        str(existing_task.get("timezone") or "").strip()
        if existing_task is not None
        else "UTC"
    )
    configuration = _task_configuration(data, default_timezone=default_timezone)
    try:
        updated = scheduler.update_task(task_id, workspace_root=workspace_root, **configuration)
    except ValueError as exc:
        raise SchedulerServiceError(str(exc)) from exc
    if not updated:
        raise SchedulerServiceError(f"Task '{task_id}' not found")
    snapshot = list_scheduled_tasks(scheduler, workspace_root=workspace_root)
    task = next(task for task in snapshot.tasks if task["id"] == task_id)
    return SchedulerTaskMutationResult(snapshot.tasks, snapshot.runs, task)


def scheduled_run_history(scheduler: Any, data: dict[str, Any], *, workspace_root: str | None) -> dict[str, Any]:
    offset = data.get("offset", 0)
    limit = data.get("limit", 50)
    task_id = str(data.get("task_id") or "") or None
    # Desktop 49173 U4R8.E requests the most recent 200 for a selected task.
    maximum = 200 if task_id else 100
    if (isinstance(offset, bool) or not isinstance(offset, int)
            or isinstance(limit, bool) or not isinstance(limit, int)
            or offset < 0 or not 1 <= limit <= maximum):
        raise SchedulerServiceError(f"History offset must be non-negative and page size must be between 1 and {maximum}")
    rows = scheduler.list_runs(task_id=task_id,
                               workspace_root=workspace_root, offset=offset, limit=limit + 1)
    page = rows[:limit]
    return {"runs": _attach_run_conversation_state(page), "has_more": len(rows) > limit,
            "next_offset": offset + min(len(rows), limit)}


def remove_scheduled_task(scheduler: Any, data: dict[str, Any], *, workspace_root: str | None = None) -> SchedulerOperationResult:
    task_id = _task_id_from_payload(data)
    if not scheduler.remove_task(task_id, workspace_root=workspace_root):
        raise SchedulerServiceError(f"Task '{task_id}' not found")
    return list_scheduled_tasks(scheduler, workspace_root=workspace_root)


def toggle_scheduled_task(scheduler: Any, data: dict[str, Any], *, workspace_root: str | None = None) -> SchedulerTaskMutationResult:
    task_id = _task_id_from_payload(data)
    enabled = data.get("enabled", True)
    if not isinstance(enabled, bool):
        raise SchedulerServiceError("Task enabled must be a boolean")
    try:
        toggled = scheduler.toggle_task(task_id, enabled, workspace_root=workspace_root)
    except ValueError as exc:
        raise SchedulerServiceError(str(exc)) from exc
    if not toggled:
        raise SchedulerServiceError(f"Task '{task_id}' not found")
    snapshot = list_scheduled_tasks(scheduler, workspace_root=workspace_root)
    task = next(task for task in snapshot.tasks if task["id"] == task_id)
    return SchedulerTaskMutationResult(snapshot.tasks, snapshot.runs, task)


async def run_scheduled_task_now(scheduler: Any, data: dict[str, Any], *, workspace_root: str | None = None) -> SchedulerOperationResult:
    task_id = _task_id_from_payload(data)
    try:
        run = scheduler.run_now(task_id, workspace_root=workspace_root)
    except ValueError as exc:
        raise SchedulerServiceError(str(exc)) from exc
    if run is None:
        raise SchedulerServiceError(f"Task '{task_id}' not found")
    if scheduler._tasks[run.task_id].kind == "heartbeat":
        await _wait_for_heartbeat_start(run)
    return list_scheduled_tasks(scheduler, workspace_root=workspace_root)


async def retry_scheduled_task_run(scheduler: Any, data: dict[str, Any], *, workspace_root: str | None = None) -> SchedulerOperationResult:
    run_id = _required_field(data.get("run_id") or data.get("id"), "Run ID is required")
    try:
        run = scheduler.retry_run(run_id, workspace_root=workspace_root)
    except ValueError as exc:
        raise SchedulerServiceError(str(exc)) from exc
    if run is None:
        raise SchedulerServiceError(f"Scheduled run '{run_id}' not found")
    if scheduler._tasks[run.task_id].kind == "heartbeat":
        await _wait_for_heartbeat_start(run)
    return list_scheduled_tasks(scheduler, workspace_root=workspace_root)


async def _wait_for_heartbeat_start(run: Any) -> None:
    try:
        receipt = await asyncio.wait_for(asyncio.shield(run.start_receipt), HEARTBEAT_START_TIMEOUT_SECONDS)
    except TimeoutError as exc:
        raise SchedulerServiceError("Timed out waiting for heartbeat automation to start.") from exc
    if receipt["status"] == "not_started":
        raise SchedulerServiceError(receipt["error"])


def cancel_scheduled_task_run(scheduler: Any, data: dict[str, Any], *, workspace_root: str | None = None) -> SchedulerOperationResult:
    run_id = _required_field(data.get("run_id") or data.get("id"), "Run ID is required")
    if not scheduler.cancel_run(run_id, workspace_root=workspace_root):
        raise SchedulerServiceError(f"Scheduled run '{run_id}' is not running")
    return list_scheduled_tasks(scheduler, workspace_root=workspace_root)


def _task_id_from_payload(data: dict[str, Any]) -> str:
    return _required_field(data.get("task_id") or data.get("id"), "Task ID is required")


def _required_field(value: Any, message: str) -> str:
    text = str(value or "").strip()
    if not text:
        raise SchedulerServiceError(message)
    return text
