"""
Background task persistence for cross-session recovery.

Saves running background commands below MiniCode's runtime state root so they
survive session restarts. On
startup, scans for orphaned tasks and:
  - If process still alive (PID valid): reconnect
  - If process dead: mark failed and emit notification

Minimal implementation — no full process restore, just state tracking.
"""

import errno
import json
import logging
import os
import psutil
import sys
import threading
import time
import weakref
from collections.abc import Iterable
from contextlib import suppress
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any

from backend.agent.checkpoint import validate_storage_id
from backend.atomic_io import atomic_write_text, file_mutation_locks
from backend.runtime_paths import agent_runtime_root

logger = logging.getLogger(__name__)
_UNSET = object()


@dataclass
class PersistedTaskState:
    """Serializable background task state."""
    task_id: str
    command: str
    description: str
    cwd: str
    pid: int | None
    started_at: float
    timeout_ms: int
    status: str  # "running" | "completed" | "failed" | "interrupted"
    conversation_id: str = ""
    owner_task_id: str = ""
    parent_run_id: str = ""
    process_start_time: float | None = None
    process_group_id: int | None = None
    process_session_id: int | None = None
    owner_pid: int | None = None
    owner_start_time: float | None = None
    cleanup_pending: bool = False
    cleanup_reason: str = ""
    cleanup_requested_at: float | None = None
    cleanup_completed_at: float | None = None
    container_engine: str = ""
    container_ref: str = ""
    container_cidfile: str = ""
    environment_id: str = "local"
    executor_remote: bool = False
    executor_process_id: str = ""
    executor_session_id: str = ""
    network_audit: list[dict] = field(default_factory=list)


@dataclass(frozen=True)
class OwnedTaskCleanupReport:
    """Evidence produced while reconciling one durable task owner."""

    matched_task_ids: tuple[str, ...] = ()
    completed_task_ids: tuple[str, ...] = ()
    pending_task_ids: tuple[str, ...] = ()
    errors: tuple[str, ...] = ()

    @property
    def completed(self) -> bool:
        return not self.pending_task_ids and not self.errors


def _recovery_index_path(base_dir: Path | None = None) -> Path:
    return agent_runtime_root(base_dir) / "background_tasks" / "_recovery_index.json"


def _is_active_task_record(status: str | None, cleanup_pending: Any) -> bool:
    return str(status or "") == "running" or bool(cleanup_pending)


def _load_recovery_index_unlocked(index_path: Path) -> dict[str, Any]:
    empty: dict[str, Any] = {"version": 1, "sessions": {}}
    if not index_path.is_file():
        return empty
    try:
        raw = json.loads(index_path.read_text(encoding="utf-8"))
    except (OSError, ValueError, TypeError, json.JSONDecodeError):
        return empty
    if not isinstance(raw, dict) or raw.get("version") != 1:
        return empty
    raw_sessions = raw.get("sessions")
    if not isinstance(raw_sessions, dict):
        return empty
    sessions: dict[str, dict[str, Any]] = {}
    for sid, entry in raw_sessions.items():
        if not isinstance(sid, str) or not isinstance(entry, dict):
            continue
        try:
            validate_storage_id(sid, field_name="session_id")
        except ValueError:
            continue
        mtime_ns = entry.get("mtime_ns")
        if type(mtime_ns) is not int:
            mtime_ns = -1
        dirty = bool(entry.get("dirty", False)) or mtime_ns < 0
        raw_active = entry.get("active")
        active: dict[str, str] = {}
        if isinstance(raw_active, dict):
            for tid, cid in raw_active.items():
                if isinstance(tid, str) and isinstance(cid, str):
                    active[tid] = cid
        else:
            dirty = True
            mtime_ns = -1
        sessions[sid] = {"mtime_ns": mtime_ns, "dirty": dirty, "active": active}
    return {"version": 1, "sessions": sessions}


def _write_recovery_index_unlocked(index_path: Path, index_data: dict[str, Any]) -> None:
    index_path.parent.mkdir(parents=True, exist_ok=True)
    atomic_write_text(index_path, json.dumps(index_data, separators=(",", ":")))


def _record_index_mutation(
    clean_session_id: str,
    clean_task_id: str,
    active_conversation_id: str | None,
    *,
    base_dir: Path | None,
    tasks_dir: Path,
    dir_existed: bool,
    pre_mtime_ns: int | None,
    post_mtime_ns: int | None,
) -> None:
    try:
        index_path = _recovery_index_path(base_dir)
        if not index_path.parent.exists():
            return
        with file_mutation_locks([index_path]):
            index_data = _load_recovery_index_unlocked(index_path)
            sessions = index_data["sessions"]
            entry = sessions.get(clean_session_id)
            try:
                current_mtime_ns: int | None = tasks_dir.stat().st_mtime_ns
            except OSError:
                current_mtime_ns = None
            if entry is None:
                clean_new_dir = (
                    not dir_existed
                    and post_mtime_ns is not None
                    and current_mtime_ns == post_mtime_ns
                )
                entry = {
                    "mtime_ns": post_mtime_ns if clean_new_dir else -1,
                    "dirty": not clean_new_dir,
                    "active": {},
                }
                sessions[clean_session_id] = entry
            elif (
                not entry.get("dirty")
                and pre_mtime_ns is not None
                and entry.get("mtime_ns") == pre_mtime_ns
                and post_mtime_ns is not None
                and current_mtime_ns == post_mtime_ns
            ):
                entry["mtime_ns"] = post_mtime_ns
            else:
                entry["dirty"] = True
                entry["mtime_ns"] = -1
            if active_conversation_id is not None:
                entry["active"][clean_task_id] = active_conversation_id
            else:
                entry["active"].pop(clean_task_id, None)
            _write_recovery_index_unlocked(index_path, index_data)
    except Exception as exc:
        logger.debug(
            "Failed to update background recovery index for %s/%s: %s",
            clean_session_id,
            clean_task_id,
            exc,
        )


