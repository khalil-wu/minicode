"""Cron and RFC 5545 scheduled task runner.

Stores task definitions in `.minicode/scheduled_tasks.json` and fires them
on schedule by creating new agent sessions with the configured prompt.
"""

from __future__ import annotations

import asyncio
import inspect
import json
import logging
import re
import time
import uuid
from collections import Counter
from collections.abc import Iterator
from dataclasses import asdict, dataclass, field, replace
from datetime import UTC, date, datetime, timedelta
from functools import wraps
from pathlib import Path
from threading import RLock
from typing import TYPE_CHECKING, Any, Awaitable, Callable, Coroutine
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError
from dateutil.rrule import rrulestr
from tzlocal import get_localzone

from backend.async_cleanup import cancel_and_drain, cancel_and_drain_receipt, to_thread_cancel_safe
from backend.atomic_io import atomic_write_text
from backend.config import STATE_ROOT

if TYPE_CHECKING:
    from backend.conversations.models import ConversationSummary
    from backend.conversations.repository import ConversationRepository

logger = logging.getLogger(__name__)

SCHEDULE_FILE = STATE_ROOT / ".minicode" / "scheduled_tasks.json"
SCHEDULE_REGISTRY_FILE = STATE_ROOT / ".minicode" / "scheduled_task_projects.json"
PROJECT_SCHEDULE_RELATIVE_PATH = Path(".minicode") / "scheduled_tasks.json"


def _normalize_workspace_root(value: str | None) -> str:
    """Return a stable workspace key without requiring the folder to exist."""

    text = str(value or "").strip()
    if not text:
        return ""
    try:
        return str(Path(text).expanduser().resolve(strict=False))
    except OSError:
        return str(Path(text).expanduser())


def _project_schedule_file(workspace_root: str) -> Path:
    return Path(workspace_root) / PROJECT_SCHEDULE_RELATIVE_PATH


def _registry_file() -> Path:
    # Deriving this from SCHEDULE_FILE keeps existing tests and embedders that
    # monkeypatch the legacy store fully isolated.
    return SCHEDULE_FILE.with_name(SCHEDULE_REGISTRY_FILE.name)


# cc cron contract (CronCreateTool.ts / cronTasks.ts): at most 50 jobs,
# recurring tasks auto-expire after 7 days, one-shot jobs auto-delete after
# their first fire.
MAX_SCHEDULED_JOBS = 50
SCHEDULED_TASK_MAX_AGE_SECONDS = 7 * 24 * 60 * 60


@dataclass
class ScheduledTask:
    id: str = field(default_factory=lambda: uuid.uuid4().hex[:12])
    name: str = ""
    prompt: str = ""
    schedule: str = "0 * * * *"  # Five-field Cron or the original RFC 5545 RRULE/DTSTART text.
    permission_mode: str = "confirm"
    # cc schedules cron in the process-local timezone by default (cron.ts).
    timezone: str = ""
    isolation: str = "worktree"
    # cc recurring flag: false = fire once at the next match, then auto-delete.
    recurring: bool = True
    # Recurring schedules created by the agent expire after
    # SCHEDULED_TASK_MAX_AGE_SECONDS so a model cannot leave work firing
    # indefinitely. Schedules the user creates persist until deleted.
    auto_expire: bool = False
    deleted_at: str | None = None
    # Scheduled work is deliberately bound to one workspace.  Keeping the
    # binding on the task makes the process-wide scheduler safe when a user
    # switches projects between two ticks.
    workspace_root: str = ""
    execution_workspace_root: str | None = None
    projectless_base: str | None = None
    provider: str | None = None
    model: str | None = None
    reasoning_effort: str | None = None
    conversation_id: str = ""
    kind: str = "cron"
    notification_policy: str | None = None
    auto_archive: bool = False
    enabled: bool = True
    created_at: str = field(default_factory=lambda: datetime.now(UTC).isoformat())
    last_run_at: str | None = None
    next_run_at: str | None = None
    last_run_id: str | None = None
    last_run_status: str | None = None
    last_error: str | None = None
    # A consumed one-shot also has deleted_at, but still owns a retry.
    deleted_by_archive: bool = False
    # Desktop 49173, scheduled table updated_at_desc. Runtime bookkeeping
    # (next run, status and failures) must not reorder user edits.
    updated_at: str = ""

    def __post_init__(self) -> None:
        # Old stores have no update timestamp. Loading must not count as an edit.
        if not self.updated_at:
            self.updated_at = self.created_at

    def to_dict(self) -> dict[str, Any]:
        values = asdict(self)
        if not self.deleted_by_archive:
            del values["deleted_by_archive"]
        return values

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> "ScheduledTask":
        known = {f.name for f in cls.__dataclass_fields__.values()}
        values = {k: v for k, v in data.items() if k in known}
        if "kind" not in data:
            values["kind"] = "heartbeat" if data.get("conversation_id") else "cron"
        # Existing scheduled tasks historically ran in the configured
        # workspace. Preserve that behavior during migration; new tasks opt
        # into the safer Worktree default through ``add_task``.
        if "isolation" not in data:
            values["isolation"] = "workspace"
        return cls(**values)


@dataclass
class ScheduledTaskRun:
    """Durable result for one scheduled task execution."""

    id: str = field(default_factory=lambda: f"schedule_run_{uuid.uuid4().hex[:16]}")
    task_id: str = ""
    turn_trigger: str | None = None
    scheduled_at: str = field(default_factory=lambda: datetime.now(UTC).isoformat())
    started_at: str = ""
    finished_at: str | None = None
    status: str = "pending"
    conversation_id: str = ""
    workspace_root: str = ""
    execution_workspace_root: str = ""
    result_summary: str = ""
    message_id: str = ""
    actual_turn_id: str = ""
    completion_notification: dict[str, Any] | None = None
    error: str = ""
    cleanup_pending: bool = False
    cleanup_reason: str = ""
    cleanup_requested_at: str | None = None
    cleanup_completed_at: str | None = None
    # Desktop 49173 automation_runs.read_at is per result, independent of
    # the thread's read cursor. An old store with no field inherits the chat
    # until the user first changes the result's read state.
    read_at: int | None = None
    inherits_chat_read_state: bool = field(default=False, repr=False, metadata={"runtime": True})
    host_admission_generation: int = field(default=0, repr=False, compare=False, metadata={"runtime": True})
    start_receipt: asyncio.Future[dict[str, Any]] | None = field(default=None, repr=False, compare=False, metadata={"runtime": True})
    scheduler_wait_elapsed: bool = field(default=False, repr=False, compare=False, metadata={"runtime": True})

    def to_dict(self) -> dict[str, Any]:
        row = {name: getattr(self, name) for name, descriptor in self.__dataclass_fields__.items()
            if not descriptor.metadata.get("runtime")}
        if self.inherits_chat_read_state:
            del row["read_at"]
        return row

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> "ScheduledTaskRun":
        known = {f.name for f in cls.__dataclass_fields__.values() if not f.metadata.get("runtime")}
        run = cls(**{k: v for k, v in data.items() if k in known})
        run.inherits_chat_read_state = "read_at" not in data and run.status in _INBOX_RESULTS
        return run


_INBOX_RESULTS = frozenset({"completed", "partial", "failed"})


@dataclass(frozen=True)
class CronFields:
    minutes: set[int]
    hours: set[int]
    doms: set[int]
    months: set[int]
    dows: set[int]


def _parse_cron_field(field_str: str, min_val: int, max_val: int, *, dow: bool = False) -> set[int]:
    """Parse the same bounded 5-field subset used by MiniCode."""
    values: set[int] = set()
    for part in field_str.split(","):
        wildcard = re.fullmatch(r"\*(?:/(\d+))?", part)
        if wildcard:
            step = int(wildcard.group(1) or "1")
            if step < 1:
                raise ValueError("cron step must be positive")
            values.update(range(min_val, max_val + 1, step))
            continue
        ranged = re.fullmatch(r"(\d+)-(\d+)(?:/(\d+))?", part)
        if ranged:
            lo, hi = int(ranged.group(1)), int(ranged.group(2))
            step = int(ranged.group(3) or "1")
            effective_max = 7 if dow else max_val
            if lo < min_val or hi > effective_max or lo > hi or step < 1:
                raise ValueError("cron range is out of bounds")
            values.update(0 if dow and value == 7 else value for value in range(lo, hi + 1, step))
            continue
        if not re.fullmatch(r"\d+", part):
            raise ValueError("unsupported cron field")
        value = int(part)
        if dow and value == 7:
            value = 0
        if value < min_val or value > max_val:
            raise ValueError("cron value is out of bounds")
        values.add(value)
    if not values:
        raise ValueError("empty cron field")
    return values


