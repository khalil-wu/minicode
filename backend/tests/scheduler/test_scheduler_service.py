from __future__ import annotations

from datetime import UTC, datetime

import pytest

from backend.services import scheduler_service
from backend.services.scheduler_service import (
    SchedulerServiceError,
    add_scheduled_task,
    scheduled_permission_mode,
    update_scheduled_task,
)
from backend.tasks import scheduler as scheduler_module
from backend.tasks.scheduler import ScheduledTask, ScheduledTaskRun, TaskScheduler


class _Scheduler:
    def __init__(self) -> None:
        self.added: list[dict] = []

    def add_task(self, **kwargs):
        task = ScheduledTask(**kwargs)
        self.added.append(task.to_dict())
        return task

    def list_tasks(self, *, workspace_root=None):
        return list(self.added)

    def list_runs(self, *, workspace_root=None):
        return []


def test_scheduled_permission_mode_rejects_unattended_bypass() -> None:
    scheduler = _Scheduler()
    with pytest.raises(SchedulerServiceError, match="confirm.*auto"):
        add_scheduled_task(
            scheduler,
            {
                "name": "unsafe",
                "prompt": "run anything",
                "schedule": "0 9 * * *",
                "permission_mode": "bypass",
            },
            workspace_root="C:/repo",
        )
    assert scheduler.added == []
    assert scheduled_permission_mode("bypass") == "confirm"


def test_scheduled_permission_mode_allows_normal_auto_policy() -> None:
    scheduler = _Scheduler()
    add_scheduled_task(
        scheduler,
        {
            "name": "daily",
            "prompt": "inspect the project",
            "schedule": "0 9 * * *",
            "permission_mode": "auto",
        },
        workspace_root="C:/repo",
    )
    assert scheduler.added[0]["permission_mode"] == "auto"


def test_task_mutations_return_the_durable_record_with_a_stable_id(tmp_path, monkeypatch) -> None:
    monkeypatch.setattr(scheduler_module, "SCHEDULE_FILE", tmp_path / "global.json")
    root = tmp_path / "project"
    root.mkdir()
    scheduler = TaskScheduler()
    added = add_scheduled_task(scheduler, {
        "name": "Captured task", "prompt": "Continue A", "schedule": "0 9 * * *",
        "permission_mode": "auto", "conversation_id": "owner-A", "isolation": "workspace",
    }, workspace_root=str(root))
    task_id = added.task["id"]
    assert added.task["conversation_id"] == "owner-A"
    assert added.task["kind"] == "heartbeat"
    assert added.tasks[0]["id"] == task_id
    scheduler.toggle_task(task_id, False, workspace_root=str(root))
    updated = update_scheduled_task(scheduler, {
        "task_id": task_id, "name": "Edited task", "prompt": "Keep A's identity", "schedule": "20 10 * * 1-5",
        "permission_mode": "confirm", "conversation_id": "owner-A", "isolation": "workspace",
    }, workspace_root=str(root))
    assert updated.task["id"] == task_id
    assert updated.task["prompt"] == "Keep A's identity"
    assert updated.task["enabled"] is False
    assert TaskScheduler().list_tasks(workspace_root=str(root))[0] == updated.task