def _scan_session_active_tasks(session_dir: Path) -> tuple[dict[str, str], int]:
    """Scan one changed or unindexed session directory without per-file FileLocks."""
    try:
        mtime_before = session_dir.stat().st_mtime_ns
    except OSError:
        return {}, -1
    active: dict[str, str] = {}
    try:
        with os.scandir(session_dir) as entries:
            for entry in entries:
                if not entry.name.endswith(".json"):
                    continue
                try:
                    if not entry.is_file():
                        continue
                    raw = Path(entry.path).read_bytes()
                    if b"running" not in raw and b"true" not in raw and b"\\u" not in raw:
                        continue
                    data = json.loads(raw.decode("utf-8"))
                    saved = PersistedTaskState(**data)
                except Exception as exc:
                    logger.warning(
                        "Skipping unreadable persisted background task %s: %s",
                        entry.path,
                        exc,
                    )
                    continue
                if _is_active_task_record(saved.status, saved.cleanup_pending):
                    active[saved.task_id] = str(saved.conversation_id or "")
    except OSError as exc:
        logger.warning("Skipping unreadable background task session directory %s: %s", session_dir, exc)
        return {}, -1
    try:
        mtime_after = session_dir.stat().st_mtime_ns
    except OSError:
        return active, -1
    if mtime_after != mtime_before:
        return active, -1
    return active, mtime_after


def get_tasks_dir(session_id: str, base_dir: Path | None = None) -> Path:
    """Return the isolated background-task directory for a session."""
    clean_session_id = validate_storage_id(session_id, field_name="session_id")
    tasks_dir = agent_runtime_root(base_dir) / "background_tasks" / clean_session_id
    tasks_dir.mkdir(parents=True, exist_ok=True)
    return tasks_dir


def save_task(
    session_id: str,
    task_id: str,
    command: str,
    description: str,
    cwd: str,
    pid: int | None,
    started_at: float,
    timeout_ms: int,
    status: str = "running",
    base_dir: Path | None = None,
    conversation_id: str = "",
    owner_task_id: str = "",
    parent_run_id: str = "",
    process_start_time: float | None | object = _UNSET,
    process_group_id: int | None | object = _UNSET,
    process_session_id: int | None | object = _UNSET,
    owner_pid: int | None | object = _UNSET,
    owner_start_time: float | None | object = _UNSET,
    cleanup_pending: bool = False,
    cleanup_reason: str = "",
    cleanup_requested_at: float | None = None,
    cleanup_completed_at: float | None = None,
    container_engine: str = "",
    container_ref: str = "",
    container_cidfile: str = "",
    environment_id: str = "local",
    executor_remote: bool = False,
    executor_process_id: str = "",
    executor_session_id: str = "",
    network_audit: list[dict] | None = None,
) -> Path:
    """Save task state to disk."""
    clean_session_id = validate_storage_id(session_id, field_name="session_id")
    clean_task_id = validate_storage_id(task_id, field_name="task_id")
    resolved_owner_pid: int | None = os.getpid() if owner_pid is _UNSET else owner_pid  # type: ignore[assignment]
    resolved_owner_start_time: float | None = (
        get_process_start_time(resolved_owner_pid)
        if owner_start_time is _UNSET
        else owner_start_time  # type: ignore[assignment]
    )
    resolved_process_start_time: float | None = (
        get_process_start_time(pid)
        if process_start_time is _UNSET
        else process_start_time  # type: ignore[assignment]
    )
    if process_group_id is _UNSET:
        can_probe_group = pid is not None and (
            process_start_time is _UNSET
            or (
                resolved_process_start_time is not None
                and process_identity_matches(pid, resolved_process_start_time) is True
            )
        )
        resolved_process_group_id: int | None = (
            get_process_group_id(pid, owner_pid=resolved_owner_pid)
            if can_probe_group
            else None
        )
    else:
        resolved_process_group_id = process_group_id  # type: ignore[assignment]
    if process_session_id is _UNSET:
        resolved_process_session_id: int | None = (
            get_process_session_id(pid, expected_pgid=resolved_process_group_id)
            if resolved_process_group_id is not None
            else None
        )
    else:
        resolved_process_session_id = process_session_id  # type: ignore[assignment]
    state = PersistedTaskState(
        task_id=task_id,
        command=command,
        description=description,
        cwd=cwd,
        pid=pid,
        started_at=started_at,
        timeout_ms=timeout_ms,
        status=status,
        conversation_id=str(conversation_id or ""),
        owner_task_id=str(owner_task_id or ""),
        parent_run_id=str(parent_run_id or ""),
        process_start_time=resolved_process_start_time,
        process_group_id=resolved_process_group_id,
        process_session_id=resolved_process_session_id,
        owner_pid=resolved_owner_pid,
        owner_start_time=resolved_owner_start_time,
        cleanup_pending=bool(cleanup_pending),
        cleanup_reason=str(cleanup_reason or ""),
        cleanup_requested_at=cleanup_requested_at,
        cleanup_completed_at=cleanup_completed_at,
        container_engine=container_engine,
        container_ref=container_ref,
        container_cidfile=container_cidfile,
        environment_id=environment_id, executor_remote=executor_remote,
        executor_process_id=executor_process_id, executor_session_id=executor_session_id,
        network_audit=list(network_audit or ()),
    )
    dir_existed = (agent_runtime_root(base_dir) / "background_tasks" / clean_session_id).exists()
    tasks_dir = get_tasks_dir(clean_session_id, base_dir)
    task_path = tasks_dir / f"{clean_task_id}.json"
    pre_mtime_ns: int | None = None
    post_mtime_ns: int | None = None
    with file_mutation_locks([task_path]):
        if dir_existed:
            try:
                pre_mtime_ns = tasks_dir.stat().st_mtime_ns
            except OSError:
                pre_mtime_ns = None
        atomic_write_text(task_path, json.dumps(asdict(state), indent=2))
        try:
            post_mtime_ns = tasks_dir.stat().st_mtime_ns
        except OSError:
            post_mtime_ns = None
    active_conv_id = (
        state.conversation_id
        if _is_active_task_record(state.status, state.cleanup_pending)
        else None
    )
    _record_index_mutation(
        clean_session_id,
        clean_task_id,
        active_conv_id,
        base_dir=base_dir,
        tasks_dir=tasks_dir,
        dir_existed=dir_existed,
        pre_mtime_ns=pre_mtime_ns,
        post_mtime_ns=post_mtime_ns,
    )
    logger.debug(f"Task persisted: {task_path}")
    return task_path