def _parse_cron_expression(expression: str) -> CronFields | None:
    parts = expression.strip().split()
    if len(parts) != 5:
        return None
    try:
        return CronFields(
            _parse_cron_field(parts[0], 0, 59),
            _parse_cron_field(parts[1], 0, 23),
            _parse_cron_field(parts[2], 1, 31),
            _parse_cron_field(parts[3], 1, 12),
            _parse_cron_field(parts[4], 0, 6, dow=True),
        )
    except (ValueError, IndexError):
        return None


def _cron_date_matches(parts: CronFields, dt: date) -> bool:
    # Python weekday: Mon=0..Sun=6; cron: Sun=0, Mon=1..Sat=6
    cron_dow = (dt.weekday() + 1) % 7
    dom_wild = len(parts.doms) == 31
    dow_wild = len(parts.dows) == 7
    dom_match = dt.day in parts.doms
    dow_match = cron_dow in parts.dows
    day_match = (
        True if dom_wild and dow_wild
        else dow_match if dom_wild
        else dom_match if dow_wild
        else dom_match or dow_match
    )
    return dt.month in parts.months and day_match


def _cron_parts_match(parts: CronFields, dt: datetime) -> bool:
    return dt.minute in parts.minutes and dt.hour in parts.hours and _cron_date_matches(parts, dt)


def _schedule_timezone(name: str | None) -> ZoneInfo | None:
    # Empty means the process-local timezone (cc cron.ts default).
    value = str(name or "").strip()
    if not value:
        # astimezone(None) resolves the local offset at the scheduled instant,
        # including DST, rather than freezing today's offset for future dates.
        return None
    # An unknown timezone is a configuration error and must fail explicitly;
    # silently shifting every fire time to UTC hid the mistake from the user.
    return ZoneInfo(value)


def is_valid_timezone(name: str | None) -> bool:
    value = str(name or "").strip()
    if not value:
        return False
    try:
        ZoneInfo(value)
    except ZoneInfoNotFoundError:
        return False
    return True


def cron_matches(expression: str, dt: datetime, *, timezone: str = "UTC") -> bool:
    """Check if a datetime matches a 5-field cron expression."""
    parts = _parse_cron_expression(expression)
    if not parts:
        return False
    aware = dt if dt.tzinfo is not None else dt.replace(tzinfo=UTC)
    return _cron_parts_match(parts, aware.astimezone(_schedule_timezone(timezone)))


def is_rrule_schedule(expression: str) -> bool:
    return bool(re.search(r"(?:^|\n)(?:RRULE:|DTSTART[;:]|RDATE[;:]|EXRULE:)|(?:^|;)FREQ=", expression, re.I))


def _parse_rrule_schedule(expression: str, anchor: datetime, timezone: str):
    zone = _schedule_timezone(timezone) or get_localzone()
    start = anchor.astimezone(zone).replace(second=0, microsecond=0)
    # An explicit floating DTSTART has floating UNTIL/EXDATE semantics. Query
    # that rule in local wall time, then bind its result to the task's zone.
    floating = bool(re.search(r"(?:^|\n)DTSTART(?:;VALUE=DATE(?:-TIME)?)?:[^\r\nZ]+(?:\r?\n|$)", expression, re.I))
    rule = rrulestr(expression, dtstart=start.replace(tzinfo=None) if floating else start,
        tzids=lambda name: ZoneInfo(name.strip('"')), unfold=True)
    return rule, zone, floating


def validate_schedule(expression: str, *, timezone: str, dtstart: datetime) -> None:
    if is_rrule_schedule(expression):
        _parse_rrule_schedule(expression, dtstart, timezone)
    elif _parse_cron_expression(expression) is None:
        raise ValueError("Task schedule must be a valid 5-field Cron expression or RFC 5545 RRULE")


def next_run_after(
    expression: str,
    dt: datetime,
    *,
    timezone: str = "UTC",
    max_days: int = 366,
    dtstart: datetime | None = None,
) -> datetime | None:
    """Evaluate RRULE directly, or find the next minute in the Cron grammar."""
    aware = dt if dt.tzinfo is not None else dt.replace(tzinfo=UTC)
    if is_rrule_schedule(expression):
        rule, zone, floating = _parse_rrule_schedule(expression, dtstart or aware, timezone)
        query = aware.astimezone(zone).replace(tzinfo=None) if floating else aware
        result = rule.after(query, inc=False)
        return (result.replace(tzinfo=zone) if floating else result).astimezone(UTC) if result is not None else None
    if max_days <= 0:
        return None
    parts = _parse_cron_expression(expression)
    if not parts:
        return None
    current = aware.astimezone(UTC).replace(second=0, microsecond=0) + timedelta(minutes=1)
    deadline = current + timedelta(days=max_days)
    zone = _schedule_timezone(timezone)
    while current <= deadline:
        tomorrow = current.replace(hour=0, minute=0) + timedelta(days=1)
        # Python timezone offsets are strictly less than 24 hours, so a UTC
        # day can only contain these three local calendar dates. Keep the
        # original minute-by-minute check for days that can match; it handles
        # skipped and repeated local times without guessing offset transitions.
        ordinal = current.date().toordinal()
        possible_dates = range(max(1, ordinal - 1), min(date.max.toordinal(), ordinal + 1) + 1)
        if any(_cron_date_matches(parts, date.fromordinal(day)) for day in possible_dates):
            while current < tomorrow and current <= deadline:
                if _cron_parts_match(parts, current.astimezone(zone)):
                    return current
                current += timedelta(minutes=1)
        else:
            current = tomorrow
    return None


def _parse_last_run_at(value: str | None) -> datetime | None:
    if not value:
        return None
    try:
        parsed = datetime.fromisoformat(value)
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=UTC)
    return parsed.astimezone(UTC)


def _stored_next_run(task: ScheduledTask) -> datetime | None:
    if task.deleted_at is not None:
        return None
    persisted = _parse_last_run_at(task.next_run_at)
    if persisted is not None:
        return persisted
    anchor = _parse_last_run_at(task.last_run_at) or _parse_last_run_at(task.created_at)
    if anchor is None:
        return None
    return _next_task_run_after(task, anchor)


def _next_task_run_after(task: ScheduledTask, after: datetime) -> datetime | None:
    return next_run_after(task.schedule, after, timezone=task.timezone, dtstart=_parse_last_run_at(task.created_at))


def _task_schedule_exhausted(
    task: ScheduledTask,
    *,
    now: datetime | None = None,
    unusable_ids: set[str] | None = None,
) -> bool:
    if task.deleted_at is not None:
        return True
    if not task.recurring:
        return bool(task.last_run_at)
    try:
        reference = now or datetime.now(UTC)
        if not is_rrule_schedule(task.schedule):
            validate_schedule(task.schedule, timezone=task.timezone, dtstart=reference)
            return False
        if task.enabled and _stored_next_run(task) is not None:
            return False
        return _next_task_run_after(task, reference) is None
    except (ZoneInfoNotFoundError, ValueError):
        if unusable_ids is not None:
            unusable_ids.add(task.id)
        return False


def _missed_schedule_points(task: ScheduledTask, now: datetime) -> list[datetime]:
    """Return at most one durable, coalesced due point.

    MiniCode advances recurring schedules from the time they are actually
    claimed instead of replaying every wall-clock minute missed while the
    process was asleep.  ``next_run_at`` is the durable equivalent here: an
    overdue value fires once on startup, then the scheduler advances it from
    the claim time.
    """
    due_at = _stored_next_run(task)
    if due_at is None:
        return []
    return [due_at] if due_at <= now.astimezone(UTC) else []


# Callback type: async fn(task) that creates a session and runs the prompt
TaskFireCallback = Callable[..., Coroutine[Any, Any, dict[str, Any] | None]]


def _serialized_mutation(method):
    # WS edits run in workers. Serialize the snapshot, write and publication,
    # otherwise an older save can restore an archived definition on restart.
    @wraps(method)
    def locked(self, *args, **kwargs):
        with self._mutation_lock:
            return method(self, *args, **kwargs)
    return locked