@pytest.mark.parametrize(("now", "expected_next"), [
    (datetime(2026, 12, 31, 23, 59, 59, tzinfo=UTC), "2027-01-01T00:00:00+00:00"),
    (datetime(2027, 1, 1, 0, 0, 1, tzinfo=UTC), "2028-01-01T00:00:00+00:00"),
])
def test_task_configuration_preserves_raw_rrule_execution_model_and_notification_policy(
    tmp_path, monkeypatch, now, expected_next,
) -> None:
    class Clock(datetime):
        @classmethod
        def now(cls, tz=None):
            return now.astimezone(tz) if tz is not None else now.replace(tzinfo=None)

    monkeypatch.setattr(scheduler_module, "datetime", Clock)
    monkeypatch.setattr(scheduler_service, "datetime", Clock)
    monkeypatch.setattr(scheduler_module, "SCHEDULE_FILE", tmp_path / "global.json")
    managed, execution = tmp_path / "managed", tmp_path / "execution"
    managed.mkdir()
    execution.mkdir()
    scheduler = TaskScheduler()
    rule = "DTSTART:20270101T000000Z\nRRULE:FREQ=YEARLY;BYMONTH=1;BYMONTHDAY=1;BYHOUR=0;BYMINUTE=0;BYSECOND=0"
    payload = {"name": "Raw rule", "prompt": "Independent run", "schedule": rule, "permission_mode": "auto", "kind": "cron",
        "conversation_id": "", "execution_workspace_root": str(execution), "provider": "openai", "model": "gpt-5",
        "reasoning_effort": "high", "notification_policy": "failed_runs_only"}
    added = add_scheduled_task(scheduler, payload, workspace_root=str(managed))
    task_id = added.task["id"]
    assert added.task["schedule"] == rule
    assert added.task["next_run_at"] == expected_next
    updated = update_scheduled_task(scheduler, {"task_id": task_id, "name": "Edited", "prompt": "Keep choices", "schedule": rule,
        "permission_mode": "auto", "conversation_id": ""}, workspace_root=str(managed))
    assert updated.task["notification_policy"] == "failed_runs_only" and updated.task["model"] == "gpt-5"
    assert updated.task["execution_workspace_root"] == str(execution)
    cleared = update_scheduled_task(scheduler, {**payload, "task_id": task_id, "execution_workspace_root": "",
        "projectless_base": str(tmp_path / "actual-default-directory"), "provider": None, "model": None,
        "reasoning_effort": None, "notification_policy": None}, workspace_root=str(managed))
    assert cleared.task["workspace_root"] == str(managed) and cleared.task["execution_workspace_root"] == ""
    assert cleared.task["notification_policy"] is cleared.task["model"] is cleared.task["provider"] is cleared.task["reasoning_effort"] is None
    assert TaskScheduler().list_tasks(workspace_root=str(managed))[0] == cleared.task


def test_scheduler_service_wraps_limit_timezone_and_heartbeat_errors(tmp_path, monkeypatch) -> None:
    import asyncio
    from backend.services.scheduler_service import run_scheduled_task_now, toggle_scheduled_task

    monkeypatch.setattr(scheduler_module, "SCHEDULE_FILE", tmp_path / "global.json")
    root = tmp_path / "project"
    root.mkdir()
    scheduler = TaskScheduler()
    for index in range(scheduler_module.MAX_SCHEDULED_JOBS):
        scheduler.add_task(f"t-{index}", "prompt", "0 * * * *", workspace_root=str(root))

    with pytest.raises(SchedulerServiceError, match="Too many scheduled jobs"):
        add_scheduled_task(
            scheduler,
            {"name": "overflow", "prompt": "prompt", "schedule": "0 * * * *", "permission_mode": "auto"},
            workspace_root=str(root),
        )

    broken = scheduler.add_task if False else next(iter(scheduler._tasks.values()))
    broken.enabled = False
    broken.timezone = "Invalid/Timezone"
    with pytest.raises(SchedulerServiceError, match="unknown timezone"):
        toggle_scheduled_task(scheduler, {"task_id": broken.id, "enabled": True}, workspace_root=str(root))

    heartbeat = next(iter(scheduler._tasks.values()))
    heartbeat.kind = "heartbeat"
    heartbeat.conversation_id = "missing-thread"
    heartbeat.timezone = "UTC"
    scheduler.set_heartbeat_gate(lambda _task, *, manual=False: "thread_missing")
    with pytest.raises(SchedulerServiceError, match="Heartbeat thread not found"):
        asyncio.run(run_scheduled_task_now(scheduler, {"task_id": heartbeat.id}, workspace_root=str(root)))