def load_task(session_id: str, task_id: str, base_dir: Path | None = None) -> PersistedTaskState | None:
    """Load task state from disk."""
    clean_task_id = validate_storage_id(task_id, field_name="task_id")
    tasks_dir = get_tasks_dir(session_id, base_dir)
    task_path = tasks_dir / f"{clean_task_id}.json"
    with file_mutation_locks([task_path]):
        if not task_path.exists():
            return None
        with open(task_path, encoding="utf-8") as f:
            data = json.load(f)
        return PersistedTaskState(**data)


def find_persisted_task_for_conversation(
    conversation_id: str,
    task_id: str,
    *,
    preferred_session_ids: Iterable[str] = (),
    base_dir: Path | None = None,
) -> tuple[str, PersistedTaskState] | None:
    """Resolve one persisted background task across owner sessions for the same conversation."""
    clean_conversation_id = str(conversation_id or "").strip()
    if not clean_conversation_id:
        return None
    clean_task_id = validate_storage_id(task_id, field_name="task_id")
    checked_sessions: set[str] = set()
    for raw_session_id in preferred_session_ids:
        session_id = str(raw_session_id or "").strip()
        if not session_id or session_id in checked_sessions:
            continue
        checked_sessions.add(session_id)
        try:
            saved = load_task(session_id, clean_task_id, base_dir=base_dir)
        except (OSError, ValueError, TypeError, json.JSONDecodeError) as exc:
            logger.debug("Skipping unreadable task %s for session %s: %s", clean_task_id, session_id, exc)
            continue
        if saved is not None and saved.conversation_id == clean_conversation_id:
            return session_id, saved

    tasks_root = agent_runtime_root(base_dir) / "background_tasks"
    if not tasks_root.exists():
        return None
    for child in sorted(tasks_root.iterdir(), key=lambda entry: entry.name):
        if not child.is_dir() or child.name in checked_sessions:
            continue
        try:
            validate_storage_id(child.name, field_name="session_id")
        except ValueError:
            continue
        candidate_path = child / f"{clean_task_id}.json"
        if not candidate_path.is_file():
            continue
        checked_sessions.add(child.name)
        try:
            saved = load_task(child.name, clean_task_id, base_dir=base_dir)
        except (OSError, ValueError, TypeError, json.JSONDecodeError) as exc:
            logger.debug("Skipping unreadable task %s for session %s: %s", clean_task_id, child.name, exc)
            continue
        if saved is not None and saved.conversation_id == clean_conversation_id:
            return child.name, saved
    return None


def delete_task(session_id: str, task_id: str, base_dir: Path | None = None) -> None:
    """Delete task state file."""
    clean_session_id = validate_storage_id(session_id, field_name="session_id")
    clean_task_id = validate_storage_id(task_id, field_name="task_id")
    tasks_root = agent_runtime_root(base_dir) / "background_tasks"
    dir_existed = (tasks_root / clean_session_id).exists()
    if not dir_existed:
        return
    tasks_dir = get_tasks_dir(clean_session_id, base_dir)
    task_path = tasks_dir / f"{clean_task_id}.json"
    deleted = False
    pre_mtime_ns: int | None = None
    post_mtime_ns: int | None = None
    with file_mutation_locks([task_path]):
        if task_path.exists():
            try:
                pre_mtime_ns = tasks_dir.stat().st_mtime_ns
            except OSError:
                pre_mtime_ns = None
            task_path.unlink()
            deleted = True
            try:
                post_mtime_ns = tasks_dir.stat().st_mtime_ns
            except OSError:
                post_mtime_ns = None
            logger.debug(f"Task deleted: {task_path}")
    if deleted:
        _record_index_mutation(
            clean_session_id,
            clean_task_id,
            None,
            base_dir=base_dir,
            tasks_dir=tasks_dir,
            dir_existed=True,
            pre_mtime_ns=pre_mtime_ns,
            post_mtime_ns=post_mtime_ns,
        )