class TaskScheduler:
    """Durable schedule claims with the Source 30-second host controller."""

    def __init__(
        self,
        on_fire: TaskFireCallback | None = None,
        on_change: Callable[[], Awaitable[None] | None] | None = None,
    ) -> None:
        self._tasks: dict[str, ScheduledTask] = {}
        self._runs: dict[str, ScheduledTaskRun] = {}
        self._run_tasks: dict[str, asyncio.Task[None]] = {}
        self._on_fire = on_fire
        self._on_change = on_change
        self._loop_task: asyncio.Task[None] | None = None
        self._running = False
        self._last_worktree_cleanup_at = 0.0
        self._heartbeat_gate: Callable[..., str | None] | None = None
        self._heartbeat_target_runs: dict[str, str] = {}
        self._delete_fenced_conversations: Counter[str] = Counter()
        self._mutation_lock = RLock()
        # Structured evidence for the most recent corrupt state-file read and
        # for tasks whose stored schedule could not be recomputed.
        self.last_load_error: dict[str, str] | None = None
        self._unusable_schedule_ids: set[str] = set()
        self._registered_workspace_roots: set[str] = set()
        self._load()
        self._saved_workspace_roots = {
            item.workspace_root for item in (*self._tasks.values(), *self._runs.values())
            if item.workspace_root
        }

    def _load(self) -> None:
        # Older MiniCode builds stored every project's tasks in one process
        # file.  Keep that file as a read-compatible migration source, while
        # current tasks live alongside their workspace in `.minicode`.
        self._load_file(SCHEDULE_FILE)
        registry_file = _registry_file()
        try:
            registry = json.loads(registry_file.read_text(encoding="utf-8")) if registry_file.exists() else {}
            workspace_roots = registry.get("workspace_roots", []) if isinstance(registry, dict) else []
        except (json.JSONDecodeError, OSError) as exc:
            logger.warning("scheduler registry load failed: %s", exc)
            workspace_roots = []
        loaded_roots: set[str] = set()
        for raw_root in workspace_roots:
            workspace_root = _normalize_workspace_root(str(raw_root))
            if not workspace_root:
                continue
            loaded_roots.add(workspace_root)
            self._load_file(_project_schedule_file(workspace_root), workspace_root=workspace_root)
        self._registered_workspace_roots = loaded_roots

    def _load_file(self, path: Path, *, workspace_root: str = "") -> None:
        if not path.exists():
            return
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            if not isinstance(data, dict):
                raise ValueError("scheduler state must be an object")
        except (json.JSONDecodeError, OSError, TypeError, ValueError) as exc:
            # A corrupt state file must not silently masquerade as "no tasks".
            # Quarantine the file so the next _save cannot destroy the only
            # copy, and keep structured evidence on the scheduler.
            self.last_load_error = {
                "path": str(path),
                "reason": type(exc).__name__,
                "detail": str(exc),
            }
            logger.error(
                "Scheduled task state %s is unreadable (%s: %s); quarantining it. "
                "Tasks in this file are preserved but NOT loaded.",
                path,
                type(exc).__name__,
                exc,
            )
            try:
                quarantine = path.with_name(
                    f"{path.name}.corrupt-{datetime.now(UTC).strftime('%Y%m%dT%H%M%S')}"
                )
                path.replace(quarantine)
                self.last_load_error["quarantined_to"] = str(quarantine)
            except OSError as quarantine_exc:
                self.last_load_error["quarantine_error"] = str(quarantine_exc)
                logger.error("Failed to quarantine corrupt scheduler state %s: %s", path, quarantine_exc)
            return
        for raw in data.get("tasks", []):
            if not isinstance(raw, dict):
                continue
            task = ScheduledTask.from_dict(raw)
            task.workspace_root = _normalize_workspace_root(task.workspace_root or workspace_root)
            if workspace_root and task.workspace_root != workspace_root:
                logger.warning("Ignoring task %s with mismatched workspace store", task.id)
                continue
            if task.deleted_at is not None:
                task.next_run_at = None
            elif task.enabled:
                try:
                    # Stored timestamps do not validate the configuration that
                    # produced them. Validate disk-loaded schedules once here.
                    _schedule_timezone(task.timezone)
                    validate_schedule(task.schedule, timezone=task.timezone, dtstart=_parse_last_run_at(task.created_at))
                    next_run = _stored_next_run(task)
                except (ZoneInfoNotFoundError, ValueError) as exc:
                    # A stored task whose schedule can no longer be computed
                    # must be visible evidence, never a silent UTC shift.
                    logger.error(
                        "Task %s has an unusable schedule/timezone (%s); it will not fire until fixed.",
                        task.id,
                        exc,
                    )
                    self._unusable_schedule_ids.add(task.id)
                    task.next_run_at = None
                else:
                    task.next_run_at = next_run.isoformat() if next_run else None
            else:
                task.next_run_at = None
            self._tasks[task.id] = task
        for raw in data.get("runs", []):
            if not isinstance(raw, dict):
                continue
            run = ScheduledTaskRun.from_dict(raw)
            run.workspace_root = _normalize_workspace_root(run.workspace_root or workspace_root)
            if workspace_root and run.workspace_root != workspace_root:
                logger.warning("Ignoring scheduled run %s with mismatched workspace store", run.id)
                continue
            if run.task_id:
                self._runs[run.id] = run

    def _retained_state_snapshot(
        self,
        tasks: dict[str, ScheduledTask] | None = None,
        runs: dict[str, ScheduledTaskRun] | None = None,
    ) -> tuple[list[ScheduledTaskRun], dict[str, list[ScheduledTask]], dict[str, list[ScheduledTaskRun]]]:
        source_runs = self._runs if runs is None else runs
        ordered_runs = sorted(
            source_runs.values(),
            key=lambda run: (run.started_at or run.scheduled_at, run.id),
            reverse=True,
        )
        # History limits must not remove a pending run or its cleanup owner.
        history = [
            run for index, run in enumerate(ordered_runs)
            if index < 500 or run.status in {"pending", "running"} or run.cleanup_pending
        ]
        tasks_by_workspace: dict[str, list[ScheduledTask]] = {}
        runs_by_workspace: dict[str, list[ScheduledTaskRun]] = {}
        source_tasks = self._tasks if tasks is None else tasks
        for task in source_tasks.values():
            root = _normalize_workspace_root(task.workspace_root)
            tasks_by_workspace.setdefault(root, []).append(task)
        for run in history:
            root = _normalize_workspace_root(run.workspace_root)
            runs_by_workspace.setdefault(root, []).append(run)
        return history, tasks_by_workspace, runs_by_workspace

    def _sync_workspace_registry(self, workspace_roots: list[str], *, strict: bool) -> None:
        try:
            atomic_write_text(
                _registry_file(),
                json.dumps({"version": 1, "workspace_roots": workspace_roots}, indent=2),
                encoding="utf-8",
            )
        except OSError as exc:
            if strict:
                raise
            logger.warning("Failed to update scheduled task project registry: %s", exc)
        else:
            root_set = set(workspace_roots)
            self._saved_workspace_roots = root_set
            self._registered_workspace_roots = set(root_set)

    def _commit_workspace_mutation(
        self,
        workspace_root: str,
        *,
        tasks: dict[str, ScheduledTask],
        runs: dict[str, ScheduledTaskRun] | None = None,
        publish: Callable[[], None],
        sync_registry: bool = False,
        notify: bool = True,
    ) -> None:
        # Commit the task's owning store before publishing into live state so
        # persistence failures never leak unpersisted edits into memory.
        root = _normalize_workspace_root(workspace_root)
        _history, tasks_by_workspace, runs_by_workspace = self._retained_state_snapshot(tasks, runs)
        self._write_state_file(
            _project_schedule_file(root) if root else SCHEDULE_FILE,
            tasks_by_workspace.get(root, []),
            runs_by_workspace.get(root, []),
        )
        publish()
        if root and tasks_by_workspace.get(root):
            self._saved_workspace_roots.add(root)
        retained_ids = {run.id for run in runs_by_workspace.get(root, [])}
        self._runs = {
            run_id: run for run_id, run in self._runs.items()
            if _normalize_workspace_root(run.workspace_root) != root or run_id in retained_ids
        }
        if sync_registry or (root and root not in self._registered_workspace_roots):
            workspace_roots = sorted({
                _normalize_workspace_root(item.workspace_root)
                for item in (*self._tasks.values(), *self._runs.values())
                if _normalize_workspace_root(item.workspace_root)
            })
            if set(workspace_roots) != self._registered_workspace_roots:
                self._sync_workspace_registry(workspace_roots, strict=False)
        if notify:
            self._notify_changed()

    @_serialized_mutation
    def _save(self, *, workspace_root: str | None = None) -> None:
        history, tasks_by_workspace, runs_by_workspace = self._retained_state_snapshot()
        for task in self._tasks.values():
            task.workspace_root = _normalize_workspace_root(task.workspace_root)
        for run in history:
            run.workspace_root = _normalize_workspace_root(run.workspace_root)

        if workspace_root is not None:
            # A claim and its cursor have one commit point: their own project
            # file. Registry discovery and other projects cannot undo it.
            root = _normalize_workspace_root(workspace_root)
            self._write_state_file(
                _project_schedule_file(root) if root else SCHEDULE_FILE,
                tasks_by_workspace.get(root, []),
                runs_by_workspace.get(root, []),
            )
            retained_ids = {run.id for run in runs_by_workspace.get(root, [])}
            self._runs = {
                run_id: run for run_id, run in self._runs.items()
                if run.workspace_root != root or run_id in retained_ids
            }
            self._notify_changed()
            return

        # Keep only unbound legacy/embedded tasks in the process-level file.
        self._write_state_file(
            SCHEDULE_FILE,
            tasks_by_workspace.get("", []),
            runs_by_workspace.get("", []),
        )
        workspace_roots = sorted(root for root in set(tasks_by_workspace) | set(runs_by_workspace) if root)
        for root in sorted(set(workspace_roots) | self._saved_workspace_roots):
            self._write_state_file(
                _project_schedule_file(root),
                tasks_by_workspace.get(root, []),
                runs_by_workspace.get(root, []),
            )
        self._sync_workspace_registry(workspace_roots, strict=True)
        self._runs = {run.id: run for run in history}
        self._notify_changed()

    @staticmethod
    def _write_state_file(path: Path, tasks: list[ScheduledTask], runs: list[ScheduledTaskRun]) -> None:
        atomic_write_text(
            path,
            json.dumps(
                {
                    "version": 4,
                    "tasks": [task.to_dict() for task in tasks],
                    "runs": [run.to_dict() for run in runs],
                },
                indent=2,
            ),
            encoding="utf-8",
        )

    def set_on_change(self, callback: Callable[[], Awaitable[None] | None] | None) -> None:
        self._on_change = callback

    def _notify_changed(self) -> None:
        callback = self._on_change
        if callback is None:
            return
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            loop = None
        try:
            # WebSocket edits persist in a worker thread. Hand the notification
            # back to the scheduler's loop before creating the async broadcast.
            if self._loop_task is not None and not self._loop_task.done():
                owner = self._loop_task.get_loop()
                if owner is not loop:
                    owner.call_soon_threadsafe(self._notify_changed)
                    return
            outcome = callback()
            if inspect.isawaitable(outcome):
                if loop is None:
                    close = getattr(outcome, "close", None)
                    if callable(close):
                        close()
                    return
                loop.create_task(outcome)
        except Exception:
            logger.debug("Failed to notify scheduled task observers", exc_info=True)

    def _sweep_expired(self, now: datetime | None = None) -> None:
        """Expire agent-created recurring schedules after 7 days."""
        timestamp = now.timestamp() if now is not None else time.time()
        changed = False
        for task in list(self._tasks.values()):
            if task.deleted_at is not None or not task.recurring or not task.auto_expire:
                continue
            try:
                created = datetime.fromisoformat(task.created_at).timestamp()
            except ValueError:
                continue
            if timestamp - created > SCHEDULED_TASK_MAX_AGE_SECONDS:
                task.deleted_at = datetime.fromtimestamp(timestamp, UTC).isoformat()
                task.next_run_at = None
                changed = True
        if changed:
            self._save()

    def list_tasks(self, *, workspace_root: str | None = None) -> list[dict[str, Any]]:
        self._sweep_expired()
        now = datetime.now(UTC)
        requested_workspace = _normalize_workspace_root(workspace_root) if workspace_root is not None else None
        # The aggregate only carries 100 recent runs across all tasks.
        # A missing entry there does not imply this task has no history.
        counts = Counter((run.task_id, run.workspace_root) for run in list(self._runs.values()))
        rows: list[dict[str, Any]] = []
        for task in list(self._tasks.values()):
            if task.deleted_at is not None:
                continue
            if requested_workspace is not None and task.workspace_root != requested_workspace:
                continue
            row = task.to_dict()
            row["run_count"] = counts[task.id, task.workspace_root]
            unusable = False
            if task.enabled:
                try:
                    next_run = _stored_next_run(task)
                except (ZoneInfoNotFoundError, ValueError) as exc:
                    # Keep a malformed persisted task visible while preventing
                    # one bad timezone/schedule from breaking the whole list.
                    logger.error(
                        "Task %s has an unusable schedule/timezone (%s); it will not fire until fixed.",
                        task.id,
                        exc,
                    )
                    self._unusable_schedule_ids.add(task.id)
                    next_run = None
                    unusable = True
            else:
                next_run = None
            row["next_run_at"] = next_run.isoformat() if next_run else None
            row["schedule_exhausted"] = False if unusable else _task_schedule_exhausted(
                task, now=now, unusable_ids=self._unusable_schedule_ids,
            )
            rows.append(row)
        return sorted(rows, key=lambda row: (str(row.get("created_at") or ""), str(row.get("id") or "")), reverse=True)

    def list_runs(self, *, task_id: str | None = None, workspace_root: str | None = None, limit: int = 100, offset: int = 0) -> list[dict[str, Any]]:
        requested_workspace = _normalize_workspace_root(workspace_root) if workspace_root is not None else None
        rows = [
            run.to_dict()
            for run in self._runs.values()
            if (not task_id or run.task_id == task_id)
            and (requested_workspace is None or run.workspace_root == requested_workspace)
        ]
        rows.sort(key=lambda row: (str(row.get("started_at") or row.get("scheduled_at") or ""), str(row.get("id") or "")), reverse=True)
        return rows[offset:offset + limit]

    def _inbox_runs(self, task_id: str | None, workspace_root: str | None) -> Iterator[ScheduledTaskRun]:
        root = _normalize_workspace_root(workspace_root) if workspace_root is not None else None
        for run in self._runs.values():
            if run.status not in _INBOX_RESULTS or (task_id is not None and run.task_id != task_id):
                continue
            task = self._tasks.get(run.task_id)
            if (task is None or task.deleted_at or task.kind != "cron" or task.workspace_root != run.workspace_root
                    or (root is not None and run.workspace_root != root)):
                continue
            yield run

    @_serialized_mutation
    def unread_run_candidates(self, *, workspace_root: str | None = None) -> list[dict[str, Any]]:
        # Do not page through scheduler.list. Its recent history is truncated.
        return [run.to_dict() for run in self._inbox_runs(None, workspace_root) if run.read_at is None]

    @_serialized_mutation
    def set_runs_read(
        self, *, read_at: int | None, workspace_root: str | None, task_id: str | None = None, run_id: str | None = None,
    ) -> int:
        """Persist one result or mark all results through a captured cutoff."""
        if run_id is None and read_at is None:
            raise ValueError("A cutoff is required to mark all scheduled results read")
        if run_id is not None and task_id is None:
            raise ValueError("A task ID is required to update a scheduled result")
        if task_id is not None:
            task = self._tasks.get(task_id)
            if (not task or task.deleted_at or task.kind != "cron"
                    or not self._workspace_matches(task.workspace_root, workspace_root)):
                raise ValueError("Scheduled task not found")
        changes: dict[str, dict[str, ScheduledTaskRun]] = {}
        found = False
        for run in self._inbox_runs(task_id, workspace_root):
            if run_id is not None:
                if run.id != run_id:
                    continue
                found = True
                if not run.inherits_chat_read_state and (run.read_at is None) == (read_at is None):
                    continue
            else:
                # early-bootstrap-53, setAllAutomationRunsRead: updated_at <=
                # the click timestamp, including archived results but never
                # work that was still running at that instant.
                updated = _parse_last_run_at(run.finished_at or run.started_at or run.scheduled_at)
                if run.read_at is not None or not updated or read_at is None or int(updated.timestamp() * 1000) > read_at:
                    continue
            changes.setdefault(run.workspace_root, {})[run.id] = replace(
                run, read_at=read_at, inherits_chat_read_state=False,
            )
        if run_id is not None and not found:
            raise ValueError("Scheduled result not found")

        committed = 0
        failure = None
        try:
            for root, rows in changes.items():
                try:
                    self._commit_workspace_mutation(
                        root, tasks=self._tasks, runs={**self._runs, **rows},
                        publish=lambda rows=rows: self._runs.update(rows), notify=False,
                    )
                    committed += len(rows)
                except OSError as exc:
                    failure = failure or exc
        finally:
            # One unavailable project must not block other projects, hide
            # their committed updates, or report complete success.
            if committed:
                self._notify_changed()
        if failure:
            raise failure
        return committed

    def active_conversation_ids(self) -> set[str]:
        """Actual pending, running or draining work, without history pagination."""
        return {run.conversation_id for run in self._runs.values()
            if run.conversation_id and (run.status in {"pending", "running"} or run.cleanup_pending
                or run.id in self._run_tasks and not self._run_tasks[run.id].done())}

    @_serialized_mutation
    def add_task(
        self,
        name: str,
        prompt: str,
        schedule: str,
        permission_mode: str = "confirm",
        *,
        workspace_root: str = "",
        conversation_id: str = "",
        timezone: str = "",
        isolation: str = "worktree",
        recurring: bool = True,
        auto_expire: bool = False,
        kind: str | None = None,
        notification_policy: str | None = None,
        auto_archive: bool = False,
        execution_workspace_root: str | None = None,
        projectless_base: str | None = None,
        provider: str | None = None,
        model: str | None = None,
        reasoning_effort: str | None = None,
    ) -> ScheduledTask:
        if str(conversation_id or "").strip() in self._delete_fenced_conversations:
            raise ValueError("The conversation is being archived or deleted.")
        existing = self.list_tasks()
        if len([t for t in existing if t.get("status") != "deleted"]) >= MAX_SCHEDULED_JOBS:
            raise RuntimeError(
                f"Too many scheduled jobs (max {MAX_SCHEDULED_JOBS}). Cancel one first."
            )
        clean_timezone = str(timezone or "").strip()
        if clean_timezone and not is_valid_timezone(clean_timezone):
            raise ValueError(
                f"Unknown timezone '{clean_timezone}'. Use an IANA zone name (e.g. Asia/Shanghai) or leave it empty."
            )
        task = ScheduledTask(
            name=name,
            prompt=prompt,
            schedule=schedule,
            permission_mode=permission_mode,
            workspace_root=_normalize_workspace_root(workspace_root),
            execution_workspace_root=execution_workspace_root,
            projectless_base=projectless_base,
            provider=provider, model=model, reasoning_effort=reasoning_effort,
            conversation_id=conversation_id,
            kind=kind or ("heartbeat" if conversation_id else "cron"),
            notification_policy=notification_policy,
            auto_archive=bool(auto_archive),
            timezone=str(timezone or "").strip(),
            isolation="workspace" if isolation == "workspace" else "worktree",
            recurring=bool(recurring),
            auto_expire=bool(auto_expire),
        )
        next_run = _next_task_run_after(task, datetime.now(UTC))
        task.next_run_at = next_run.isoformat() if next_run else None
        self._commit_workspace_mutation(
            task.workspace_root,
            tasks={**self._tasks, task.id: task},
            publish=lambda: self._tasks.__setitem__(task.id, task),
            sync_registry=bool(task.workspace_root),
        )
        return task

    @_serialized_mutation
    def update_task(
        self, task_id: str, *, name: str, prompt: str, schedule: str,
        timezone: str, isolation: str, conversation_id: str,
        permission_mode: str, workspace_root: str | None = None,
        kind: str | None = None, notification_policy: str | None | object = ...,
        auto_archive: bool | object = ...,
        execution_workspace_root: str | None | object = ...,
        projectless_base: str | None | object = ...,
        provider: str | None | object = ..., model: str | None | object = ..., reasoning_effort: str | None | object = ...,
    ) -> bool:
        task = self._tasks.get(task_id)
        if task is None or task.deleted_at is not None or not self._workspace_matches(task.workspace_root, workspace_root):
            return False
        clean_timezone = str(timezone or "").strip()
        if clean_timezone and not is_valid_timezone(clean_timezone):
            raise ValueError(
                f"Unknown timezone '{clean_timezone}'. Use an IANA zone name (e.g. Asia/Shanghai) or leave it empty."
            )
        if str(conversation_id or "").strip() in self._delete_fenced_conversations:
            raise ValueError("The conversation is being archived or deleted.")
        updates: dict[str, Any] = {
            "name": name,
            "prompt": prompt,
            "schedule": schedule,
            "timezone": clean_timezone,
            "isolation": isolation,
            "conversation_id": conversation_id,
            "kind": kind or ("heartbeat" if conversation_id else "cron"),
            "permission_mode": permission_mode,
        }
        if notification_policy is not ...:
            updates["notification_policy"] = notification_policy
        if auto_archive is not ...:
            updates["auto_archive"] = bool(auto_archive)
        for key, value in (("execution_workspace_root", execution_workspace_root), ("projectless_base", projectless_base), ("provider", provider), ("model", model), ("reasoning_effort", reasoning_effort)):
            if value is not ...:
                updates[key] = value
        now = datetime.now(UTC)
        candidate = replace(task, **updates)
        if candidate != task:
            candidate.updated_at = now.isoformat()
        next_run = _next_task_run_after(candidate, now) if candidate.enabled else None
        candidate.next_run_at = next_run.isoformat() if next_run else None

        def publish() -> None:
            task.__dict__.update(candidate.__dict__)
            self._unusable_schedule_ids.discard(task_id)

        self._commit_workspace_mutation(
            candidate.workspace_root,
            tasks={**self._tasks, task_id: candidate},
            publish=publish,
        )
        return True

    @_serialized_mutation
    def remove_task(self, task_id: str, *, workspace_root: str | None = None) -> bool:
        task = self._tasks.get(task_id)
        if task is None or not self._workspace_matches(task.workspace_root, workspace_root):
            return False
        removed_run_ids = [
            run_id
            for run_id, run in list(self._runs.items())
            if run.task_id == task_id
        ]

        def publish() -> None:
            self._tasks.pop(task_id, None)
            self._unusable_schedule_ids.discard(task_id)
            for run_id in removed_run_ids:
                worker = self._run_tasks.pop(run_id, None)
                if worker is not None and not worker.done():
                    worker.cancel()
                run_obj = self._runs.pop(run_id, None)
                if run_obj is not None:
                    if run_obj.start_receipt is not None and not run_obj.start_receipt.done():
                        run_obj.start_receipt.set_result({"status": "cancelled", "error": "Task was deleted."})
                    if self._heartbeat_target_runs.get(run_obj.conversation_id) == run_id:
                        self._heartbeat_target_runs.pop(run_obj.conversation_id, None)

        self._commit_workspace_mutation(
            task.workspace_root,
            tasks={key: item for key, item in self._tasks.items() if key != task_id},
            runs={key: item for key, item in self._runs.items() if item.task_id != task_id},
            publish=publish,
            sync_registry=bool(task.workspace_root),
        )
        return True

    @_serialized_mutation
    def toggle_task(self, task_id: str, enabled: bool, *, workspace_root: str | None = None) -> bool:
        task = self._tasks.get(task_id)
        if (
            task is None
            or task.deleted_at is not None
            or not self._workspace_matches(task.workspace_root, workspace_root)
        ):
            return False
        if enabled and task.timezone and not is_valid_timezone(task.timezone):
            raise ValueError(
                f"Task '{task.id}' has unknown timezone '{task.timezone}'; fix the timezone before enabling."
            )
        now = datetime.now(UTC)
        candidate = replace(task, enabled=enabled, next_run_at=None)
        if task.enabled != enabled:
            candidate.updated_at = now.isoformat()
        if enabled:
            next_run = _next_task_run_after(candidate, now)
            candidate.next_run_at = next_run.isoformat() if next_run else None

        def publish() -> None:
            task.__dict__.update(candidate.__dict__)
            self._unusable_schedule_ids.discard(task_id)

        self._commit_workspace_mutation(
            candidate.workspace_root,
            tasks={**self._tasks, task_id: candidate},
            publish=publish,
        )
        return True

    def run_now(self, task_id: str, *, workspace_root: str | None = None) -> ScheduledTaskRun | None:
        task = self._tasks.get(task_id)
        if (
            task is None
            or task.deleted_at is not None
            or not self._workspace_matches(task.workspace_root, workspace_root)
            or str(task.conversation_id or "").strip() in self._delete_fenced_conversations
        ):
            return None
        for run_id, worker in self._run_tasks.items():
            active_run = self._runs.get(run_id)
            if active_run is not None and active_run.task_id == task_id and not worker.done():
                return active_run
        self._require_manual_heartbeat_eligible(task)
        return self._schedule_fire(task, datetime.now(UTC), consume_schedule=False)

    def retry_run(self, run_id: str, *, workspace_root: str | None = None) -> ScheduledTaskRun | None:
        previous = self._runs.get(run_id)
        if previous is None or not self._workspace_matches(previous.workspace_root, workspace_root):
            return None
        task = self._tasks.get(previous.task_id)
        if task is None or task.deleted_by_archive or (task.deleted_at is not None and task.recurring):
            return None
        target_conv = str(previous.conversation_id or task.conversation_id or "").strip()
        if target_conv and target_conv in self._delete_fenced_conversations:
            return None
        active = self._active_run_for_task(task.id)
        if active is not None:
            return active
        self._require_manual_heartbeat_eligible(task)
        # A one-shot schedule is hidden after its first claim, but its saved
        # definition and run history still own an explicit retry. Reuse the
        # prior conversation so a retry can continue from its saved context.
        return self._schedule_fire(
            task,
            datetime.now(UTC),
            consume_schedule=False,
            retry_conversation_id=previous.conversation_id,
            allow_deleted=not task.recurring,
        )

    def bind_run_conversation(self, run_id: str, conversation_id: str) -> None:
        """Persist the new conversation before its model turn can be interrupted."""
        run = self._runs[run_id]
        run.conversation_id = conversation_id
        self._save(workspace_root=run.workspace_root)

    def cancel_run(self, run_id: str, *, workspace_root: str | None = None) -> bool:
        active = self._run_tasks.get(run_id)
        run = self._runs.get(run_id)
        if active is None or active.done() or run is None or not self._workspace_matches(run.workspace_root, workspace_root):
            return False
        active.cancel()
        run.status = "cancelled"
        run.finished_at = datetime.now(UTC).isoformat()
        run.cleanup_pending = True
        run.cleanup_reason = "cancel_requested"
        run.cleanup_requested_at = run.finished_at
        run.cleanup_completed_at = None
        self._save(workspace_root=run.workspace_root)
        return True

    def suspend_for_conversation(self, conversation_id: str) -> Awaitable[int]:
        """Fence admission before scheduling cleanup, even if its caller is cancelled immediately."""
        owner = str(conversation_id or "").strip()
        if owner:
            self._delete_fenced_conversations[owner] += 1
        return self._stop_conversation_runs(owner)

    async def _stop_conversation_runs(self, owner: str) -> int:
        if not owner:
            return 0
        task_ids = {
            task_id
            for task_id, task in list(self._tasks.items())
            if str(task.conversation_id or "").strip() == owner
        }
        run_ids = [
            run_id
            for run_id, run in list(self._runs.items())
            if run.task_id in task_ids or str(run.conversation_id or "").strip() == owner
        ]
        workers = [
            self._run_tasks[run_id]
            for run_id in run_ids
            if run_id in self._run_tasks and not self._run_tasks[run_id].done()
        ]
        for run_id in run_ids:
            self.cancel_run(run_id)
        pending = await cancel_and_drain(
            workers,
            timeout=None,
            label=f"scheduled runs for conversation {owner}",
        )
        if pending:
            raise RuntimeError("a scheduled run did not stop within the lifecycle deadline")
        return len(workers)

    def end_conversation_delete(self, conversation_id: str) -> None:
        """Release only this archive/delete request's hold on admission."""
        owner = str(conversation_id or "").strip()
        if self._delete_fenced_conversations[owner] > 1:
            self._delete_fenced_conversations[owner] -= 1
        else:
            self._delete_fenced_conversations.pop(owner, None)

    @_serialized_mutation
    def _delete_archived_heartbeats(self, conversation_id: str) -> int:
        """Retire definitions in their owning projects, preserving all run history."""
        by_root: dict[str, dict[str, ScheduledTask]] = {}
        deleted_at = datetime.now(UTC).isoformat()
        for task in self._tasks.values():
            if task.kind != "heartbeat" or task.conversation_id != conversation_id or task.deleted_at is not None:
                continue
            by_root.setdefault(task.workspace_root, {})[task.id] = replace(
                task, enabled=False, next_run_at=None, deleted_at=deleted_at, deleted_by_archive=True,
            )
        retired = 0
        for root, replacements in by_root.items():
            def publish(changes=replacements) -> None:
                for task_id, candidate in changes.items():
                    self._tasks[task_id].__dict__.update(candidate.__dict__)
                    self._unusable_schedule_ids.discard(task_id)

            try:
                self._commit_workspace_mutation(
                    root, tasks={**self._tasks, **replacements}, publish=publish, notify=False,
                )
            except OSError:
                logger.warning("Failed to delete archived heartbeats for %s in %s", conversation_id, root, exc_info=True)
            else:
                retired += len(replacements)
        return retired

    async def destroy_for_conversation(self, conversation_id: str) -> int:
        """Cancel and remove schedules/runs that can still write to a deleted chat."""

        owner = str(conversation_id or "").strip()
        if not owner:
            return 0
        task_ids = {
            task_id
            for task_id, task in self._tasks.items()
            if str(task.conversation_id or "").strip() == owner
        }
        run_ids = {
            run_id
            for run_id, run in self._runs.items()
            if run.task_id in task_ids or str(run.conversation_id or "").strip() == owner
        }
        workers = [
            worker
            for run_id, worker in self._run_tasks.items()
            if run_id in run_ids and not worker.done()
        ]
        still_pending = await cancel_and_drain(
            workers,
            timeout=None,
            label=f"scheduled runs for conversation {owner}",
        )
        if still_pending:
            raise RuntimeError("a scheduled run did not stop within the lifecycle deadline")
        for run_id in run_ids:
            self._run_tasks.pop(run_id, None)
            self._runs.pop(run_id, None)
        for task_id in task_ids:
            self._tasks.pop(task_id, None)
        if task_ids or run_ids:
            self._save()
        return len(task_ids) + len(run_ids)

    async def pause_for_conversation(self, conversation_id: str) -> int:
        """Pause a chat's schedules and stop its runs without deleting history."""
        task_ids = {
            task_id for task_id, task in self._tasks.items()
            if task.conversation_id == conversation_id
        }
        for task_id in task_ids:
            task = self._tasks[task_id]
            if task.enabled:
                task.updated_at = datetime.now(UTC).isoformat()
            task.enabled = False
            task.next_run_at = None
        if task_ids:
            self._save()
        run_ids = [
            run_id for run_id, run in self._runs.items()
            if run.task_id in task_ids or run.conversation_id == conversation_id
        ]
        workers = [
            self._run_tasks[run_id] for run_id in run_ids
            if run_id in self._run_tasks and not self._run_tasks[run_id].done()
        ]
        for run_id in run_ids:
            self.cancel_run(run_id)
        pending = await cancel_and_drain(
            workers, timeout=None, label=f"scheduled runs for archived conversation {conversation_id}",
        )
        if pending:
            raise RuntimeError("scheduled runs are still stopping")
        return len(task_ids)

    @staticmethod
    def _workspace_matches(stored: str, requested: str | None) -> bool:
        return requested is None or _normalize_workspace_root(stored) == _normalize_workspace_root(requested)

    async def start(self) -> None:
        """Start the scheduler loop."""
        if self._running:
            return
        self._running = True
        try:
            pending = self._reconcile_orphaned_runs()
            for task, run in pending:
                self._start_worker(task, run)
            self._loop_task = asyncio.create_task(self._run_loop())
        except Exception:
            self._running = False
            raise
        logger.info("TaskScheduler started")

    async def stop(self) -> None:
        """Stop the scheduler loop."""
        self._running = False
        if self._loop_task and not self._loop_task.done():
            self._loop_task.cancel()
            try:
                await self._loop_task
            except asyncio.CancelledError:
                pass
        active_workers = [worker for worker in self._run_tasks.values() if not worker.done()]
        if active_workers:
            receipt = await cancel_and_drain_receipt(
                active_workers,
                timeout=None,
                label="scheduled task workers",
            )
            still_pending = {
                worker for worker in active_workers if not worker.done()
            }
            if receipt.pending:
                finished_at = datetime.now(UTC).isoformat()
                for run_id, worker in list(self._run_tasks.items()):
                    if worker not in still_pending:
                        continue
                    run = self._runs.get(run_id)
                    if run is None:
                        continue
                    run.status = "cancelled"
                    run.error = "cancelled during scheduler shutdown"
                    run.finished_at = finished_at
                    run.cleanup_pending = True
                    run.cleanup_reason = "scheduler_shutdown_pending"
                    run.cleanup_requested_at = run.cleanup_requested_at or finished_at
                    run.cleanup_completed_at = None
                self._save()
        self._run_tasks = {
            run_id: worker
            for run_id, worker in self._run_tasks.items()
            if not worker.done()
        }
        logger.info("TaskScheduler stopped")

    async def _run_loop(self) -> None:
        """Source controller checks at 30 seconds, with at most three per tick."""
        try:
            while self._running:
                # One failed tick (a full disk, a locked store) must not end the
                # loop: _running stays True, so start() would never revive it.
                try:
                    self._tick(datetime.now(UTC))
                except Exception:
                    logger.exception("Scheduled task tick failed")
                if time.monotonic() - self._last_worktree_cleanup_at >= 600:
                    from backend.async_cleanup import to_thread_cancel_safe
                    from backend.api import _state
                    from backend.services.worktree_settings_service import cleanup_managed_worktrees
                    self._last_worktree_cleanup_at = time.monotonic()
                    try:
                        results = await to_thread_cancel_safe(cleanup_managed_worktrees, ws_manager=_state.ws_manager)
                    except Exception:
                        logger.exception("Managed worktree cleanup failed")
                        results = []
                    for result in results:
                        if not result["removed"]:
                            logger.info("Managed worktree cleanup skipped %s: %s", result["path"], result["error"])
                await asyncio.sleep(30)
        except asyncio.CancelledError:
            pass

    def _tick(self, now: datetime) -> None:
        from backend.agent.conversation_query_guard import conversation_query_guards

        if conversation_query_guards().admission_closed:
            return
        self._sweep_expired(now)
        considered = 0
        for task in sorted(self._tasks.values(), key=lambda item: _parse_last_run_at(item.next_run_at) or datetime.max.replace(tzinfo=UTC)):
            active = self._active_run_for_task(task.id)
            if (
                task.deleted_at is not None
                or not task.enabled
                or (active is not None and not active.scheduler_wait_elapsed)
                or str(task.conversation_id or "").strip() in self._delete_fenced_conversations
            ):
                continue
            if task.id in self._unusable_schedule_ids:
                continue
            try:
                due_points = _missed_schedule_points(task, now)
            except (ZoneInfoNotFoundError, ValueError) as exc:
                # A broken stored schedule must not kill the scheduler loop;
                # record evidence and stop firing this task until it is fixed.
                logger.error(
                    "Task %s has an unusable schedule/timezone (%s); it will not fire until fixed.",
                    task.id,
                    exc,
                )
                self._unusable_schedule_ids.add(task.id)
                continue
            if not due_points:
                continue
            if considered == 3:
                break
            considered += 1
            last_run = _parse_last_run_at(task.last_run_at)
            if last_run is not None and last_run + timedelta(seconds=60) > now:
                self._defer_heartbeat(task, now, until=last_run + timedelta(seconds=60))
                continue
            if task.kind == "heartbeat":
                reason = self._heartbeat_block_reason(task, manual=False)
                if reason is not None:
                    self._defer_heartbeat(task, now)
                    logger.debug("Heartbeat %s deferred: %s", task.id, reason)
                    continue
            try:
                self._schedule_fire(task, due_points[-1], consume_schedule=True)
            except OSError:
                logger.error("Failed to durably claim scheduled task %s", task.id, exc_info=True)

    def set_heartbeat_gate(self, callback: Callable[..., str | None]) -> None:
        self._heartbeat_gate = callback

    def _heartbeat_block_reason(self, task: ScheduledTask, *, manual: bool) -> str | None:
        if task.conversation_id in self._heartbeat_target_runs:
            return "turn_in_progress"
        if self._heartbeat_gate is not None:
            return self._heartbeat_gate(task, manual=manual)
        from backend.services.scheduled_task_runner import heartbeat_block_reason

        return heartbeat_block_reason(task, manual=manual)

    def _require_manual_heartbeat_eligible(self, task: ScheduledTask) -> None:
        if task.kind != "heartbeat":
            return
        reason = self._heartbeat_block_reason(task, manual=True)
        if reason is not None:
            message = {
                "thread_missing": "Heartbeat thread not found.",
                "missing_collaboration_mode": "Heartbeat thread mode is still loading.",
                "server_draining": "The execution host is draining.",
            }.get(reason, "Heartbeat thread is busy right now.")
            raise ValueError(message)

    def _defer_heartbeat(self, task: ScheduledTask, now: datetime, *, until: datetime | None = None) -> None:
        # Kn changes only the next check, never the last fire or run history.
        if until is None:
            nominal = _next_task_run_after(task, now)
            until = min(nominal, now + timedelta(seconds=60)) if nominal else now + timedelta(seconds=60)
        previous = task.next_run_at
        task.next_run_at = until.isoformat()
        try:
            self._save(workspace_root=task.workspace_root)
        except BaseException:
            task.next_run_at = previous
            raise

    def _active_run_for_task(self, task_id: str) -> ScheduledTaskRun | None:
        for run_id, worker in self._run_tasks.items():
            run = self._runs.get(run_id)
            if run is not None and run.task_id == task_id and not worker.done():
                return run
        return None

    def _reconcile_orphaned_runs(self) -> list[tuple[ScheduledTask, ScheduledTaskRun]]:
        """Resolve persisted runs left behind by a prior process."""
        pending: list[tuple[ScheduledTask, ScheduledTaskRun]] = []
        replaying_task_ids: set[str] = set()
        changed = False
        interrupted_at = datetime.now(UTC).isoformat()
        for run in sorted(self._runs.values(), key=lambda item: (item.scheduled_at, item.id)):
            task = self._tasks.get(run.task_id)
            if run.status == "running":
                run.status = "failed"
                run.finished_at = interrupted_at
                run.error = "interrupted by scheduler restart"
                changed = True
            elif run.status == "pending":
                if task is None:
                    run.status = "failed"
                    run.finished_at = interrupted_at
                    run.error = "scheduled task definition is missing"
                    changed = True
                elif task.deleted_by_archive:
                    run.status = "cancelled"
                    run.finished_at = interrupted_at
                    if task.last_run_id == run.id:
                        task.last_run_status = run.status
                    changed = True
                elif task.id in replaying_task_ids:
                    run.status = "failed"
                    run.finished_at = interrupted_at
                    run.error = "duplicate pending run suppressed during scheduler restart"
                    changed = True
                else:
                    replaying_task_ids.add(task.id)
                    pending.append((task, run))
            if task is not None and run.status == "failed" and task.last_run_id == run.id:
                task.last_run_status = "failed"
                task.last_error = run.error
        if changed:
            self._save()
        return pending

    def _start_worker(
        self,
        task: ScheduledTask,
        run: ScheduledTaskRun,
        *,
        start_gate: asyncio.Event | None = None,
    ) -> asyncio.Task[None]:
        execution_task = ScheduledTask.from_dict(task.to_dict())
        from backend.agent.conversation_query_guard import conversation_query_guards

        run.host_admission_generation = conversation_query_guards().admission_generation
        run.start_receipt = asyncio.get_running_loop().create_future()
        async def execute() -> None:
            if start_gate is not None:
                await start_gate.wait()
            await self._fire_one(task, run, execution_task)

        worker = asyncio.create_task(execute())
        self._run_tasks[run.id] = worker
        if task.kind == "heartbeat":
            self._heartbeat_target_runs[run.conversation_id] = run.id
        worker.add_done_callback(lambda finished: self._finalize_worker(task, run, finished))
        return worker

    def _schedule_fire(
        self,
        task: ScheduledTask,
        due_at: datetime,
        *,
        consume_schedule: bool,
        retry_conversation_id: str = "",
        allow_deleted: bool = False,
    ) -> ScheduledTaskRun:
        from backend.agent.conversation_query_guard import conversation_query_guards

        if conversation_query_guards().admission_closed:
            raise ValueError("The execution host is draining.")
        if task.deleted_at is not None and not allow_deleted:
            raise ValueError(f"Cannot schedule deleted task '{task.id}'")
        target_conv = str(retry_conversation_id or task.conversation_id or "").strip()
        if target_conv and target_conv in self._delete_fenced_conversations:
            raise ValueError(f"Conversation '{target_conv}' is being archived or deleted.")
        run = ScheduledTaskRun(
            task_id=task.id,
            turn_trigger=(("automation_heartbeat_scheduled" if consume_schedule else "automation_heartbeat_run_now")
                if task.kind == "heartbeat" else None),
            scheduled_at=due_at.astimezone(UTC).isoformat(),
            workspace_root=task.workspace_root,
            conversation_id=retry_conversation_id or task.conversation_id,
        )
        previous = (
            task.last_run_at,
            task.next_run_at,
            task.deleted_at,
            task.last_run_id,
            task.last_run_status,
            task.last_error,
        )
        start_gate = asyncio.Event()
        worker = self._start_worker(task, run, start_gate=start_gate)
        self._runs[run.id] = run
        claimed_at = datetime.now(UTC)
        task.last_run_at = claimed_at.isoformat()
        if not task.recurring:
            # cc one-shot (recurring=false): fire once, then auto-delete.
            task.next_run_at = None
            task.deleted_at = claimed_at.isoformat()
        elif consume_schedule or (task.kind == "heartbeat" and task.enabled):
            next_run = _next_task_run_after(task, claimed_at)
            task.next_run_at = next_run.isoformat() if next_run else None
        task.last_run_id = run.id
        task.last_run_status = "pending"
        task.last_error = None
        try:
            # The worker already exists but is gated.  Once this commit
            # succeeds, a crash leaves a replayable pending run; before it
            # succeeds, the durable schedule cursor remains unconsumed.
            self._save(workspace_root=task.workspace_root)
        except Exception:
            (
                task.last_run_at,
                task.next_run_at,
                task.deleted_at,
                task.last_run_id,
                task.last_run_status,
                task.last_error,
            ) = previous
            self._runs.pop(run.id, None)
            self._run_tasks.pop(run.id, None)
            if self._heartbeat_target_runs.get(run.conversation_id) == run.id:
                self._heartbeat_target_runs.pop(run.conversation_id)
            worker.cancel()
            raise
        start_gate.set()
        return run

    async def _fire_one(self, task: ScheduledTask, run: ScheduledTaskRun, execution_task: ScheduledTask) -> None:
        try:
            run.status = "running"
            run.started_at = datetime.now(UTC).isoformat()
            task.last_run_status = "running"
            self._save(workspace_root=task.workspace_root)
            if self._on_fire is None:
                raise RuntimeError("Scheduled task runner is not configured")
            result = await self._invoke_callback(execution_task, run)
            result = result if isinstance(result, dict) else {}
            if "_turn_terminal_receipt" in result:
                # Source wu releases its scheduled wait after ten minutes.
                # The real turn still owns its terminal; keep its monitor in
                # the existing worker map instead of inventing a completion.
                run.scheduler_wait_elapsed = True
                if self._heartbeat_target_runs.get(run.conversation_id) == run.id:
                    self._heartbeat_target_runs.pop(run.conversation_id)
                monitor = asyncio.create_task(self._wait_for_actual_terminal(task, run, result))
                self._run_tasks[run.id] = monitor
                monitor.add_done_callback(lambda finished: self._finalize_worker(task, run, finished))
                self._save(workspace_root=task.workspace_root)
                return
            self._apply_run_result(task, run, result)
        except asyncio.CancelledError:
            run.status = "cancelled"
            run.error = "cancelled"
            raise
        except Exception as exc:
            logger.error("scheduled task %s fire failed: %s", task.id, exc)
            run.status = "failed"
            run.error = str(exc)[:4000]

    async def _wait_for_actual_terminal(self, task: ScheduledTask, run: ScheduledTaskRun, waiting: dict[str, Any]) -> None:
        try:
            result = await asyncio.shield(waiting["_turn_terminal_receipt"])
            await waiting["_turn_owner"].wait_for_turn_release()
            self._apply_run_result(task, run, {**waiting,
                "status": result["status"], "summary": result["reply"],
                "message_id": result.get("assistant_message_id", ""),
                "actual_turn_id": result.get("turn_id", result["run_id"]),
                "error": result.get("error") or (result["reason"] if result["status"] != "completed" else ""),
            })
        except asyncio.CancelledError:
            run.status, run.error = "cancelled", "cancelled"
            raise
        except Exception as exc:
            run.status, run.error = "failed", str(exc)

    def _apply_run_result(self, task: ScheduledTask, run: ScheduledTaskRun, result: dict[str, Any]) -> None:
        run.status = str(result.get("status") or "completed")
        run.conversation_id = str(result.get("conversation_id") or run.conversation_id)
        run.execution_workspace_root = str(result.get("execution_workspace_root") or "")
        reported_workspace = _normalize_workspace_root(result.get("workspace_root"))
        # The task binding owns persistence and notification routing even
        # when the real turn executes in its existing nested worktree.
        if reported_workspace and reported_workspace != task.workspace_root:
            logger.warning("scheduled task %s reported a different workspace; keeping bound workspace", task.id)
        elif reported_workspace:
            run.workspace_root = reported_workspace
        run.result_summary = str(result.get("summary") or result.get("reply") or "")[:8000]
        run.completion_notification = result.get("completion_notification")
        run.message_id = result.get("message_id", "")
        run.actual_turn_id = str(result.get("actual_turn_id") or "")
        run.error = str(result.get("error") or "")[:4000]
        if run.status not in {"completed", "partial", "failed", "cancelled"}:
            run.status = "completed" if not run.error else "failed"

    def _finalize_worker(self, task: ScheduledTask, run: ScheduledTaskRun, worker: asyncio.Task[Any]) -> None:
        if self._run_tasks.get(run.id) is not worker:
            return
        if task.id not in self._tasks or run.id not in self._runs:
            self._run_tasks.pop(run.id, None)
            if self._heartbeat_target_runs.get(run.conversation_id) == run.id:
                self._heartbeat_target_runs.pop(run.conversation_id, None)
            if run.start_receipt is not None and not run.start_receipt.done():
                run.start_receipt.set_result({"status": "cancelled", "error": "Task was removed before completion."})
            return
        if worker.cancelled() or run.cleanup_requested_at is not None:
            run.status = "cancelled"
            run.error = run.error or "cancelled"
        elif worker.exception() is not None:
            run.status = "failed"
            run.error = str(worker.exception())[:4000]
        run.finished_at = datetime.now(UTC).isoformat()
        if run.start_receipt is not None and not run.start_receipt.done():
            run.start_receipt.set_result({"status": "not_started", "error": run.error or "The heartbeat turn ended before it started."})
        if run.cleanup_requested_at is not None:
            run.cleanup_pending = False
            run.cleanup_completed_at = run.finished_at
        task.last_run_id = run.id
        task.last_run_status = run.status
        task.last_error = run.error or None
        self._run_tasks.pop(run.id, None)
        if self._heartbeat_target_runs.get(run.conversation_id) == run.id:
            self._heartbeat_target_runs.pop(run.conversation_id)
        try:
            self._save(workspace_root=task.workspace_root)
        except OSError:
            logger.error("Failed to persist terminal state for scheduled run %s", run.id, exc_info=True)
        # Codex automations.configuration.autoArchive: archive the chat a
        # successful new-chat run produced. Shared-chat heartbeats are never
        # archived because that chat is the task's own destination.
        if (task.auto_archive and task.kind == "cron" and run.status == "completed"
                and run.conversation_id and run.conversation_id != task.conversation_id):
            self._schedule_auto_archive(run.conversation_id)

    def _schedule_auto_archive(self, conversation_id: str) -> None:
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return
        if loop.is_running():
            loop.create_task(self._auto_archive_conversation(conversation_id))

    async def _auto_archive_conversation(self, conversation_id: str) -> None:
        try:
            await asyncio.to_thread(_archive_run_conversation, conversation_id)
        except Exception:
            logger.warning("Failed to auto-archive scheduled run chat %s", conversation_id, exc_info=True)
            return
        self._notify_changed()

    async def _invoke_callback(self, task: ScheduledTask, run: ScheduledTaskRun) -> dict[str, Any] | None:
        callback = self._on_fire
        if callback is None:
            return None
        try:
            parameters = inspect.signature(callback).parameters
        except (TypeError, ValueError):
            result = callback(task, run)
        else:
            result = callback(task, run) if len(parameters) >= 2 else callback(task)
        return await result