def test_local_timezone_schedule_survives_non_timezone_edits_and_rejects_unknown_timezone(
    tmp_path, monkeypatch
) -> None:
    import time
    from datetime import datetime
    from zoneinfo import ZoneInfo

    monkeypatch.setattr(scheduler_module, "SCHEDULE_FILE", tmp_path / "global.json")
    root = tmp_path / "project"
    root.mkdir()
    scheduler = TaskScheduler()

    try:
        for zone_name, rrule, expected_next_run in (
            (
                "Asia/Shanghai",
                "DTSTART:20990101T090000\nRRULE:FREQ=DAILY;COUNT=2",
                "2099-01-01T01:00:00+00:00",
            ),
            (
                "America/New_York",
                "DTSTART:20990701T090000\nRRULE:FREQ=DAILY;COUNT=2",
                "2099-07-01T13:00:00+00:00",
            ),
        ):
            monkeypatch.setenv("TZ", zone_name)
            if hasattr(time, "tzset"):
                time.tzset()
            monkeypatch.setattr(scheduler_module, "get_localzone", lambda z=zone_name: ZoneInfo(z))

            scheduler_module.validate_schedule(rrule, timezone="", dtstart=datetime.now().astimezone())
            scheduler.add_task(
                name=f"Local {zone_name}",
                prompt="Check local time",
                schedule=rrule,
                permission_mode="confirm",
                workspace_root=str(root),
                conversation_id="conv-local",
                auto_expire=True,
            )
            created = next(
                item
                for item in scheduler.list_tasks(workspace_root=str(root))
                if item["name"] == f"Local {zone_name}"
            )
            task_id = created["id"]
            assert created["timezone"] == ""
            assert created["next_run_at"] == expected_next_run

            # Editing notification policy with explicit timezone="" keeps local timezone and next_run_at.
            edited_explicit = update_scheduled_task(
                scheduler,
                {
                    "task_id": task_id,
                    "name": created["name"],
                    "prompt": created["prompt"],
                    "schedule": created["schedule"],
                    "timezone": "",
                    "isolation": created["isolation"],
                    "permission_mode": created["permission_mode"],
                    "conversation_id": created["conversation_id"],
                    "notification_policy": "failed_runs_only",
                },
                workspace_root=str(root),
            )
            assert edited_explicit.task["timezone"] == ""
            assert edited_explicit.task["notification_policy"] == "failed_runs_only"
            assert edited_explicit.task["next_run_at"] == expected_next_run

            # Editing non-timezone fields while omitting timezone also preserves local timezone="".
            edited_omitted = update_scheduled_task(
                scheduler,
                {
                    "task_id": task_id,
                    "name": f"{created['name']} updated",
                    "prompt": created["prompt"],
                    "schedule": created["schedule"],
                    "isolation": created["isolation"],
                    "permission_mode": created["permission_mode"],
                    "conversation_id": created["conversation_id"],
                    "notification_policy": None,
                },
                workspace_root=str(root),
            )
            assert edited_omitted.task["timezone"] == ""
            assert edited_omitted.task["next_run_at"] == expected_next_run

            # Unknown timezone still fails cleanly without mutating the stored task.
            with pytest.raises(SchedulerServiceError, match="Unknown timezone 'Mars/Phobos'"):
                update_scheduled_task(
                    scheduler,
                    {
                        "task_id": task_id,
                        "name": edited_omitted.task["name"],
                        "prompt": edited_omitted.task["prompt"],
                        "schedule": edited_omitted.task["schedule"],
                        "timezone": "Mars/Phobos",
                        "isolation": edited_omitted.task["isolation"],
                        "permission_mode": edited_omitted.task["permission_mode"],
                        "conversation_id": edited_omitted.task["conversation_id"],
                    },
                    workspace_root=str(root),
                )

            reloaded = TaskScheduler().list_tasks(workspace_root=str(root))
            persisted = next(item for item in reloaded if item["id"] == task_id)
            assert persisted["timezone"] == ""
            assert persisted["next_run_at"] == expected_next_run

        # Explicit UTC and Asia/Shanghai controls retain their explicit timezone semantics.
        shanghai = add_scheduled_task(
            scheduler,
            {
                "name": "Explicit Shanghai",
                "prompt": "Run 09:00 CST",
                "schedule": "DTSTART:20990101T090000\nRRULE:FREQ=DAILY;COUNT=2",
                "timezone": "Asia/Shanghai",
                "permission_mode": "auto",
            },
            workspace_root=str(root),
        )
        assert shanghai.task["timezone"] == "Asia/Shanghai"
        assert shanghai.task["next_run_at"] == "2099-01-01T01:00:00+00:00"

        utc_default = add_scheduled_task(
            scheduler,
            {
                "name": "Explicit UTC default",
                "prompt": "Run 09:00 UTC",
                "schedule": "DTSTART:20990101T090000\nRRULE:FREQ=DAILY;COUNT=2",
                "permission_mode": "auto",
            },
            workspace_root=str(root),
        )
        assert utc_default.task["timezone"] == "UTC"
        assert utc_default.task["next_run_at"] == "2099-01-01T09:00:00+00:00"
    finally:
        monkeypatch.undo()
        if hasattr(time, "tzset"):
            time.tzset()