def list_persisted_tasks(session_id: str, base_dir: Path | None = None) -> list[PersistedTaskState]:
    """List all persisted tasks for this session."""
    tasks_dir = get_tasks_dir(session_id, base_dir)
    tasks = []
    for task_file in tasks_dir.glob("*.json"):
        try:
            with file_mutation_locks([task_file]):
                with open(task_file, encoding="utf-8") as f:
                    data = json.load(f)
            tasks.append(PersistedTaskState(**data))
        except Exception as exc:
            # A malformed durable owner record is not disposable metadata. It
            # may describe a live process whose identity cannot be verified;
            # abort reconciliation so the caller reports an uncertain cleanup
            # state instead of silently leaving an orphan behind.
            raise RuntimeError(
                f"Persisted background task record is unreadable: {task_file}"
            ) from exc
    return tasks


def is_process_alive(pid: int | None) -> bool | None:
    """Return liveness, or None when the OS denies observation."""
    if pid is None:
        return False
    try:
        proc = psutil.Process(pid)
        return proc.status() != psutil.STATUS_ZOMBIE
    except psutil.AccessDenied:
        return None
    except (psutil.NoSuchProcess, psutil.ZombieProcess):
        return False


def get_process_start_time(pid: int | None) -> float | None:
    if pid is None:
        return None
    try:
        return float(psutil.Process(pid).create_time())
    except (psutil.NoSuchProcess, psutil.AccessDenied, psutil.ZombieProcess):
        return None


def process_identity_matches(pid: int | None, expected_start_time: float | None) -> bool | None:
    """Distinguish a fenced match/mismatch from an unobservable identity."""
    if pid is None or expected_start_time is None:
        return False
    try:
        proc = psutil.Process(pid)
        if proc.status() == psutil.STATUS_ZOMBIE:
            return False
        actual = float(proc.create_time())
    except psutil.AccessDenied:
        return None
    except (psutil.NoSuchProcess, psutil.ZombieProcess):
        return False
    return abs(actual - expected_start_time) < 0.01


def get_process_group_id(pid: int | None, *, owner_pid: int | None = None) -> int | None:
    """Return the dedicated POSIX PGID when ``pid`` leads its own process group."""
    if os.name == "nt" or pid is None or isinstance(pid, bool) or pid <= 0:
        return None
    try:
        pgid = os.getpgid(pid)
    except OSError:
        return None
    if pgid != pid:
        return None
    try:
        if pgid == os.getpgid(os.getpid()):
            return None
    except OSError:
        pass
    if owner_pid is not None and not isinstance(owner_pid, bool) and owner_pid > 0:
        try:
            if pgid == os.getpgid(owner_pid):
                return None
        except OSError:
            pass
    return pgid


def get_process_session_id(pid: int | None, *, expected_pgid: int | None = None) -> int | None:
    """Return the dedicated POSIX session ID when ``pid`` leads its own session."""
    if (
        os.name == "nt"
        or not hasattr(os, "getsid")
        or pid is None
        or isinstance(pid, bool)
        or pid <= 0
    ):
        return None
    try:
        sid = os.getsid(pid)
    except OSError:
        return None
    if sid != pid or (expected_pgid is not None and sid != expected_pgid):
        return None
    try:
        if sid == os.getsid(os.getpid()):
            return None
    except OSError:
        pass
    return sid


def _list_process_group_pids(pgid: int) -> list[int] | None:
    if os.name == "nt" or pgid <= 0:
        return []
    if sys.platform == "darwin":
        from backend.subprocesses import _macos_process_group_members

        try:
            return _macos_process_group_members(pgid)
        except ProcessLookupError:
            return []
        except PermissionError:
            return None
        except OSError as exc:
            if exc.errno == errno.ESRCH:
                return []
            return None
    members: list[int] = []
    try:
        for proc in psutil.process_iter(["pid"]):
            candidate_pid = getattr(proc, "pid", None)
            if not candidate_pid or candidate_pid <= 0:
                continue
            try:
                if os.getpgid(int(candidate_pid)) == pgid:
                    members.append(int(candidate_pid))
            except (ProcessLookupError, psutil.NoSuchProcess):
                continue
            except (PermissionError, psutil.AccessDenied, OSError):
                continue
    except (PermissionError, psutil.AccessDenied):
        return None
    return members


def _fenced_group_members(
    task: PersistedTaskState,
    *,
    allow_implicit_pid_group: bool = False,
) -> tuple[list[psutil.Process] | None, bool]:
    """Return fenced live members of ``task``'s process group and legacy-group flag."""
    if os.name == "nt":
        return [], False
    explicit = task.process_group_id is not None
    pgid = (
        task.process_group_id
        if explicit
        else (
            task.pid
            if allow_implicit_pid_group
            and task.pid is not None
            and task.process_start_time is not None
            else None
        )
    )
    if pgid is None or pgid <= 0:
        return [], False
    try:
        if pgid == os.getpgid(os.getpid()):
            return [], False
    except OSError:
        pass
    if task.pid is not None and pgid == task.pid:
        leader_alive = is_process_alive(task.pid)
        if leader_alive is None:
            return None, False
        if leader_alive is True:
            if task.process_start_time is None:
                return [], False
            leader_matches = process_identity_matches(task.pid, task.process_start_time)
            if leader_matches is None:
                return None, False
            if leader_matches is False:
                return [], False

    member_pids = _list_process_group_pids(pgid)
    if member_pids is None:
        return None, False

    self_pid = os.getpid()
    matched: list[psutil.Process] = []
    seen_pids: set[int] = set()
    for raw_member_pid in member_pids:
        member_pid = int(raw_member_pid)
        if member_pid in seen_pids:
            continue
        seen_pids.add(member_pid)
        if member_pid <= 0 or member_pid == self_pid or member_pid == task.owner_pid:
            continue
        try:
            if os.getpgid(member_pid) != pgid:
                continue
        except ProcessLookupError:
            continue
        except PermissionError:
            return None, False
        except OSError:
            continue
        if explicit and task.process_session_id is not None and hasattr(os, "getsid"):
            try:
                if os.getsid(member_pid) != task.process_session_id:
                    continue
            except ProcessLookupError:
                continue
            except PermissionError:
                return None, False
            except OSError:
                continue
        try:
            proc = psutil.Process(member_pid)
            if proc.status() == psutil.STATUS_ZOMBIE:
                continue
            actual_start = float(proc.create_time())
        except (psutil.NoSuchProcess, psutil.ZombieProcess):
            continue
        except psutil.AccessDenied:
            return None, False
        if task.process_start_time is not None:
            if member_pid == task.pid:
                if abs(actual_start - task.process_start_time) >= 0.01:
                    continue
            elif actual_start < task.process_start_time - 0.5:
                continue
        matched.append(proc)

    if matched and not explicit:
        return matched, True
    return matched, False