def _archive_run_conversation(conversation_id: str) -> None:
    from backend.conversations.repository import ConversationRepository

    ConversationRepository().set_archived(conversation_id, True)


def scheduler_for_archive(repository: ConversationRepository) -> TaskScheduler | None:
    # scheduled_task_runner opens the default local store. Another app-server
    # store may have the same thread id, but does not own this host's jobs.
    from backend.conversations.repository import CONVERSATION_DATA_DIR

    if getattr(repository, "storage_root", None) != CONVERSATION_DATA_DIR.resolve():
        return None
    return get_global_scheduler()


async def commit_conversation_archive(
    repository: ConversationRepository, conversation_id: str, scheduler: TaskScheduler | None,
) -> ConversationSummary | None:
    """Mirror app-server-host.js handleArchivedThreadSideEffects after successful persistence."""
    loop = asyncio.get_running_loop()

    def commit() -> ConversationSummary | None:
        updated = repository.set_archived(conversation_id, True)
        if updated is not None and scheduler is not None:
            try:
                if scheduler._delete_archived_heartbeats(conversation_id):
                    loop.call_soon_threadsafe(scheduler._notify_changed)
            except Exception:
                # The thread is already archived. Source logs the side-effect failure.
                logger.warning("Failed to delete archived heartbeats for %s", conversation_id, exc_info=True)
        return updated

    # A caller cancelled during set_archived still owns the entire write and
    # its successful side effects before releasing the admission fence.
    return await to_thread_cancel_safe(commit)


_GLOBAL_SCHEDULER: TaskScheduler | None = None


def get_running_scheduler() -> TaskScheduler | None:
    """Return the host that can execute schedules without creating one."""
    scheduler = _GLOBAL_SCHEDULER
    if (
        scheduler is None or not scheduler._running or scheduler._on_fire is None
        or scheduler._loop_task is None or scheduler._loop_task.done()
    ):
        return None
    return scheduler


def get_global_scheduler(on_fire: TaskFireCallback | None = None) -> TaskScheduler:
    """Return the process-wide scheduler used by websocket handlers and bootstrap."""
    global _GLOBAL_SCHEDULER
    if _GLOBAL_SCHEDULER is None:
        _GLOBAL_SCHEDULER = TaskScheduler(on_fire=on_fire)
    elif on_fire is not None:
        _GLOBAL_SCHEDULER._on_fire = on_fire
    return _GLOBAL_SCHEDULER


def reset_global_scheduler_for_tests() -> None:
    global _GLOBAL_SCHEDULER
    _GLOBAL_SCHEDULER = None