def test_paused_future_finite_schedule_reports_not_exhausted_until_truly_exhausted(tmp_path, monkeypatch) -> None:
    monkeypatch.setattr(scheduler_module, "SCHEDULE_FILE", tmp_path / "global.json")
    root = tmp_path / "project"
    root.mkdir()
    future_rule = "DTSTART;TZID=America/New_York:20990101T090000\nRRULE:FREQ=MONTHLY;COUNT=2;BYMONTHDAY=1"
    exhausted_rule = "DTSTART:20200101T090000Z\nRRULE:FREQ=MONTHLY;COUNT=2;BYMONTHDAY=1"

    async def _noop_fire(_task, _run):
        return {"status": "completed", "summary": "manual run"}

    scheduler = TaskScheduler(on_fire=_noop_fire)
    added = add_scheduled_task(
        scheduler,
        {
            "name": "Future count 2",
            "prompt": "Check future finite schedule",
            "schedule": future_rule,
            "kind": "cron",
            "permission_mode": "auto",
        },
        workspace_root=str(root),
    )
    future_id = added.task["id"]
    assert added.task["schedule_exhausted"] is False

    import asyncio
    from backend.services.scheduler_service import run_scheduled_task_now, toggle_scheduled_task

    paused = toggle_scheduled_task(scheduler, {"task_id": future_id, "enabled": False}, workspace_root=str(root))
    assert paused.task["enabled"] is False
    assert paused.task["next_run_at"] is None
    assert paused.task["schedule_exhausted"] is False

    async def _run_and_flush():
        res = await run_scheduled_task_now(scheduler, {"task_id": future_id}, workspace_root=str(root))
        workers = [worker for worker in scheduler._run_tasks.values() if not worker.done()]
        if workers:
            await asyncio.gather(*workers)
        return res

    ran = asyncio.run(_run_and_flush())
    listed = next(item for item in scheduler.list_tasks(workspace_root=str(root)) if item["id"] == future_id)
    assert ran.tasks[0]["last_run_at"] is not None
    assert listed["enabled"] is False
    assert listed["next_run_at"] is None
    assert listed["schedule_exhausted"] is False

    resumed = toggle_scheduled_task(scheduler, {"task_id": future_id, "enabled": True}, workspace_root=str(root))
    assert resumed.task["enabled"] is True
    assert resumed.task["next_run_at"] == "2099-01-01T14:00:00+00:00"
    assert resumed.task["schedule_exhausted"] is False

    exhausted = scheduler.add_task(
        "Exhausted rule",
        "Already finished in 2020",
        exhausted_rule,
        workspace_root=str(root),
        timezone="UTC",
    )
    exhausted_row = next(item for item in scheduler.list_tasks(workspace_root=str(root)) if item["id"] == exhausted.id)
    assert exhausted_row["schedule_exhausted"] is True

    bad_zone = scheduler.add_task(
        "Bad timezone",
        "Keep out of completed",
        future_rule,
        workspace_root=str(root),
        timezone="UTC",
    )
    scheduler._tasks[bad_zone.id].timezone = "Mars/Phobos"
    bad_row = next(item for item in scheduler.list_tasks(workspace_root=str(root)) if item["id"] == bad_zone.id)
    assert bad_row["schedule_exhausted"] is False