def _collect_owned_processes(task: PersistedTaskState) -> list[psutil.Process] | None:
    """Collect live fenced descendants/group members plus live leader (leader last)."""
    by_pid: dict[int, psutil.Process] = {}
    leader_pid = task.pid
    leader_match = process_identity_matches(leader_pid, task.process_start_time)
    if leader_match is None:
        return None
    if leader_match is True and leader_pid is not None:
        try:
            leader = psutil.Process(int(leader_pid))
            for desc in leader.children(recursive=True):
                if desc.status() != psutil.STATUS_ZOMBIE:
                    by_pid.setdefault(desc.pid, desc)
            if leader.status() != psutil.STATUS_ZOMBIE:
                by_pid.setdefault(leader.pid, leader)
        except psutil.AccessDenied:
            return None
        except (psutil.NoSuchProcess, psutil.ZombieProcess):
            pass
        if task.process_group_id is None and os.name != "nt":
            live_pgid = get_process_group_id(int(leader_pid), owner_pid=task.owner_pid)
            if live_pgid is not None:
                implicit_members, _ = _fenced_group_members(
                    PersistedTaskState(**{**asdict(task), "process_group_id": live_pgid}),
                    allow_implicit_pid_group=False,
                )
                if implicit_members is None:
                    return None
                for member in implicit_members:
                    by_pid.setdefault(member.pid, member)
    if task.process_group_id is not None:
        group_members, _ = _fenced_group_members(task, allow_implicit_pid_group=False)
        if group_members is None:
            return None
        for member in group_members:
            by_pid.setdefault(member.pid, member)
    ordered = [proc for pid, proc in by_pid.items() if pid != leader_pid]
    if leader_pid is not None and leader_pid in by_pid:
        ordered.append(by_pid[leader_pid])
    return ordered


def child_is_live(task: PersistedTaskState) -> bool | None:
    """Whether the recorded child or its fenced group descendants still run.

    A record written before process fencing has no ``process_start_time``, so
    identity cannot be proven. Such a PID must still count as live: reporting it
    as gone would claim a cleanup that never happened.
    """
    if task.pid is None and task.process_group_id is None:
        return False
    if task.pid is not None:
        direct_live = (
            process_identity_matches(task.pid, task.process_start_time)
            if task.process_start_time is not None
            else is_process_alive(task.pid)
        )
        if direct_live is None or direct_live is True:
            return direct_live
    members, _ = _fenced_group_members(task, allow_implicit_pid_group=True)
    if members is None:
        return None
    return bool(members)


def _terminate_owned_process(task: PersistedTaskState) -> bool:
    """Terminate the fenced process tree/group and report whether it fully exited."""
    leader_match = process_identity_matches(task.pid, task.process_start_time)
    if leader_match is None:
        return False
    if not leader_match and task.pid is not None and task.process_start_time is None:
        return is_process_alive(task.pid) is False
    if task.process_group_id is None and leader_match is not True:
        legacy_members, legacy_unproven = _fenced_group_members(
            task,
            allow_implicit_pid_group=True,
        )
        if legacy_members is None or legacy_unproven:
            return False
        return True
    targets = _collect_owned_processes(task)
    if targets is None:
        return False
    if not targets:
        return True
    try:
        for candidate in targets:
            with suppress(psutil.NoSuchProcess, psutil.ZombieProcess):
                candidate.terminate()
        _, alive = psutil.wait_procs(targets, timeout=3)
        survivors = _collect_owned_processes(task)
        if survivors is None:
            return False
        kill_deadline = time.monotonic() + 1.0
        while alive or survivors:
            pending_by_pid: dict[int, psutil.Process] = {}
            for proc in (*alive, *survivors):
                pending_by_pid[proc.pid] = proc
            if not pending_by_pid:
                break
            for candidate in pending_by_pid.values():
                with suppress(psutil.NoSuchProcess, psutil.ZombieProcess):
                    candidate.kill()
            _, remaining = psutil.wait_procs(list(pending_by_pid.values()), timeout=0.2)
            survivors = _collect_owned_processes(task)
            if survivors is None:
                return False
            alive = remaining
            if not alive and not survivors:
                break
            if time.monotonic() >= kill_deadline:
                return False
        final_leader_alive = is_process_alive(task.pid)
        if final_leader_alive is None:
            return False
        if final_leader_alive is True:
            final_leader_match = process_identity_matches(task.pid, task.process_start_time)
            if final_leader_match is not False:
                return False
        final_survivors = _collect_owned_processes(task)
        return final_survivors == []
    except psutil.AccessDenied:
        return False
    except (psutil.NoSuchProcess, psutil.ZombieProcess):
        final_leader_alive = is_process_alive(task.pid)
        if final_leader_alive is None:
            return False
        if final_leader_alive is True and process_identity_matches(task.pid, task.process_start_time) is not False:
            return False
        final_survivors = _collect_owned_processes(task)
        return final_survivors == []


class _ReconcileLock:
    """Weak-referenceable mutex wrapper so per-task locks self-GC when idle."""

    __slots__ = ("_lock", "__weakref__")

    def __init__(self) -> None:
        self._lock = threading.Lock()

    def acquire(self, blocking: bool = True, timeout: float = -1) -> bool:
        return self._lock.acquire(blocking, timeout)

    def release(self) -> None:
        self._lock.release()

    def locked(self) -> bool:
        return self._lock.locked()

    def __enter__(self) -> "_ReconcileLock":
        self._lock.acquire()
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        self._lock.release()


_TASK_RECONCILE_LOCKS_GUARD = threading.Lock()
_TASK_RECONCILE_LOCKS: weakref.WeakValueDictionary[tuple[str, str], _ReconcileLock] = (
    weakref.WeakValueDictionary()
)


def _task_reconcile_lock(tasks_dir: Path, task_id: str) -> _ReconcileLock:
    clean_task_id = validate_storage_id(task_id, field_name="task_id")
    key = (str(tasks_dir), clean_task_id)
    with _TASK_RECONCILE_LOCKS_GUARD:
        lock = _TASK_RECONCILE_LOCKS.get(key)
        if lock is None:
            lock = _ReconcileLock()
            _TASK_RECONCILE_LOCKS[key] = lock
        return lock


def _reconcile_orphaned_task_locked(
    session_id: str,
    task_id: str,
    *,
    base_dir: Path | None = None,
    require_dead_owner: bool = False,
) -> PersistedTaskState | None:
    task = load_task(session_id, task_id, base_dir)
    if task is None:
        return None
    legacy_record = task.owner_pid is None or task.owner_start_time is None
    owner_alive = process_identity_matches(task.owner_pid, task.owner_start_time)
    child_alive = child_is_live(task)
    if require_dead_owner:
        if not (task.status == "running" or task.cleanup_pending):
            return None
        # Only a dead or legacy unowned record may be reaped across sessions.
        if not legacy_record and owner_alive is True:
            return None
    else:
        orphaned_record = (
            (task.status == "running" or task.cleanup_pending)
            and (
                # A legacy record carries no owner fence, so this process cannot
                # claim it; otherwise the owner or the child must be gone.
                legacy_record
                or owner_alive is not True
                or ((task.pid is not None or task.process_group_id is not None) and child_alive is not True)
            )
        )
        if not orphaned_record:
            return None

    if task.executor_remote:
        if (
            task.status == "interrupted"
            and task.cleanup_pending
            and task.cleanup_reason == "executor_session_unavailable"
        ):
            return None
        payload = asdict(task)
        payload.update(
            status="interrupted",
            cleanup_pending=True,
            cleanup_reason="executor_session_unavailable",
            cleanup_requested_at=task.cleanup_requested_at or time.time(),
            cleanup_completed_at=None,
        )
        save_task(session_id=session_id, base_dir=base_dir, **payload)
        return load_task(session_id, task.task_id, base_dir)

    cleanup_requested_at = time.time()
    cleanup_completed = True
    cleanup_reason = "background_owner_exited"
    if owner_alive is None or child_alive is None:
        cleanup_completed = False
        cleanup_reason = "process_identity_unavailable"
    elif legacy_record and child_alive:
        # The old record has no owner/process start identity, so the
        # child cannot be killed safely without risking PID reuse. It
        # is nevertheless no longer an owned running task. Mark the
        # uncertainty durably instead of leaving it as `running`.
        cleanup_completed = False
        cleanup_reason = "legacy_process_identity_unavailable"
    elif not legacy_record and child_alive:
        leader_matches = process_identity_matches(task.pid, task.process_start_time)
        legacy_unproven_group = False
        if task.process_group_id is None and leader_matches is not True:
            legacy_members, legacy_unproven_group = _fenced_group_members(
                task,
                allow_implicit_pid_group=True,
            )
            if legacy_members is None:
                cleanup_completed = False
                cleanup_reason = "process_identity_unavailable"
        if cleanup_completed and legacy_unproven_group:
            cleanup_completed = False
            cleanup_reason = "legacy_process_group_identity_unavailable"
        elif cleanup_completed:
            cleanup_completed = _terminate_owned_process(task)
            if not cleanup_completed:
                cleanup_reason = "owned_process_survived_reaper"
    if task.container_ref and owner_alive is not None and child_alive is not None:
        from backend.sandbox.runner import cleanup_owned_container

        container_removed = cleanup_owned_container(task.container_engine, task.container_ref, task.container_cidfile)
        cleanup_completed = cleanup_completed and container_removed
        if not container_removed:
            cleanup_reason = "container_cleanup_pending"
    save_task(
        session_id=session_id,
        task_id=task.task_id,
        command=task.command,
        description=task.description,
        cwd=task.cwd,
        pid=task.pid,
        started_at=task.started_at,
        timeout_ms=task.timeout_ms,
        status="interrupted",
        base_dir=base_dir,
        conversation_id=task.conversation_id,
        owner_task_id=task.owner_task_id,
        parent_run_id=task.parent_run_id,
        environment_id=task.environment_id,
        executor_remote=task.executor_remote,
        executor_process_id=task.executor_process_id,
        executor_session_id=task.executor_session_id,
        network_audit=task.network_audit,
        process_start_time=task.process_start_time,
        process_group_id=task.process_group_id,
        process_session_id=task.process_session_id,
        owner_pid=task.owner_pid,
        owner_start_time=task.owner_start_time,
        cleanup_pending=not cleanup_completed,
        cleanup_reason=cleanup_reason,
        cleanup_requested_at=cleanup_requested_at,
        cleanup_completed_at=(time.time() if cleanup_completed else None),
        container_engine=task.container_engine,
        container_ref=task.container_ref,
        container_cidfile=task.container_cidfile,
    )
    recovered = load_task(session_id, task.task_id, base_dir)
    if recovered is None:
        raise RuntimeError(
            f"Recovered background task {task.task_id!r} disappeared after commit"
        )
    return recovered