def test_failed_project_save_leaves_live_task_unmutated_and_recovers_on_retry(tmp_path, monkeypatch) -> None:
    import json

    global_file = tmp_path / "state" / "scheduled_tasks.json"
    monkeypatch.setattr(scheduler_module, "SCHEDULE_FILE", global_file)
    root = tmp_path / "project"
    root.mkdir()
    changes = 0
    scheduler = TaskScheduler()

    def note_change() -> None:
        nonlocal changes
        changes += 1

    scheduler.set_on_change(note_change)
    original_prompt = "SCHED_RETRY_OWNED 未来任务；不运行"
    updated_prompt = "SCHED_RETRY_VALID_EDIT 第一行\n第二行：保持相同草稿重试"
    added = add_scheduled_task(
        scheduler,
        {
            "name": "Sunday task",
            "prompt": original_prompt,
            "schedule": "0 9 * * 0",
            "timezone": "Asia/Shanghai",
            "permission_mode": "auto",
            "isolation": "worktree",
            "notification_policy": "failed_runs_only",
        },
        workspace_root=str(root),
    )
    task_id = added.task["id"]
    initial_next_run = added.task["next_run_at"]
    project_file = root / ".minicode" / "scheduled_tasks.json"
    backup_file = tmp_path / "scheduled_tasks.backup.json"
    assert project_file.exists()
    changes_before_fail = changes

    # Replace project scheduled_tasks.json with a directory obstacle to trigger IsADirectoryError
    project_file.replace(backup_file)
    project_file.mkdir()
    with pytest.raises(IsADirectoryError):
        update_scheduled_task(
            scheduler,
            {
                "task_id": task_id,
                "name": "Sunday task",
                "prompt": updated_prompt,
                "schedule": "0 10 * * 1-5",
                "timezone": "Asia/Shanghai",
                "permission_mode": "auto",
                "isolation": "worktree",
                "notification_policy": "failed_runs_only",
            },
            workspace_root=str(root),
        )

    assert not global_file.exists()
    assert changes == changes_before_fail
    live_rows = scheduler.list_tasks(workspace_root=str(root))
    assert len(live_rows) == 1
    assert live_rows[0]["prompt"] == original_prompt
    assert live_rows[0]["schedule"] == "0 9 * * 0"
    assert live_rows[0]["next_run_at"] == initial_next_run
    assert live_rows[0]["notification_policy"] == "failed_runs_only"

    # Remove obstacle and restore previous disk file: live state must still match disk before retrying
    project_file.rmdir()
    backup_file.replace(project_file)
    restored_rows = scheduler.list_tasks(workspace_root=str(root))
    assert restored_rows[0]["prompt"] == original_prompt
    assert restored_rows[0]["next_run_at"] == initial_next_run

    # Retry identical update payload: must succeed cleanly in memory, project file, and fresh reload
    retried = update_scheduled_task(
        scheduler,
        {
            "task_id": task_id,
            "name": "Sunday task",
            "prompt": updated_prompt,
            "schedule": "0 10 * * 1-5",
            "timezone": "Asia/Shanghai",
            "permission_mode": "auto",
            "isolation": "worktree",
            "notification_policy": "failed_runs_only",
        },
        workspace_root=str(root),
    )
    assert changes == changes_before_fail + 1
    assert retried.task["prompt"] == updated_prompt
    assert retried.task["schedule"] == "0 10 * * 1-5"
    persisted = json.loads(project_file.read_text(encoding="utf-8"))
    assert persisted["tasks"][0]["prompt"] == updated_prompt
    assert TaskScheduler().list_tasks(workspace_root=str(root))[0] == retried.task