def _reconcile_orphaned_task(
    session_id: str,
    task_id: str,
    *,
    base_dir: Path | None = None,
    require_dead_owner: bool = False,
) -> PersistedTaskState | None:
    tasks_dir = get_tasks_dir(session_id, base_dir)
    with _task_reconcile_lock(tasks_dir, task_id):
        return _reconcile_orphaned_task_locked(
            session_id,
            task_id,
            base_dir=base_dir,
            require_dead_owner=require_dead_owner,
        )


def cleanup_orphaned_tasks(session_id: str, base_dir: Path | None = None) -> list[PersistedTaskState]:
    """
    Scan persisted tasks and fence records whose owning MiniCode process ended.

    A surviving child PID is not attachable: the old process owned its pipes and
    completion callback. Keeping it as "running" makes the UI lie and can leave
    a command mutating the workspace without an owner. Such children are
    terminated only when their PID start identity still matches the persisted
    identity, then the record becomes ``interrupted``.
    """
    orphaned = []
    for task in list_persisted_tasks(session_id, base_dir):
        recovered = _reconcile_orphaned_task(
            session_id,
            task.task_id,
            base_dir=base_dir,
            require_dead_owner=False,
        )
        if recovered is not None:
            orphaned.append(recovered)
    return orphaned


def cleanup_orphaned_tasks_for_conversation(
    conversation_id: str,
    *,
    base_dir: Path | None = None,
) -> list[PersistedTaskState]:
    """Reap persisted dead-owner tasks for one conversation across prior sessions."""
    clean_conversation_id = str(conversation_id or "").strip()
    if not clean_conversation_id:
        return []
    tasks_root = agent_runtime_root(base_dir) / "background_tasks"
    if not tasks_root.exists():
        return []

    index_path = _recovery_index_path(base_dir)
    candidates: list[tuple[str, str]] = []
    with file_mutation_locks([index_path]):
        index_data = _load_recovery_index_unlocked(index_path)
        sessions = index_data["sessions"]
        live_session_ids: set[str] = set()
        session_dirs: list[tuple[str, Path, int]] = []
        dirty_index = False
        try:
            with os.scandir(tasks_root) as entries:
                for entry in entries:
                    try:
                        if not entry.is_dir():
                            continue
                        validate_storage_id(entry.name, field_name="session_id")
                        mtime_ns = entry.stat().st_mtime_ns
                    except (OSError, ValueError):
                        continue
                    live_session_ids.add(entry.name)
                    session_dirs.append((entry.name, Path(entry.path), mtime_ns))
        except OSError:
            return []

        for stale_sid in [sid for sid in sessions if sid not in live_session_ids]:
            sessions.pop(stale_sid, None)
            dirty_index = True

        for sid, session_dir, dir_mtime_ns in sorted(session_dirs, key=lambda item: item[0]):
            cached = sessions.get(sid)
            if (
                cached is not None
                and not cached.get("dirty")
                and cached.get("mtime_ns") == dir_mtime_ns
            ):
                active_map = cached["active"]
            else:
                active_map, scanned_mtime_ns = _scan_session_active_tasks(session_dir)
                sessions[sid] = {
                    "mtime_ns": scanned_mtime_ns,
                    "dirty": scanned_mtime_ns < 0,
                    "active": active_map,
                }
                dirty_index = True
            for tid, cid in sorted(active_map.items()):
                if cid == clean_conversation_id:
                    candidates.append((sid, tid))

        if dirty_index or not index_path.is_file():
            _write_recovery_index_unlocked(index_path, index_data)

    orphaned: list[PersistedTaskState] = []
    for sid, tid in candidates:
        recovered = _reconcile_orphaned_task(
            sid,
            tid,
            base_dir=base_dir,
            require_dead_owner=True,
        )
        if recovered is not None:
            orphaned.append(recovered)
    return orphaned


def reconcile_persisted_task(
    session_id: str,
    task_id: str,
    *,
    base_dir: Path | None = None,
) -> tuple[PersistedTaskState | None, bool, bool]:
    """Reconcile one persisted task on explicit stop; report (task, stopped, foreign_live_owner)."""
    clean_task_id = validate_storage_id(task_id, field_name="task_id")
    tasks_dir = get_tasks_dir(session_id, base_dir)
    with _task_reconcile_lock(tasks_dir, clean_task_id):
        saved = load_task(session_id, clean_task_id, base_dir=base_dir)
        if saved is None:
            return None, False, False
        if saved.status != "running" and not saved.cleanup_pending:
            return saved, False, False
        legacy_record = saved.owner_pid is None or saved.owner_start_time is None
        owner_alive = process_identity_matches(saved.owner_pid, saved.owner_start_time)
        if not legacy_record and owner_alive is True:
            return saved, False, True
        recovered = _reconcile_orphaned_task_locked(
            session_id,
            clean_task_id,
            base_dir=base_dir,
            require_dead_owner=True,
        )
        if recovered is None:
            return saved, False, False
        return recovered, not recovered.cleanup_pending, False