def test_scheduler_mutation_commit_boundaries_and_trailing_registry_failure(tmp_path, monkeypatch) -> None:
    import json
    from backend.tasks.scheduler import _registry_file

    global_file = tmp_path / "state" / "scheduled_tasks.json"
    monkeypatch.setattr(scheduler_module, "SCHEDULE_FILE", global_file)
    root_a = tmp_path / "project-a"
    root_b = tmp_path / "project-b"
    root_a.mkdir()
    root_b.mkdir()
    scheduler = TaskScheduler()

    # 1. Trailing registry write failure after owning project file commit must keep committed task live
    real_atomic_write = scheduler_module.atomic_write_text

    def fail_registry_write(path, content, encoding="utf-8"):
        if path == _registry_file():
            raise OSError("registry temporarily locked")
        return real_atomic_write(path, content, encoding=encoding)

    monkeypatch.setattr(scheduler_module, "atomic_write_text", fail_registry_write)
    created_a = scheduler.add_task("Project A", "Run A", "0 9 * * *", workspace_root=str(root_a))
    assert len(scheduler.list_tasks(workspace_root=str(root_a))) == 1
    assert (root_a / ".minicode" / "scheduled_tasks.json").exists()
    assert not _registry_file().exists()
    monkeypatch.undo()
    monkeypatch.setattr(scheduler_module, "SCHEDULE_FILE", global_file)

    # 2. Failed add_task / toggle_task / remove_task on owning project store leave _tasks untouched
    file_b = root_b / ".minicode" / "scheduled_tasks.json"
    file_b.mkdir(parents=True)
    with pytest.raises(IsADirectoryError):
        scheduler.add_task("Blocked B", "Never enters memory", "0 9 * * *", workspace_root=str(root_b))
    assert scheduler.list_tasks(workspace_root=str(root_b)) == []

    file_a = root_a / ".minicode" / "scheduled_tasks.json"
    backup_a = tmp_path / "a.backup.json"
    file_a.replace(backup_a)
    file_a.mkdir()
    with pytest.raises(IsADirectoryError):
        scheduler.toggle_task(created_a.id, False, workspace_root=str(root_a))
    assert scheduler.list_tasks(workspace_root=str(root_a))[0]["enabled"] is True

    with pytest.raises(IsADirectoryError):
        scheduler.remove_task(created_a.id, workspace_root=str(root_a))
    assert len(scheduler.list_tasks(workspace_root=str(root_a))) == 1

    file_a.rmdir()
    backup_a.replace(file_a)
    assert scheduler.toggle_task(created_a.id, False, workspace_root=str(root_a)) is True
    assert json.loads(_registry_file().read_text(encoding="utf-8"))["workspace_roots"] == [str(root_a)]



def test_task_configuration_persists_auto_archive_for_successful_runs(tmp_path, monkeypatch) -> None:
    monkeypatch.setattr(scheduler_module, "SCHEDULE_FILE", tmp_path / "global.json")
    root = tmp_path / "project"
    root.mkdir()
    scheduler = TaskScheduler()
    added = add_scheduled_task(scheduler, {
        "name": "Archive runs", "prompt": "Daily check", "schedule": "0 9 * * *",
        "permission_mode": "auto", "kind": "cron", "conversation_id": "", "auto_archive": True,
    }, workspace_root=str(root))
    assert added.task["auto_archive"] is True
    updated = update_scheduled_task(scheduler, {
        "task_id": added.task["id"], "name": "Archive runs", "prompt": "Daily check", "schedule": "0 9 * * *",
        "permission_mode": "auto", "kind": "cron", "conversation_id": "", "auto_archive": False,
    }, workspace_root=str(root))
    assert updated.task["auto_archive"] is False
    preserved = update_scheduled_task(scheduler, {
        "task_id": added.task["id"], "name": "Archive runs", "prompt": "Daily check", "schedule": "0 9 * * *",
        "permission_mode": "auto", "conversation_id": "",
    }, workspace_root=str(root))
    assert preserved.task["auto_archive"] is False
    with pytest.raises(SchedulerServiceError, match="auto_archive"):
        add_scheduled_task(scheduler, {
            "name": "Bad archive", "prompt": "Daily check", "schedule": "0 9 * * *",
            "permission_mode": "auto", "auto_archive": "yes",
        }, workspace_root=str(root))


def test_cross_project_read_failure_publishes_durable_subset_and_retry_only_writes_remaining_project(tmp_path, monkeypatch):
    monkeypatch.setattr(scheduler_module, "SCHEDULE_FILE", tmp_path / "global.json")
    scheduler = TaskScheduler()
    roots = [tmp_path / "first", tmp_path / "second"]
    for index, root in enumerate(roots):
        root.mkdir()
        task = scheduler.add_task(root.name, "Inspect", "0 9 * * *", workspace_root=str(root))
        run = ScheduledTaskRun(id=root.name, task_id=task.id, workspace_root=str(root), status="failed",
            scheduled_at=f"2026-01-01T00:00:0{index}+00:00")
        scheduler._runs[run.id] = run
    scheduler._save()
    calls = []
    scheduler.set_on_change(lambda: calls.append("notified"))
    write = scheduler._write_state_file

    def write_first_only(path, *args):
        if path.is_relative_to(roots[1]):
            raise OSError("locked second project")
        write(path, *args)

    cutoff = int(datetime.now(UTC).timestamp() * 1000)
    with monkeypatch.context() as patch:
        patch.setattr(scheduler, "_write_state_file", write_first_only)
        with pytest.raises(OSError, match="locked second"):
            scheduler.set_runs_read(read_at=cutoff, workspace_root=None)
    assert calls == ["notified"]
    for state in [scheduler, TaskScheduler()]:
        assert state._runs["first"].read_at == cutoff
        assert state._runs["second"].read_at is None
    assert scheduler.set_runs_read(read_at=cutoff, workspace_root=None) == 1
    assert scheduler.set_runs_read(read_at=cutoff, workspace_root=None) == 0
    assert calls == ["notified", "notified"]
    assert TaskScheduler()._runs["second"].read_at == cutoff


def test_legacy_results_inherit_the_chat_cursor_until_read_without_mutating_chat(tmp_path, monkeypatch):
    from backend.conversations.repository import ConversationRepository

    monkeypatch.setattr(scheduler_module, "SCHEDULE_FILE", tmp_path / "global.json")
    repository = ConversationRepository()
    conversation = repository.create_conversation(workspace_root=str(tmp_path), model_selection={"model": "legacy"})
    scheduler = TaskScheduler()
    task = scheduler.add_task("Daily", "Inspect", "0 9 * * *", workspace_root=str(tmp_path))
    old = ScheduledTaskRun.from_dict({"task_id": task.id, "status": "completed",
        "conversation_id": conversation.id, "workspace_root": str(tmp_path)})
    scheduler._runs[old.id] = old
    scheduler._save()
    scheduler = TaskScheduler()

    def counts():
        return scheduler_service.scheduled_unread_counts(scheduler, workspace_root=None)["counts"]

    assert counts() == {}
    summary = repository.get_conversation_summary(conversation.id)
    marked = repository.set_conversation_read_state(conversation.id, True, expected_revision=summary.read_state["revision"])
    assert counts() == {task.id: 1}
    row = scheduler_service.list_scheduled_tasks(scheduler).runs[0]
    assert row["inherits_chat_read_state"] and row["conversation_unread"] and "read_at" not in row
    repository.set_archived(conversation.id, True)
    assert counts() == {}
    assert scheduler.set_runs_read(read_at=int(datetime.now(UTC).timestamp() * 1000), workspace_root=None) == 1
    repository.set_archived(conversation.id, False)
    scheduler = TaskScheduler()
    assert counts() == {}
    row = scheduler_service.list_scheduled_tasks(scheduler).runs[0]
    assert row["read_at"] and row["conversation_unread"] and row["conversation_read_state"] == marked.read_state


def test_scheduled_runs_carry_the_persisted_chat_archive_and_read_state(tmp_path, monkeypatch) -> None:
    import asyncio
    from backend.conversations.repository import ConversationRepository
    from backend.services.scheduler_service import list_scheduled_tasks

    monkeypatch.setattr(scheduler_module, "SCHEDULE_FILE", tmp_path / "global.json")
    root = tmp_path / "project"
    root.mkdir()
    repository = ConversationRepository()
    conversation = repository.create_conversation(title="Report from chat", workspace_root=str(root), model_selection={"model": "archive-test"})

    async def scenario() -> None:
        async def on_fire(task, run):
            return {"status": "completed", "conversation_id": conversation.id, "summary": "Run finished"}

        scheduler = TaskScheduler(on_fire=on_fire)
        task = scheduler.add_task("Daily", "Inspect", "0 9 * * *", workspace_root=str(root))
        run = scheduler.run_now(task.id)
        await scheduler._run_tasks[run.id]
        snapshot = list_scheduled_tasks(scheduler, workspace_root=str(root))
        row = next(item for item in snapshot.runs if item["id"] == run.id)
        assert row["conversation_title"] == "Report from chat"
        assert row["conversation_archived"] is False
        assert isinstance(row["conversation_unread"], bool)
        assert isinstance(row["conversation_read_state"], dict)
        repository.set_archived(conversation.id, True)
        refreshed = list_scheduled_tasks(scheduler, workspace_root=str(root))
        archived_row = next(item for item in refreshed.runs if item["id"] == run.id)
        assert archived_row["conversation_archived"] is True

    asyncio.run(scenario())