def reconcile_owned_tasks(
    session_id: str,
    *,
    owner_task_ids: set[str] | None = None,
    parent_run_ids: set[str] | None = None,
    base_dir: Path | None = None,
    owner_terminal: bool = False,
) -> OwnedTaskCleanupReport:
    """Reap background processes durably attributed to a dead agent owner.

    A PID is actionable only when its persisted process start time still
    matches. Records owned by another live MiniCode process remain pending.
    Malformed records make the result uncertain instead of being skipped and
    accidentally producing a false cleanup completion.
    """

    clean_owner_ids = {str(value or "").strip() for value in owner_task_ids or set() if str(value or "").strip()}
    clean_parent_ids = {str(value or "").strip() for value in parent_run_ids or set() if str(value or "").strip()}
    if not clean_owner_ids and not clean_parent_ids:
        return OwnedTaskCleanupReport()

    tasks_dir = get_tasks_dir(session_id, base_dir)
    matched: list[str] = []
    completed: list[str] = []
    pending: list[str] = []
    errors: list[str] = []

    for task_file in sorted(tasks_dir.glob("*.json")):
        try:
            task_lock = _task_reconcile_lock(tasks_dir, task_file.stem)
        except ValueError as exc:
            errors.append(f"{task_file.name}: {exc}")
            continue
        with task_lock:
            try:
                with file_mutation_locks([task_file]):
                    data = json.loads(task_file.read_text(encoding="utf-8"))
                task = PersistedTaskState(**data)
            except Exception as exc:
                errors.append(f"{task_file.name}: {exc}")
                continue

            if task.owner_task_id not in clean_owner_ids and task.parent_run_id not in clean_parent_ids:
                continue
            matched.append(task.task_id)
            if task.executor_remote:
                # A host PID cannot prove the remote session or process is gone.
                # Retain its exact original logical IDs without reconnecting a
                # replacement environment or claiming an unobserved termination.
                pending.append(task.task_id)
                continue

            legacy_owner = task.owner_pid is None or task.owner_start_time is None
            owner_alive = process_identity_matches(task.owner_pid, task.owner_start_time)
            child_alive = child_is_live(task)
            if owner_alive is None or child_alive is None:
                pending.append(task.task_id)
                continue
            if owner_alive and not owner_terminal:
                pending.append(task.task_id)
                continue
            if legacy_owner and child_alive:
                # A live legacy PID has no owner/process fencing strong enough to
                # authorize termination.
                pending.append(task.task_id)
                continue
            leader_matches = process_identity_matches(task.pid, task.process_start_time)
            if leader_matches is None:
                pending.append(task.task_id)
                continue
            legacy_unproven_group = False
            if task.process_group_id is None and leader_matches is not True:
                legacy_members, legacy_unproven_group = _fenced_group_members(
                    task,
                    allow_implicit_pid_group=True,
                )
                if legacy_members is None:
                    pending.append(task.task_id)
                    continue
            if child_alive and (
                task.process_start_time is None
                or legacy_unproven_group
                or (not leader_matches and task.process_group_id is None)
            ):
                # The PID/group still has live descendants without strong enough
                # fencing to authorize termination. Report unfinished cleanup
                # instead of claiming one.
                pending.append(task.task_id)
                continue

            cleanup_completed = _terminate_owned_process(task) if child_alive else True
            if task.container_ref:
                from backend.sandbox.runner import cleanup_owned_container

                container_removed = cleanup_owned_container(task.container_engine, task.container_ref, task.container_cidfile)
                cleanup_completed = cleanup_completed and container_removed
            cleanup_reason = (
                "agent_owner_exited"
                if cleanup_completed
                else "owned_process_survived_reaper"
            )
            try:
                save_task(
                    session_id=session_id,
                    task_id=task.task_id,
                    command=task.command,
                    description=task.description,
                    cwd=task.cwd,
                    pid=task.pid,
                    started_at=task.started_at,
                    timeout_ms=task.timeout_ms,
                    status="interrupted" if task.status == "running" else task.status,
                    base_dir=base_dir,
                    conversation_id=task.conversation_id,
                    owner_task_id=task.owner_task_id,
                    parent_run_id=task.parent_run_id,
                    environment_id=task.environment_id,
                    executor_remote=task.executor_remote,
                    executor_process_id=task.executor_process_id,
                    executor_session_id=task.executor_session_id,
                    network_audit=task.network_audit,
                    process_start_time=task.process_start_time,
                    process_group_id=task.process_group_id,
                    process_session_id=task.process_session_id,
                    owner_pid=task.owner_pid,
                    owner_start_time=task.owner_start_time,
                    cleanup_pending=not cleanup_completed,
                    cleanup_reason=cleanup_reason,
                    cleanup_requested_at=task.cleanup_requested_at or time.time(),
                    cleanup_completed_at=time.time() if cleanup_completed else None,
                    container_engine=task.container_engine,
                    container_ref=task.container_ref,
                    container_cidfile=task.container_cidfile,
                )
            except Exception as exc:
                errors.append(f"{task.task_id}: {exc}")
                continue
            if cleanup_completed:
                completed.append(task.task_id)
            else:
                pending.append(task.task_id)

    return OwnedTaskCleanupReport(
        matched_task_ids=tuple(matched),
        completed_task_ids=tuple(completed),
        pending_task_ids=tuple(pending),
        errors=tuple(errors),
    )
