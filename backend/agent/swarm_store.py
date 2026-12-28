"""Durable SQLite store for the shared multi-agent task board."""

from __future__ import annotations

import json
import logging
import sqlite3
import threading
import time
import weakref
from contextlib import closing, contextmanager
from hashlib import sha256
from pathlib import Path
from backend.atomic_io import file_mutation_locks
from backend.agent.runtime_records import _string_list, epoch_ms
from typing import Any, Callable, Iterator
from uuid import uuid4
from backend.agent.swarm_migrations import (
    MIGRATION_REPORT_KEY,
    LegacySwarmMigrator,
    SchemaMigration,
    SchemaMigrationRunner,
)

SCHEMA_VERSION = 7
SCHEMA_MIGRATIONS = (
    SchemaMigration(1, """
        CREATE TABLE IF NOT EXISTS metadata (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS scope_counters (
            conversation_id TEXT PRIMARY KEY,
            high_water INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS messages (
            message_id TEXT PRIMARY KEY,
            conversation_id TEXT NOT NULL,
            sender_id TEXT NOT NULL,
            recipient_id TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            seq INTEGER NOT NULL,
            payload_json TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_messages_scope_seq ON messages(conversation_id, seq);
        CREATE INDEX IF NOT EXISTS idx_messages_sender ON messages(sender_id);
        CREATE INDEX IF NOT EXISTS idx_messages_recipient ON messages(recipient_id);
        CREATE TABLE IF NOT EXISTS tasks (
            task_id TEXT PRIMARY KEY,
            conversation_id TEXT NOT NULL,
            assignee TEXT NOT NULL,
            status TEXT NOT NULL,
            team_name TEXT NOT NULL,
            updated_at INTEGER NOT NULL,
            seq INTEGER NOT NULL,
            payload_json TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_tasks_scope_updated ON tasks(conversation_id, updated_at DESC);
        CREATE INDEX IF NOT EXISTS idx_tasks_assignee ON tasks(assignee);
        CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
        CREATE INDEX IF NOT EXISTS idx_tasks_team ON tasks(team_name);
        CREATE TABLE IF NOT EXISTS task_outputs (
            output_id TEXT PRIMARY KEY,
            task_id TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE CASCADE,
            created_at INTEGER NOT NULL,
            seq INTEGER NOT NULL,
            payload_json TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_task_outputs_task_seq ON task_outputs(task_id, seq);
        CREATE TABLE IF NOT EXISTS task_dependencies (
            blocker_task_id TEXT NOT NULL,
            blocked_task_id TEXT NOT NULL,
            PRIMARY KEY (blocker_task_id, blocked_task_id)
        );
        CREATE INDEX IF NOT EXISTS idx_task_dependencies_blocked ON task_dependencies(blocked_task_id);
        CREATE TABLE IF NOT EXISTS teams (
            team_id TEXT PRIMARY KEY,
            conversation_id TEXT NOT NULL,
            team_name TEXT NOT NULL,
            updated_at INTEGER NOT NULL,
            seq INTEGER NOT NULL,
            payload_json TEXT NOT NULL,
            UNIQUE (conversation_id, team_name)
        );
        CREATE INDEX IF NOT EXISTS idx_teams_scope_updated ON teams(conversation_id, updated_at DESC);
        CREATE INDEX IF NOT EXISTS idx_teams_name ON teams(team_name);
    """),
    SchemaMigration(2, """
        CREATE TABLE IF NOT EXISTS agent_runs (
            run_id TEXT PRIMARY KEY,
            conversation_id TEXT NOT NULL,
            parent_run_id TEXT NOT NULL,
            task_id TEXT NOT NULL,
            status TEXT NOT NULL,
            updated_at INTEGER NOT NULL,
            payload_json TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_agent_runs_conversation ON agent_runs(conversation_id, updated_at DESC);
        CREATE INDEX IF NOT EXISTS idx_agent_runs_parent ON agent_runs(parent_run_id);
        CREATE INDEX IF NOT EXISTS idx_agent_runs_task ON agent_runs(task_id);
        CREATE INDEX IF NOT EXISTS idx_agent_runs_status ON agent_runs(status);
    """),
    SchemaMigration(3, """
        CREATE TABLE IF NOT EXISTS subagent_runs (
            subagent_id TEXT PRIMARY KEY,
            parent_run_id TEXT NOT NULL,
            task_id TEXT NOT NULL,
            workflow_id TEXT NOT NULL,
            status TEXT NOT NULL,
            updated_at INTEGER NOT NULL,
            payload_json TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_subagent_runs_parent ON subagent_runs(parent_run_id, updated_at DESC);
        CREATE INDEX IF NOT EXISTS idx_subagent_runs_task ON subagent_runs(task_id);
        CREATE INDEX IF NOT EXISTS idx_subagent_runs_workflow ON subagent_runs(workflow_id);
        CREATE INDEX IF NOT EXISTS idx_subagent_runs_status ON subagent_runs(status);
        CREATE TABLE IF NOT EXISTS subagent_results (
            subagent_id TEXT PRIMARY KEY,
            status TEXT NOT NULL,
            completed_at INTEGER NOT NULL,
            payload_json TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_subagent_results_status ON subagent_results(status);
    """),
    SchemaMigration(4, """
        ALTER TABLE agent_runs ADD COLUMN owner_token TEXT NOT NULL DEFAULT '';
        ALTER TABLE subagent_runs ADD COLUMN owner_token TEXT NOT NULL DEFAULT '';
        ALTER TABLE subagent_runs ADD COLUMN agent_path TEXT NOT NULL DEFAULT '';
        ALTER TABLE subagent_runs ADD COLUMN mailbox_epoch INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE subagent_results ADD COLUMN owner_token TEXT NOT NULL DEFAULT '';
        ALTER TABLE subagent_results ADD COLUMN agent_path TEXT NOT NULL DEFAULT '';
        ALTER TABLE subagent_results ADD COLUMN mailbox_epoch INTEGER NOT NULL DEFAULT 0;
        CREATE INDEX IF NOT EXISTS idx_agent_runs_owner ON agent_runs(owner_token);
        CREATE INDEX IF NOT EXISTS idx_subagent_runs_owner ON subagent_runs(owner_token);
        CREATE TABLE IF NOT EXISTS runtime_leases (
            runtime_instance_id TEXT PRIMARY KEY,
            owner_token TEXT NOT NULL UNIQUE,
            process_id INTEGER NOT NULL,
            process_start_identity TEXT NOT NULL,
            heartbeat_at INTEGER NOT NULL,
            expires_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_runtime_leases_expiry ON runtime_leases(expires_at);
    """),
    SchemaMigration(5, """
        CREATE TABLE IF NOT EXISTS mailbox_deliveries (
            message_id TEXT NOT NULL REFERENCES messages(message_id) ON DELETE CASCADE,
            participant_id TEXT NOT NULL,
            mailbox_epoch INTEGER NOT NULL,
            status TEXT NOT NULL,
            claim_owner TEXT NOT NULL DEFAULT '',
            claim_token TEXT NOT NULL DEFAULT '',
            claimed_at INTEGER NOT NULL DEFAULT 0,
            lease_expires_at INTEGER NOT NULL DEFAULT 0,
            acked_at INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (message_id, participant_id, mailbox_epoch)
        );
        CREATE INDEX IF NOT EXISTS idx_mailbox_deliveries_claim
            ON mailbox_deliveries(participant_id, mailbox_epoch, status, lease_expires_at);
        CREATE INDEX IF NOT EXISTS idx_mailbox_deliveries_owner
            ON mailbox_deliveries(claim_owner, claim_token);
    """),
    SchemaMigration(6, """
        CREATE TABLE IF NOT EXISTS lifecycle_response_fences (
            response_kind TEXT NOT NULL,
            participant_id TEXT NOT NULL,
            mailbox_epoch INTEGER NOT NULL,
            request_id TEXT NOT NULL,
            target_id TEXT NOT NULL DEFAULT '',
            reservation_token TEXT NOT NULL,
            status TEXT NOT NULL,
            reserved_at INTEGER NOT NULL,
            lease_expires_at INTEGER NOT NULL,
            delivered_at INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (response_kind, participant_id, mailbox_epoch, request_id)
        );
        CREATE INDEX IF NOT EXISTS idx_lifecycle_response_fences_lease
            ON lifecycle_response_fences(status, lease_expires_at);
    """),
    SchemaMigration(7, """
        ALTER TABLE messages ADD COLUMN message_kind TEXT NOT NULL DEFAULT '';
        ALTER TABLE messages ADD COLUMN correlation_id TEXT NOT NULL DEFAULT '';
        CREATE INDEX IF NOT EXISTS idx_messages_lifecycle
            ON messages(conversation_id, message_kind, correlation_id, seq DESC);
    """),
)


def _new_id(prefix: str) -> str:
    return f"{prefix}_{uuid4().hex[:12]}"




def _json(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), sort_keys=True)


def _message_lifecycle_index(content: Any) -> tuple[str, str]:
    try:
        payload = json.loads(str(content or ""))
    except (TypeError, ValueError):
        return "", ""
    if not isinstance(payload, dict):
        return "", ""
    kind = str(payload.get("type") or "").strip()
    correlation_id = str(
        payload.get("requestId") or payload.get("request_id") or ""
    ).strip()
    return kind, correlation_id


logger = logging.getLogger(__name__)

MAILBOX_MESSAGE_LEASE_MS = 30_000


class SubagentResourceOwnershipError(RuntimeError):
    """A departed execution no longer owns the exact resource it would retire."""


class FileSwarmStore:
    """SQLite/WAL task, message, and team store.

    The historical class name remains the public API so callers do not need a
    migration layer. One writer belongs to this store; readers use short
    connections. Writes acquire SQLite's transaction lock with ``BEGIN IMMEDIATE``.
    """

    def __init__(self, root: Path) -> None:
        self.root = Path(root)
        self.path = self.root / "swarm.sqlite3"
        if not (self.root.exists() and self.root.is_file()):
            self.root.mkdir(parents=True, exist_ok=True)
        # Telemetry counters (process-lifetime, not persisted).
        self._busy_retries: int = 0
        self._write_count: int = 0
        self._migration_duration_ms: float = 0.0
        self._writer_lock = threading.Lock()
        self.recovered_backup_dir: Path | None = None
        self._writer = self._open_initial_writer()
        self._close_writer = weakref.finalize(self, self._writer.close)
        try:
            self._initialize()
        except sqlite3.Error as exc:
            from backend.sqlite_recovery import (
                SqliteLockContentionError,
                backup_runtime_db_for_fresh_start,
                is_sqlite_corruption_error,
                is_sqlite_lock_error,
            )

            self.close()
            if is_sqlite_lock_error(exc):
                raise SqliteLockContentionError(self.path, str(exc)) from exc
            if not is_sqlite_corruption_error(exc, self.path):
                raise
            backup_dir, _backups = backup_runtime_db_for_fresh_start(self.path, reason=str(exc))
            self.recovered_backup_dir = backup_dir
            self._writer = self._connect(check_same_thread=False)
            self._close_writer = weakref.finalize(self, self._writer.close)
            try:
                self._initialize()
            except BaseException:
                self.close()
                raise
        except BaseException:
            self.close()
            raise

    def _open_initial_writer(self) -> sqlite3.Connection:
        from backend.sqlite_recovery import open_recoverable_sqlite

        def _init_schema_probe(connection: sqlite3.Connection) -> None:
            connection.execute("PRAGMA foreign_keys = ON")
            connection.execute("PRAGMA synchronous = FULL")
            connection.execute("PRAGMA journal_mode = WAL")

        connection, backup_dir = open_recoverable_sqlite(
            self.path,
            initializer=_init_schema_probe,
            connect_kwargs={"timeout": 5.0, "check_same_thread": False},
        )
        self.recovered_backup_dir = backup_dir
        return connection

    def _connect(self, *, check_same_thread: bool = True) -> sqlite3.Connection:
        connection = sqlite3.connect(self.path, timeout=5.0, check_same_thread=check_same_thread)
        connection.row_factory = sqlite3.Row
        connection.execute("PRAGMA busy_timeout = 5000")
        connection.execute("PRAGMA foreign_keys = ON")
        # synchronous is connection-scoped. Set it on every short-lived
        # connection instead of relying on SQLite's compile-time default.
        connection.execute("PRAGMA synchronous = FULL")
        return connection

    def close(self) -> None:
        with self._writer_lock:
            self._close_writer()

    def __enter__(self) -> FileSwarmStore:
        return self

    def __exit__(self, *_exc) -> None:
        self.close()

    @contextmanager
    def _write(self) -> Iterator[sqlite3.Connection]:
        # A connection is never borrowed by concurrent transactions. Keeping
        # the writer alive also keeps WAL alive between short read operations,
        # avoiding a checkpoint and WAL recreation for every runtime fact.
        with self._writer_lock:
            connection = self._writer
            self._write_count += 1
            max_retries = 3
            try:
                for attempt in range(max_retries + 1):
                    try:
                        connection.execute("BEGIN IMMEDIATE")
                        break
                    except sqlite3.OperationalError as exc:
                        if attempt < max_retries and "locked" in str(exc).lower():
                            self._busy_retries += 1
                            logger.debug("SQLite busy retry %d: %s", attempt + 1, exc)
                            time.sleep(0.05 * (attempt + 1))
                            continue
                        raise
                yield connection
                connection.commit()
            except BaseException:
                connection.rollback()
                raise

    def _initialize(self) -> None:
        connection = self._connect()
        try:
            connection.execute("PRAGMA journal_mode = WAL")
            connection.execute("PRAGMA synchronous = FULL")
            connection.execute("BEGIN IMMEDIATE")
            version = SchemaMigrationRunner(SCHEMA_MIGRATIONS).run(connection)
            if version != SCHEMA_VERSION:
                raise RuntimeError(f"schema migration stopped at v{version}, expected v{SCHEMA_VERSION}")
            SchemaMigrationRunner.record_or_verify(connection, SCHEMA_VERSION)
            rows = connection.execute(
                "SELECT message_id, payload_json FROM messages WHERE message_kind = ''"
            ).fetchall()
            for row in rows:
                try:
                    payload = json.loads(row["payload_json"])
                except (TypeError, json.JSONDecodeError):
                    continue
                kind, correlation_id = _message_lifecycle_index(
                    payload.get("content") if isinstance(payload, dict) else ""
                )
                if kind:
                    connection.execute(
                        "UPDATE messages SET message_kind = ?, correlation_id = ? WHERE message_id = ?",
                        (kind, correlation_id, row["message_id"]),
                    )
            connection.commit()
        finally:
            connection.close()
        migration_start = time.monotonic()
        self._import_legacy_json()
        self._migration_duration_ms = (time.monotonic() - migration_start) * 1000.0

    def wal_diagnostics(self) -> dict[str, Any]:
        """Return WAL mode, file-size, and telemetry diagnostics.

        Useful when multi-agent coordination produces lock contention or
        stale-read symptoms. The inspection does not trigger a WAL checkpoint.
        """
        conn = self._connect()
        try:
            journal_mode = conn.execute("PRAGMA journal_mode").fetchone()
            busy_timeout = conn.execute("PRAGMA busy_timeout").fetchone()
            synchronous = conn.execute("PRAGMA synchronous").fetchone()
            page_size = conn.execute("PRAGMA page_size").fetchone()
            # Table row counts for a quick health snapshot
            tables = ["tasks", "agent_runs", "subagent_runs", "messages", "mailbox_deliveries", "teams"]
            counts: dict[str, int] = {}
            for t in tables:
                try:
                    row = conn.execute(f"SELECT COUNT(*) FROM {t}").fetchone()
                    counts[t] = int(row[0]) if row else 0
                except Exception:
                    counts[t] = -1
            # File sizes on disk
            db_size = self._file_size(self.path)
            wal_size = self._file_size(Path(str(self.path) + "-wal"))
            shm_size = self._file_size(Path(str(self.path) + "-shm"))
            # Freelist pages (wasted space that VACUUM would reclaim)
            freelist = conn.execute("PRAGMA freelist_count").fetchone()
            return {
                "journal_mode": str(journal_mode[0]) if journal_mode else "unknown",
                "busy_timeout_ms": int(busy_timeout[0]) if busy_timeout else -1,
                "synchronous": str(synchronous[0]) if synchronous else "unknown",
                "page_size": int(page_size[0]) if page_size else -1,
                "freelist_pages": int(freelist[0]) if freelist else -1,
                "file_sizes": {
                    "db_bytes": db_size,
                    "wal_bytes": wal_size,
                    "shm_bytes": shm_size,
                },
                "table_row_counts": counts,
                "telemetry": {
                    "write_count": self._write_count,
                    "busy_retries": self._busy_retries,
                    "migration_duration_ms": round(self._migration_duration_ms, 2),
                },
                "db_path": str(self.path),
            }
        finally:
            conn.close()

    @staticmethod
    def _file_size(path: Path) -> int:
        try:
            return path.stat().st_size
        except OSError:
            return 0

    def claim_runtime_lease(
        self,
        *,
        runtime_instance_id: str,
        requested_owner_token: str,
        process_id: int,
        process_start_identity: str,
        now_ms: int,
        ttl_ms: int,
    ) -> dict[str, Any]:
        """Claim an expiring runtime lease or reuse this process's lease.

        ``runtime_instance_id`` is stable within one MiniCode process. The
        opaque owner token is the fencing value stored on every mutable run.
        A live lease owned by a different process cannot be stolen.
        """
        instance_id = str(runtime_instance_id or "").strip()
        requested = str(requested_owner_token or "").strip()
        start_identity = str(process_start_identity or "").strip()
        if not instance_id or not requested:
            raise ValueError("runtime lease requires instance id and owner token")
        expires_at = int(now_ms) + max(1_000, int(ttl_ms))
        with self._write() as connection:
            row = connection.execute(
                "SELECT * FROM runtime_leases WHERE runtime_instance_id = ?",
                (instance_id,),
            ).fetchone()
            if row is not None:
                same_process = bool(
                    start_identity
                    and int(row["process_id"]) == int(process_id)
                    and str(row["process_start_identity"] or "") == start_identity
                )
                if same_process:
                    owner_token = str(row["owner_token"])
                    connection.execute(
                        """
                        UPDATE runtime_leases
                        SET heartbeat_at = ?, expires_at = ?
                        WHERE runtime_instance_id = ? AND owner_token = ?
                        """,
                        (int(now_ms), expires_at, instance_id, owner_token),
                    )
                    return {
                        "acquired": True,
                        "reused": True,
                        "runtime_instance_id": instance_id,
                        "owner_token": owner_token,
                        "process_id": int(process_id),
                        "process_start_identity": start_identity,
                        "heartbeat_at": int(now_ms),
                        "expires_at": expires_at,
                    }
                if int(row["expires_at"]) > int(now_ms):
                    return {
                        "acquired": False,
                        "reused": False,
                        **dict(row),
                    }
            connection.execute(
                """
                INSERT INTO runtime_leases(
                    runtime_instance_id, owner_token, process_id,
                    process_start_identity, heartbeat_at, expires_at
                ) VALUES (?, ?, ?, ?, ?, ?)
                ON CONFLICT(runtime_instance_id) DO UPDATE SET
                    owner_token = excluded.owner_token,
                    process_id = excluded.process_id,
                    process_start_identity = excluded.process_start_identity,
                    heartbeat_at = excluded.heartbeat_at,
                    expires_at = excluded.expires_at
                """,
                (
                    instance_id,
                    requested,
                    int(process_id),
                    start_identity,
                    int(now_ms),
                    expires_at,
                ),
            )
        return {
            "acquired": True,
            "reused": False,
            "runtime_instance_id": instance_id,
            "owner_token": requested,
            "process_id": int(process_id),
            "process_start_identity": start_identity,
            "heartbeat_at": int(now_ms),
            "expires_at": expires_at,
        }

    def heartbeat_runtime_lease(
        self,
        *,
        runtime_instance_id: str,
        owner_token: str,
        process_id: int,
        process_start_identity: str,
        now_ms: int,
        ttl_ms: int,
    ) -> bool:
        expires_at = int(now_ms) + max(1_000, int(ttl_ms))
        with self._write() as connection:
            cursor = connection.execute(
                """
                UPDATE runtime_leases
                SET heartbeat_at = ?, expires_at = ?
                WHERE runtime_instance_id = ? AND owner_token = ?
                  AND process_id = ? AND process_start_identity = ?
                """,
                (
                    int(now_ms),
                    expires_at,
                    str(runtime_instance_id or "").strip(),
                    str(owner_token or "").strip(),
                    int(process_id),
                    str(process_start_identity or "").strip(),
                ),
            )
            return cursor.rowcount == 1

    def list_runtime_leases(self) -> list[dict[str, Any]]:
        with closing(self._connect()) as connection:
            rows = connection.execute(
                "SELECT * FROM runtime_leases ORDER BY runtime_instance_id"
            ).fetchall()
        return [dict(row) for row in rows]

    def release_runtime_lease(self, *, runtime_instance_id: str, owner_token: str) -> bool:
        with self._write() as connection:
            cursor = connection.execute(
                """
                DELETE FROM runtime_leases
                WHERE runtime_instance_id = ? AND owner_token = ?
                """,
                (
                    str(runtime_instance_id or "").strip(),
                    str(owner_token or "").strip(),
                ),
            )
            return cursor.rowcount == 1

    def upsert_agent_run(
        self,
        payload: dict[str, Any],
        *,
        expected_owner_token: str | None = None,
        allow_takeover_terminal: bool = False,
    ) -> dict[str, Any] | None:
        record = dict(payload)
        run_id = str(record.get("run_id") or "").strip()
        if not run_id:
            raise ValueError("agent run requires run_id")
        owner_token = str(record.get("runtime_owner_token") or "").strip()
        with self._write() as connection:
            cursor = connection.execute(
                """
                INSERT INTO agent_runs(
                    run_id, conversation_id, parent_run_id, task_id,
                    status, updated_at, payload_json, owner_token
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(run_id) DO UPDATE SET
                    conversation_id = excluded.conversation_id,
                    parent_run_id = excluded.parent_run_id,
                    task_id = excluded.task_id,
                    status = excluded.status,
                    updated_at = excluded.updated_at,
                    payload_json = excluded.payload_json,
                    owner_token = excluded.owner_token
                WHERE ? IS NULL
                   OR agent_runs.owner_token = ?
                   OR (? = 1 AND agent_runs.status != 'running')
                """,
                (
                    run_id,
                    str(record.get("conversation_id") or ""),
                    str(record.get("parent_run_id") or ""),
                    str(record.get("task_id") or ""),
                    str(record.get("status") or "running"),
                    epoch_ms(),
                    _json(record),
                    owner_token,
                    expected_owner_token,
                    str(expected_owner_token or ""),
                    1 if allow_takeover_terminal else 0,
                ),
            )
        return record if cursor.rowcount == 1 else None

    def get_agent_run(self, run_id: str) -> dict[str, Any] | None:
        with closing(self._connect()) as connection:
            row = connection.execute(
                "SELECT payload_json FROM agent_runs WHERE run_id = ?",
                (run_id.strip(),),
            ).fetchone()
        return json.loads(row["payload_json"]) if row is not None else None

    def list_agent_runs(
        self,
        *,
        conversation_id: str = "",
        status: str = "",
    ) -> list[dict[str, Any]]:
        clauses: list[str] = []
        values: list[Any] = []
        if conversation_id:
            clauses.append("conversation_id = ?")
            values.append(conversation_id)
        if status:
            clauses.append("status = ?")
            values.append(status)
        where = f"WHERE {' AND '.join(clauses)}" if clauses else ""
        with closing(self._connect()) as connection:
            rows = connection.execute(
                f"""
                SELECT payload_json FROM agent_runs
                {where}
                ORDER BY updated_at DESC, run_id
                """,
                values,
            ).fetchall()
        return [json.loads(row["payload_json"]) for row in rows]

    def latest_main_run(self, conversation_id: str) -> dict[str, Any] | None:
        with closing(self._connect()) as connection:
            rows = connection.execute(
                "SELECT payload_json FROM agent_runs WHERE conversation_id = ? AND parent_run_id = '' ORDER BY rowid DESC",
                (conversation_id,),
            ).fetchall()
        records = [json.loads(row["payload_json"]) for row in rows]
        return max(
            (record for record in records if str(record.get("role") or "main") == "main"),
            key=lambda record: int(record.get("started_at") or 0), default=None,
        )

    def upsert_subagent(
        self,
        payload: dict[str, Any],
        *,
        expected_owner_token: str | None = None,
        allow_takeover_terminal: bool = False,
    ) -> dict[str, Any] | None:
        record = dict(payload)
        subagent_id = str(record.get("subagent_id") or "").strip()
        if not subagent_id:
            raise ValueError("subagent run requires subagent_id")
        owner_token = str(record.get("runtime_owner_token") or "").strip()
        agent_path = str(record.get("agent_path") or "").strip()
        mailbox_epoch = max(0, int(record.get("mailbox_epoch") or 0))
        previous = self.get_subagent(subagent_id)
        resource_paths = [Path(item["resource_id"]) for source in (record, previous or {})
            for item in source.get("cleanup_resources", []) if item["resource_kind"] == "worktree"]
        with file_mutation_locks(resource_paths), self._write() as connection:
            cursor = connection.execute(
                """
                INSERT INTO subagent_runs(
                    subagent_id, parent_run_id, task_id, workflow_id,
                    status, updated_at, payload_json, owner_token,
                    agent_path, mailbox_epoch
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(subagent_id) DO UPDATE SET
                    parent_run_id = excluded.parent_run_id,
                    task_id = excluded.task_id,
                    workflow_id = excluded.workflow_id,
                    status = excluded.status,
                    updated_at = excluded.updated_at,
                    payload_json = excluded.payload_json,
                    owner_token = excluded.owner_token,
                    agent_path = excluded.agent_path,
                    mailbox_epoch = excluded.mailbox_epoch
                WHERE ? IS NULL
                   OR subagent_runs.owner_token = ?
                   OR (? = 1 AND subagent_runs.status NOT IN ('pending', 'running'))
                """,
                (
                    subagent_id,
                    str(record.get("parent_run_id") or ""),
                    str(record.get("task_id") or ""),
                    str(record.get("workflow_id") or ""),
                    str(record.get("status") or "running"),
                    epoch_ms(),
                    _json(record),
                    owner_token,
                    agent_path,
                    mailbox_epoch,
                    expected_owner_token,
                    str(expected_owner_token or ""),
                    1 if allow_takeover_terminal else 0,
                ),
            )
        return record if cursor.rowcount == 1 else None

    def list_subagents(
        self,
        *,
        parent_run_id: str = "",
        status: str = "",
    ) -> list[dict[str, Any]]:
        clauses: list[str] = []
        values: list[Any] = []
        if parent_run_id:
            clauses.append("parent_run_id = ?")
            values.append(parent_run_id)
        if status:
            clauses.append("status = ?")
            values.append(status)
        where = f"WHERE {' AND '.join(clauses)}" if clauses else ""
        with closing(self._connect()) as connection:
            rows = connection.execute(
                f"""
                SELECT payload_json FROM subagent_runs
                {where}
                ORDER BY updated_at DESC, subagent_id
                """,
                values,
            ).fetchall()
        return [json.loads(row["payload_json"]) for row in rows]

    def active_subagent_snapshot(self) -> list[dict[str, Any]]:
        """Read global work blockers without loading child prompts or transcripts."""
        with closing(self._connect()) as connection:
            rows = connection.execute(
                """
                SELECT subagent_id, status,
                       json_extract(payload_json, '$.cleanup_pending') AS cleanup_pending
                FROM subagent_runs
                WHERE status IN ('pending', 'running')
                   OR json_extract(payload_json, '$.cleanup_pending') = 1
                ORDER BY subagent_id
                """
            ).fetchall()
        return [
            {"id": row["subagent_id"], "status": row["status"],
             "cleanup_pending": bool(row["cleanup_pending"])}
            for row in rows
        ]

    def upgrade_legacy_worktree_owner(self, expected: dict[str, Any]) -> dict[str, Any]:
        """Upgrade one exact owner/incarnation without replacing other state."""
        from backend.agent.worktree_owner_upgrade import upgrade_legacy_worktree_owners

        paths = [Path(item["resource_id"]) for item in expected["cleanup_resources"] if item["resource_kind"] == "worktree"]
        with file_mutation_locks(paths), self._write() as connection:
            row = connection.execute("SELECT payload_json FROM subagent_runs WHERE subagent_id = ?", (expected["subagent_id"],)).fetchone()
            if row is None:
                raise SubagentResourceOwnershipError("Worktree owner disappeared before its schema upgrade")
            current = json.loads(row["payload_json"])
            if any(current[key] != expected[key] for key in ("runtime_owner_token", "agent_path", "mailbox_epoch")):
                raise SubagentResourceOwnershipError("Worktree owner changed before its schema upgrade")

            def read_run(run_id):
                run = connection.execute("SELECT payload_json FROM agent_runs WHERE run_id = ?", (run_id,)).fetchone()
                return json.loads(run["payload_json"]) if run is not None else None

            if upgrade_legacy_worktree_owners(current, journal_root=self.root.parent / "sidechains", read_run=read_run,
                    states={"active", "retiring", "continuation", "retained"}):
                connection.execute("UPDATE subagent_runs SET payload_json = ?, updated_at = ? WHERE subagent_id = ?",
                    (_json(current), epoch_ms(), current["subagent_id"]))
            return current

    def get_subagent(self, subagent_id: str) -> dict[str, Any] | None:
        clean_id = str(subagent_id or "").strip()
        if not clean_id:
            return None
        with closing(self._connect()) as connection:
            row = connection.execute(
                "SELECT payload_json FROM subagent_runs WHERE subagent_id = ?",
                (clean_id,),
            ).fetchone()
        if row is None:
            return None
        payload = json.loads(row["payload_json"])
        return payload if isinstance(payload, dict) else None

    @staticmethod
    def read_subagent_with_parent(path: Path, subagent_id: str) -> tuple[dict[str, Any], str] | None:
        """Read a direct child and its parent run's conversation in one snapshot.

        A cold inspector must neither migrate the store nor claim a worker lease.
        Never substitute the root conversation for a missing intermediate parent.
        """
        if path.is_symlink() or not path.is_file():
            return None
        with closing(sqlite3.connect(path.absolute().as_uri() + "?mode=ro", uri=True)) as connection:
            row = connection.execute(
                """SELECT child.payload_json, parent.run_id, parent.conversation_id
                   FROM subagent_runs AS child JOIN agent_runs AS parent
                     ON parent.run_id = child.parent_run_id
                   WHERE child.subagent_id = ?""", (subagent_id,),
            ).fetchone()
        if row is None:
            return None
        payload = json.loads(row[0])
        if not isinstance(payload, dict) or payload.get("subagent_id") != subagent_id or payload.get("parent_run_id") != row[1]:
            return None
        return payload, row[2]

    def upsert_subagent_result(
        self,
        payload: dict[str, Any],
        *,
        expected_owner_token: str | None = None,
        agent_path: str = "",
        mailbox_epoch: int = 0,
    ) -> dict[str, Any] | None:
        record = dict(payload)
        subagent_id = str(record.get("subagent_id") or "").strip()
        if not subagent_id:
            raise ValueError("subagent result requires subagent_id")
        owner_token = str(expected_owner_token or record.get("runtime_owner_token") or "").strip()
        expected_path = str(agent_path or record.get("agent_path") or "").strip()
        expected_epoch = max(0, int(mailbox_epoch or record.get("mailbox_epoch") or 0))
        with self._write() as connection:
            if expected_owner_token is not None:
                current = connection.execute(
                    """
                    SELECT 1 FROM subagent_runs
                    WHERE subagent_id = ? AND owner_token = ?
                      AND agent_path = ? AND mailbox_epoch = ?
                    """,
                    (subagent_id, owner_token, expected_path, expected_epoch),
                ).fetchone()
                if current is None:
                    return None
            cursor = connection.execute(
                """
                INSERT INTO subagent_results(
                    subagent_id, status, completed_at, payload_json,
                    owner_token, agent_path, mailbox_epoch
                ) VALUES (?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(subagent_id) DO UPDATE SET
                    status = excluded.status,
                    completed_at = excluded.completed_at,
                    payload_json = excluded.payload_json,
                    owner_token = excluded.owner_token,
                    agent_path = excluded.agent_path,
                    mailbox_epoch = excluded.mailbox_epoch
                """,
                (
                    subagent_id,
                    str(record.get("status") or ""),
                    int(record.get("completed_at") or epoch_ms()),
                    _json(record),
                    owner_token,
                    expected_path,
                    expected_epoch,
                ),
            )
        return record if cursor.rowcount == 1 else None

    def get_subagent_result(self, subagent_id: str) -> dict[str, Any] | None:
        with closing(self._connect()) as connection:
            row = connection.execute(
                "SELECT payload_json FROM subagent_results WHERE subagent_id = ?",
                (subagent_id,),
            ).fetchone()
        return json.loads(row["payload_json"]) if row is not None else None

    def delete_subagent_result(
        self,
        subagent_id: str,
        *,
        expected_owner_token: str | None = None,
    ) -> bool:
        with self._write() as connection:
            if expected_owner_token is not None:
                owner = connection.execute(
                    "SELECT owner_token FROM subagent_runs WHERE subagent_id = ?",
                    (subagent_id,),
                ).fetchone()
                if owner is None or str(owner["owner_token"] or "") != str(expected_owner_token):
                    return False
            cursor = connection.execute(
                "DELETE FROM subagent_results WHERE subagent_id = ?",
                (subagent_id,),
            )
            return cursor.rowcount > 0

    def get_legacy_migration_report(self) -> dict[str, Any] | None:
        with closing(self._connect()) as connection:
            row = connection.execute(
                "SELECT value FROM metadata WHERE key = ?",
                (MIGRATION_REPORT_KEY,),
            ).fetchone()
        return json.loads(row["value"]) if row is not None else None

    def recover_runtime_state(
        self,
        *,
        interrupted_at: int,
        summary: str,
        current_instance_id: str,
        current_owner_token: str,
        current_process_id: int,
        current_process_start_identity: str,
        active_owner_tokens: set[str],
        hydration_limit: int = 1000,
    ) -> dict[str, list[dict[str, Any]]]:
        with closing(self._connect()) as reader:
            resources = [json.loads(row["payload_json"]) for row in reader.execute(
                "SELECT payload_json FROM subagent_runs WHERE status IN ('pending', 'running') OR json_extract(payload_json, '$.cleanup_pending') = 1").fetchall()]
        resource_paths = [Path(item["resource_id"]) for record in resources
            for item in record.get("cleanup_resources", []) if item["resource_kind"] == "worktree"]
        with file_mutation_locks(resource_paths), self._write() as connection:
            retained_limit = max(1, min(int(hydration_limit), 10_000))
            run_rows = [
                *connection.execute(
                    """
                    SELECT run_id, owner_token, payload_json FROM agent_runs
                    WHERE status = 'running'
                       OR json_extract(payload_json, '$.cleanup_pending') = 1
                    ORDER BY updated_at DESC, run_id
                    """
                ).fetchall(),
                *connection.execute(
                    """
                    SELECT run_id, owner_token, payload_json FROM agent_runs
                    WHERE status != 'running'
                      AND json_extract(payload_json, '$.cleanup_pending') IS NOT 1
                    ORDER BY updated_at DESC, run_id
                    LIMIT ?
                    """,
                    (retained_limit,),
                ).fetchall(),
            ]
            runs: list[dict[str, Any]] = []
            for row in run_rows:
                payload = json.loads(row["payload_json"])
                previous_owner_token = str(row["owner_token"] or "")
                owner_is_active = bool(
                    previous_owner_token and previous_owner_token in active_owner_tokens
                )
                if payload.get("status") == "running" and not owner_is_active:
                    payload.update({
                        "status": "interrupted",
                        "phase": "final",
                        "completed_at": interrupted_at,
                        "summary": summary,
                        "runtime_instance_id": current_instance_id,
                        "runtime_process_id": int(current_process_id),
                        "runtime_process_start_identity": current_process_start_identity,
                        "runtime_owner_token": current_owner_token,
                        "cleanup_pending": True,
                        "cleanup_reason": "runtime_interrupted",
                        "cleanup_requested_at": interrupted_at,
                        "cleanup_completed_at": None,
                    })
                    cursor = connection.execute(
                        """
                        UPDATE agent_runs
                        SET status = 'interrupted', updated_at = ?, payload_json = ?,
                            owner_token = ?
                        WHERE run_id = ? AND status = 'running' AND owner_token = ?
                        """,
                        (
                            interrupted_at,
                            _json(payload),
                            current_owner_token,
                            row["run_id"],
                            previous_owner_token,
                        ),
                    )
                    if cursor.rowcount != 1:
                        latest = connection.execute(
                            "SELECT payload_json FROM agent_runs WHERE run_id = ?",
                            (row["run_id"],),
                        ).fetchone()
                        payload = json.loads(latest["payload_json"])
                runs.append(payload)

            subagent_rows = [
                *connection.execute(
                    """
                    SELECT subagent_id, owner_token, agent_path, mailbox_epoch, payload_json
                    FROM subagent_runs
                    WHERE status IN ('pending', 'running')
                       OR json_extract(payload_json, '$.cleanup_pending') = 1
                       OR EXISTS (SELECT 1 FROM json_each(payload_json, '$.cleanup_resources') resource
                                  WHERE json_extract(resource.value, '$.state') = 'continuation')
                    ORDER BY updated_at DESC, subagent_id
                    """
                ).fetchall(),
                *connection.execute(
                    """
                    SELECT subagent_id, owner_token, agent_path, mailbox_epoch, payload_json
                    FROM subagent_runs
                    WHERE status NOT IN ('pending', 'running')
                      AND json_extract(payload_json, '$.cleanup_pending') IS NOT 1
                      AND NOT EXISTS (SELECT 1 FROM json_each(payload_json, '$.cleanup_resources') resource
                                      WHERE json_extract(resource.value, '$.state') = 'continuation')
                    ORDER BY updated_at DESC, subagent_id
                    LIMIT ?
                    """,
                    (retained_limit,),
                ).fetchall(),
            ]
            subagents: list[dict[str, Any]] = []
            for row in subagent_rows:
                payload = json.loads(row["payload_json"])
                previous_owner_token = str(row["owner_token"] or "")
                owner_is_active = bool(
                    previous_owner_token and previous_owner_token in active_owner_tokens
                )
                if payload.get("status") in {"pending", "running"} and not owner_is_active:
                    never_started = payload["status"] == "pending"
                    payload.update({
                        "status": "interrupted",
                        "completed_at": interrupted_at,
                        "result_summary": "Interrupted before the queued subagent started." if never_started else summary,
                        "runtime_instance_id": current_instance_id,
                        "runtime_process_id": int(current_process_id),
                        "runtime_process_start_identity": current_process_start_identity,
                        "runtime_owner_token": current_owner_token,
                        "cleanup_pending": not never_started,
                        "cleanup_reason": "interrupted_before_start" if never_started else "runtime_interrupted",
                        "cleanup_requested_at": interrupted_at,
                        "cleanup_completed_at": None,
                    })
                    agent_path = str(payload.get("agent_path") or row["agent_path"] or "")
                    mailbox_epoch = max(
                        0,
                        int(payload.get("mailbox_epoch") or row["mailbox_epoch"] or 0),
                    )
                    cursor = connection.execute(
                        """
                        UPDATE subagent_runs
                        SET status = 'interrupted', updated_at = ?, payload_json = ?,
                            owner_token = ?, agent_path = ?, mailbox_epoch = ?
                        WHERE subagent_id = ? AND status IN ('pending', 'running') AND owner_token = ?
                        """,
                        (
                            interrupted_at,
                            _json(payload),
                            current_owner_token,
                            agent_path,
                            mailbox_epoch,
                            row["subagent_id"],
                            previous_owner_token,
                        ),
                    )
                    if cursor.rowcount != 1:
                        latest = connection.execute(
                            "SELECT payload_json FROM subagent_runs WHERE subagent_id = ?",
                            (row["subagent_id"],),
                        ).fetchone()
                        payload = json.loads(latest["payload_json"])
                    elif self._defer_unacked_messages_in_tx(
                        connection,
                        subagent_id=str(row["subagent_id"]),
                        mailbox_epoch=mailbox_epoch,
                        payload=payload,
                    ):
                        connection.execute(
                            "UPDATE subagent_runs SET payload_json = ? WHERE subagent_id = ?",
                            (_json(payload), row["subagent_id"]),
                        )
                subagents.append(payload)

            hydrated_subagent_ids = [
                str(row["subagent_id"] or "")
                for row in subagent_rows
                if str(row["subagent_id"] or "")
            ]
            result_rows: list[sqlite3.Row] = []
            for offset in range(0, len(hydrated_subagent_ids), 500):
                chunk = hydrated_subagent_ids[offset : offset + 500]
                result_rows.extend(
                    connection.execute(
                        f"SELECT payload_json FROM subagent_results WHERE subagent_id IN ({','.join('?' for _ in chunk)})",
                        chunk,
                    ).fetchall()
                )
            results = [json.loads(row["payload_json"]) for row in result_rows]
        return {"runs": runs, "subagents": subagents, "results": results}

    @staticmethod
    def _next_seq(connection: sqlite3.Connection, conversation_id: str) -> int:
        connection.execute(
            """
            INSERT INTO scope_counters(conversation_id, high_water)
            VALUES (?, 0)
            ON CONFLICT(conversation_id) DO NOTHING
            """,
            (conversation_id,),
        )
        connection.execute(
            "UPDATE scope_counters SET high_water = high_water + 1 WHERE conversation_id = ?",
            (conversation_id,),
        )
        row = connection.execute(
            "SELECT high_water FROM scope_counters WHERE conversation_id = ?",
            (conversation_id,),
        ).fetchone()
        return int(row["high_water"])

    @staticmethod
    def _set_high_water(connection: sqlite3.Connection, conversation_id: str, value: int) -> None:
        connection.execute(
            """
            INSERT INTO scope_counters(conversation_id, high_water)
            VALUES (?, ?)
            ON CONFLICT(conversation_id) DO UPDATE SET
                high_water = MAX(scope_counters.high_water, excluded.high_water)
            """,
            (conversation_id, max(0, int(value))),
        )

    def append_message(
        self, payload: dict[str, Any], *, require_worktree_admission: bool = False,
    ) -> dict[str, Any]:
        conversation_id = str(payload.get("conversation_id") or "").strip()
        with self._write() as connection:
            if require_worktree_admission:
                recipients = (payload.get("recipient_mailbox_epochs") or {}).keys() if payload.get("recipient_id") in {"all", "*"} else [payload.get("recipient_id")]
                for recipient_id in recipients:
                    row = connection.execute("SELECT payload_json FROM subagent_runs WHERE subagent_id = ?",
                        (recipient_id,)).fetchone()
                    if row is None:
                        continue
                    recipient = json.loads(row["payload_json"])
                    resource = next((item for item in recipient["cleanup_resources"]
                        if item["resource_kind"] == "worktree" and item["state"] in {"retiring", "released"}), None)
                    if resource is not None:
                        raise ValueError(f"Recipient {recipient_id}'s isolated workspace is being retired or has been released.")
            message = {
                "message_id": str(payload.get("message_id") or _new_id("msg")),
                "sender_id": str(payload.get("sender_id") or ""),
                "recipient_id": str(payload.get("recipient_id") or ""),
                "content": str(payload.get("content") or ""),
                "encrypted_content": payload.get("encrypted_content"),
                "author_agent_path": str(payload.get("author_agent_path") or ""),
                "recipient_agent_path": str(payload.get("recipient_agent_path") or ""),
                "conversation_id": conversation_id,
                "team_name": str(payload.get("team_name") or ""),
                "task_id": str(payload.get("task_id") or ""),
                "summary": str(payload.get("summary") or "")[:200],
                "delivery_mode": payload.get("delivery_mode", "trigger_turn"),
                "content_kind": str(payload.get("content_kind") or ""),
                "sender_mailbox_epoch": max(0, int(payload.get("sender_mailbox_epoch") or 0)),
                "recipient_mailbox_epoch": max(0, int(payload.get("recipient_mailbox_epoch") or 0)),
                "recipient_mailbox_epochs": {
                    str(key): max(0, int(value or 0))
                    for key, value in (payload.get("recipient_mailbox_epochs") or {}).items()
                    if str(key).strip()
                } if isinstance(payload.get("recipient_mailbox_epochs"), dict) else {},
                "created_at": int(payload.get("created_at") or epoch_ms()),
                "seq": self._next_seq(connection, conversation_id),
            }
            self._insert_message(connection, message)
            return dict(message)

    def reserve_lifecycle_response(
        self,
        *,
        response_kind: str,
        participant_id: str,
        mailbox_epoch: int,
        request_id: str,
        target_id: str = "",
        expected_active_plan_request_id: str | None = None,
        lease_ms: int = 30_000,
    ) -> str:
        """Atomically reserve a one-shot lifecycle response.

        The fence is keyed by the child incarnation and protocol request id.
        A crashed sender may retry after the short reservation lease, while a
        delivered response remains permanently sealed for that incarnation.
        Plan responses additionally compare the active request inside this
        same SQLite write transaction so approve/reject cannot race.
        """

        kind = str(response_kind or "").strip()
        participant = str(participant_id or "").strip()
        request = str(request_id or "").strip()
        target = str(target_id or "").strip()
        epoch = max(0, int(mailbox_epoch or 0))
        if not kind or not participant or not request or epoch <= 0:
            return ""
        now = epoch_ms()
        expires_at = now + max(1_000, int(lease_ms or 0))
        token = _new_id("lifecycle")
        with self._write() as connection:
            if expected_active_plan_request_id is not None:
                row = connection.execute(
                    """
                    SELECT payload_json, status, mailbox_epoch
                    FROM subagent_runs WHERE subagent_id = ?
                    """,
                    (participant,),
                ).fetchone()
                if row is None or str(row["status"] or "") != "running":
                    return ""
                if int(row["mailbox_epoch"] or 0) != epoch:
                    return ""
                payload = json.loads(row["payload_json"])
                if not isinstance(payload, dict):
                    return ""
                if str(payload.get("active_plan_request_id") or "").strip() != str(
                    expected_active_plan_request_id or ""
                ).strip():
                    return ""
                if not bool(payload.get("awaiting_plan_approval")):
                    return ""
            existing = connection.execute(
                """
                SELECT status, lease_expires_at
                FROM lifecycle_response_fences
                WHERE response_kind = ? AND participant_id = ?
                  AND mailbox_epoch = ? AND request_id = ?
                """,
                (kind, participant, epoch, request),
            ).fetchone()
            if existing is not None:
                if str(existing["status"] or "") == "delivered":
                    return ""
                if int(existing["lease_expires_at"] or 0) > now:
                    return ""
            connection.execute(
                """
                INSERT INTO lifecycle_response_fences(
                    response_kind, participant_id, mailbox_epoch, request_id,
                    target_id, reservation_token, status, reserved_at,
                    lease_expires_at, delivered_at
                ) VALUES (?, ?, ?, ?, ?, ?, 'reserved', ?, ?, 0)
                ON CONFLICT(response_kind, participant_id, mailbox_epoch, request_id)
                DO UPDATE SET
                    target_id = excluded.target_id,
                    reservation_token = excluded.reservation_token,
                    status = 'reserved',
                    reserved_at = excluded.reserved_at,
                    lease_expires_at = excluded.lease_expires_at,
                    delivered_at = 0
                """,
                (kind, participant, epoch, request, target, token, now, expires_at),
            )
        return token

    def commit_lifecycle_response(
        self,
        *,
        response_kind: str,
        participant_id: str,
        mailbox_epoch: int,
        request_id: str,
        reservation_token: str,
    ) -> bool:
        with self._write() as connection:
            cursor = connection.execute(
                """
                UPDATE lifecycle_response_fences
                SET status = 'delivered', delivered_at = ?, lease_expires_at = 0
                WHERE response_kind = ? AND participant_id = ?
                  AND mailbox_epoch = ? AND request_id = ?
                  AND status = 'reserved' AND reservation_token = ?
                """,
                (
                    epoch_ms(), str(response_kind or "").strip(),
                    str(participant_id or "").strip(),
                    max(0, int(mailbox_epoch or 0)), str(request_id or "").strip(),
                    str(reservation_token or "").strip(),
                ),
            )
        return cursor.rowcount == 1

    def release_lifecycle_response(
        self,
        *,
        response_kind: str,
        participant_id: str,
        mailbox_epoch: int,
        request_id: str,
        reservation_token: str,
    ) -> bool:
        with self._write() as connection:
            cursor = connection.execute(
                """
                DELETE FROM lifecycle_response_fences
                WHERE response_kind = ? AND participant_id = ?
                  AND mailbox_epoch = ? AND request_id = ?
                  AND status = 'reserved' AND reservation_token = ?
                """,
                (
                    str(response_kind or "").strip(),
                    str(participant_id or "").strip(),
                    max(0, int(mailbox_epoch or 0)), str(request_id or "").strip(),
                    str(reservation_token or "").strip(),
                ),
            )
        return cursor.rowcount == 1

    @staticmethod
    def _insert_message(connection: sqlite3.Connection, message: dict[str, Any]) -> None:
        message_kind, correlation_id = _message_lifecycle_index(message.get("content"))
        connection.execute(
            """
            INSERT INTO messages(
                message_id, conversation_id, sender_id, recipient_id,
                created_at, seq, payload_json, message_kind, correlation_id
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                message["message_id"],
                message["conversation_id"],
                message["sender_id"],
                message["recipient_id"],
                message["created_at"],
                message["seq"],
                _json(message),
                message_kind,
                correlation_id,
            ),
        )

    def list_messages(
        self,
        *,
        participant_id: str = "",
        conversation_id: str = "",
        since_seq: int = 0,
        limit: int = 20,
        message_kind: str = "",
        correlation_id: str = "",
    ) -> list[dict[str, Any]]:
        clauses: list[str] = []
        values: list[Any] = []
        if conversation_id:
            clauses.append("conversation_id = ?")
            values.append(conversation_id)
        if participant_id:
            clauses.append("(sender_id = ? OR recipient_id = ? OR recipient_id IN ('all', '*'))")
            values.extend((participant_id, participant_id))
        if since_seq > 0:
            clauses.append("seq > ?")
            values.append(since_seq)
        if message_kind:
            clauses.append("message_kind = ?")
            values.append(message_kind)
        if correlation_id:
            clauses.append("correlation_id = ?")
            values.append(correlation_id)
        where = f"WHERE {' AND '.join(clauses)}" if clauses else ""
        bounded_limit = max(1, min(limit, 1000 if message_kind else 100))
        with closing(self._connect()) as connection:
            rows = connection.execute(
                f"""
                SELECT payload_json FROM messages
                {where}
                ORDER BY seq DESC, created_at DESC, message_id DESC
                LIMIT ?
                """,
                (*values, bounded_limit),
            ).fetchall()
        return [json.loads(row["payload_json"]) for row in reversed(rows)]

    @staticmethod
    def _message_targets_incarnation(
        message: dict[str, Any],
        *,
        participant_id: str,
        mailbox_epoch: int,
    ) -> bool:
        recipient = str(message.get("recipient_id") or "")
        if recipient in {"all", "*"}:
            epochs = message.get("recipient_mailbox_epochs")
            if epochs:
                return participant_id in epochs and int(epochs[participant_id]) == mailbox_epoch
            return mailbox_epoch <= 1
        if recipient != participant_id:
            return False
        target_epoch = int(message.get("recipient_mailbox_epoch") or 0)
        return target_epoch == mailbox_epoch or (target_epoch == 0 and mailbox_epoch <= 1)

    def has_unacknowledged_trigger_turn_mail(self, participant_id: str, mailbox_epoch: int) -> bool:
        """Inspect the durable next-turn queue without claiming its messages."""
        with closing(self._connect()) as connection:
            rows = connection.execute("""
                SELECT m.payload_json FROM messages m
                LEFT JOIN mailbox_deliveries d
                  ON d.message_id = m.message_id AND d.participant_id = ? AND d.mailbox_epoch = ?
                WHERE (m.recipient_id = ? OR m.recipient_id IN ('all', '*'))
                  AND COALESCE(d.status, '') != 'acked'
                  AND COALESCE(json_extract(m.payload_json, '$.delivery_mode'), 'trigger_turn') = 'trigger_turn'
            """, (participant_id, mailbox_epoch, participant_id))
            return any(self._message_targets_incarnation(json.loads(row["payload_json"]),
                participant_id=participant_id, mailbox_epoch=mailbox_epoch) for row in rows)

    @staticmethod
    def _subagent_conversation_id_in_tx(
        connection: sqlite3.Connection,
        payload: dict[str, Any],
    ) -> str:
        explicit = str(payload.get("conversation_id") or "").strip()
        if explicit:
            return explicit
        current_parent = str(payload.get("parent_run_id") or "").strip()
        seen: set[str] = set()
        while current_parent and current_parent not in seen and len(seen) < 16:
            seen.add(current_parent)
            run_row = connection.execute(
                "SELECT conversation_id FROM agent_runs WHERE run_id = ?",
                (current_parent,),
            ).fetchone()
            if run_row is not None and str(run_row["conversation_id"] or "").strip():
                return str(run_row["conversation_id"]).strip()
            sub_row = connection.execute(
                "SELECT parent_run_id FROM subagent_runs WHERE subagent_id = ?",
                (current_parent,),
            ).fetchone()
            current_parent = str(sub_row["parent_run_id"] or "").strip() if sub_row is not None else ""
        return ""

    def _defer_unacked_messages_in_tx(
        self,
        connection: sqlite3.Connection,
        *,
        subagent_id: str,
        mailbox_epoch: int,
        payload: dict[str, Any],
    ) -> bool:
        resume_config = payload.get("resume_config")
        if not isinstance(resume_config, dict):
            resume_config = {}
            payload["resume_config"] = resume_config
        if resume_config.get("mailbox_closed_epoch") == mailbox_epoch:
            return False
        conversation_id = self._subagent_conversation_id_in_tx(connection, payload)
        conversation_clause = " AND m.conversation_id = ?" if conversation_id else ""
        params: tuple[Any, ...] = (
            (subagent_id, mailbox_epoch, subagent_id, conversation_id)
            if conversation_id
            else (subagent_id, mailbox_epoch, subagent_id)
        )
        rows = connection.execute(
            f"""
            SELECT m.message_id, m.payload_json FROM messages m
            LEFT JOIN mailbox_deliveries d
              ON d.message_id = m.message_id AND d.participant_id = ? AND d.mailbox_epoch = ?
            WHERE (m.recipient_id = ? OR m.recipient_id IN ('all', '*'))
              AND COALESCE(d.status, '') != 'acked'{conversation_clause}
            """,
            params,
        ).fetchall()
        for message_row in rows:
            message = json.loads(message_row["payload_json"])
            if not self._message_targets_incarnation(
                message, participant_id=subagent_id, mailbox_epoch=mailbox_epoch,
            ):
                continue
            if message["recipient_id"] in {"all", "*"}:
                message.setdefault("recipient_mailbox_epochs", {})[subagent_id] = mailbox_epoch + 1
            else:
                message["recipient_mailbox_epoch"] = mailbox_epoch + 1
            connection.execute(
                "UPDATE messages SET payload_json = ? WHERE message_id = ?",
                (_json(message), message_row["message_id"]),
            )
        resume_config["mailbox_closed_epoch"] = mailbox_epoch
        cleanup_resources = payload.get("cleanup_resources")
        if isinstance(cleanup_resources, list):
            for resource in cleanup_resources:
                if (
                    isinstance(resource, dict)
                    and resource.get("resource_kind") == "worktree"
                    and resource.get("state") == "continuation"
                ):
                    metadata = resource.get("metadata")
                    continuation = metadata.get("continuation") if isinstance(metadata, dict) else None
                    if isinstance(continuation, dict):
                        continuation["mailbox_epoch"] = mailbox_epoch + 1
        return True

    def defer_subagent_mailbox(
        self, subagent_id: str, *, agent_path: str, mailbox_epoch: int,
        expected_owner_token: str,
    ) -> dict[str, Any] | None:
        """Close admission and transfer unconsumed mail in one owner-fenced write.

        Content, message identity and acknowledged deliveries stay unchanged.
        Only routing for the departing recipient moves to its next incarnation.
        """
        previous = self.get_subagent(subagent_id)
        resource_paths = [Path(item["resource_id"]) for item in (previous or {}).get("cleanup_resources", [])
            if item["resource_kind"] == "worktree"]
        with file_mutation_locks(resource_paths), self._write() as connection:
            row = connection.execute(
                "SELECT payload_json FROM subagent_runs WHERE subagent_id = ?",
                (subagent_id,),
            ).fetchone()
            record = json.loads(row["payload_json"]) if row else None
            if record is None or (
                record["runtime_owner_token"] != expected_owner_token
                or record["agent_path"] != agent_path
                or record["mailbox_epoch"] != mailbox_epoch
                or record["status"] not in {"pending", "running"}
            ):
                return None
            if not self._defer_unacked_messages_in_tx(
                connection,
                subagent_id=subagent_id,
                mailbox_epoch=mailbox_epoch,
                payload=record,
            ):
                return record
            connection.execute(
                "UPDATE subagent_runs SET payload_json = ?, updated_at = ? WHERE subagent_id = ?",
                (_json(record), epoch_ms(), subagent_id),
            )
        return record

    def begin_subagent_worktree_retirement(
        self, subagent_id: str, *, agent_path: str, mailbox_epoch: int,
        resource_id: str, expected_owner_token: str, lifecycle_message_kinds: frozenset[str],
        discard_mail: bool = False,
        acquired_metadata: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        """Transfer the exact workspace to accepted mail or fence its deletion."""
        with file_mutation_locks([Path(resource_id)]), self._write() as connection:
            row = connection.execute("SELECT payload_json FROM subagent_runs WHERE subagent_id = ?",
                (subagent_id,)).fetchone()
            record = json.loads(row["payload_json"]) if row else None
            if record is None or record["runtime_owner_token"] != expected_owner_token or record["agent_path"] != agent_path or record["mailbox_epoch"] != mailbox_epoch:
                raise SubagentResourceOwnershipError("Worktree retirement lost its subagent owner/path/epoch fence")
            resource = next((item for item in record["cleanup_resources"]
                if item["resource_kind"] == "worktree" and item["resource_id"] == resource_id), None)
            if resource is None:
                if acquired_metadata is None:
                    raise SubagentResourceOwnershipError("Worktree retirement has no registered resource or owned acquisition")
                resource = {"resource_kind": "worktree", "resource_id": resource_id,
                    "state": "active", "registered_at": epoch_ms(), "metadata": dict(acquired_metadata)}
                record["cleanup_resources"].append(resource)
            next_epoch = mailbox_epoch + 1
            rows = connection.execute("""
                SELECT m.message_id, m.payload_json, m.message_kind FROM messages m
                LEFT JOIN mailbox_deliveries d
                  ON d.message_id = m.message_id AND d.participant_id = ? AND d.mailbox_epoch = ?
                WHERE (m.recipient_id = ? OR m.recipient_id IN ('all', '*'))
                  AND COALESCE(d.status, '') != 'acked'
                ORDER BY m.seq
            """, (subagent_id, next_epoch, subagent_id)).fetchall()
            accepted = [item["message_id"] for item in rows
                if item["message_kind"] not in lifecycle_message_kinds and self._message_targets_incarnation(
                    json.loads(item["payload_json"]), participant_id=subagent_id, mailbox_epoch=next_epoch)]
            if discard_mail:
                accepted = []
            resource["state"] = "continuation" if accepted else "retiring"
            if accepted:
                resource["receipt"] = "pending_mailbox_continuation"
                resource["metadata"]["continuation"] = {
                    "agent_path": agent_path, "mailbox_epoch": next_epoch, "message_ids": accepted,
                }
            else:
                resource["metadata"].pop("continuation", None)
            connection.execute("UPDATE subagent_runs SET payload_json = ?, updated_at = ? WHERE subagent_id = ?",
                (_json(record), epoch_ms(), subagent_id))
        return record

    def cleanup_subagent_worktree_resource(
        self, subagent_id: str, *, agent_path: str, mailbox_epoch: int,
        resource_id: str, expected_owner_token: str, cleanup: Callable[[], tuple[bool, str, bool]],
    ) -> tuple[dict[str, Any], tuple[bool, str, bool]]:
        """Hold only this resource's existing process/file lock across cleanup."""
        with file_mutation_locks([Path(resource_id)]):
            record = self.get_subagent(subagent_id)
            if record is None or record["runtime_owner_token"] != expected_owner_token or record["agent_path"] != agent_path or record["mailbox_epoch"] != mailbox_epoch:
                raise SubagentResourceOwnershipError("Physical worktree cleanup lost its subagent owner/path/epoch fence")
            resource = next(item for item in record["cleanup_resources"]
                if item["resource_kind"] == "worktree" and item["resource_id"] == resource_id)
            if resource["state"] != "retiring":
                raise SubagentResourceOwnershipError("Physical worktree cleanup does not own a retiring resource")
            result = cleanup()
            kept, _, had_changes = result
            if not kept or had_changes:
                resource.update(state="retained" if kept else "released",
                    receipt="retained_user_changes" if kept else "removed_clean_worktree", settled_at=epoch_ms())
            with self._write() as connection:
                connection.execute("UPDATE subagent_runs SET payload_json = ?, updated_at = ? WHERE subagent_id = ?",
                    (_json(record), epoch_ms(), subagent_id))
        return record, result

    def _claimable_message_rows(
        self, connection: sqlite3.Connection, *, participant_id: str, mailbox_epoch: int,
        conversation_id: str, since_seq: int, now_ms: int, trigger_turn_only: bool = False,
        excluded_message_kinds: tuple[str, ...] = (),
    ) -> Iterator[tuple[sqlite3.Row, dict[str, Any]]]:
        clauses = ["(m.recipient_id = ? OR m.recipient_id IN ('all', '*'))",
            "COALESCE(d.status, '') != 'acked'",
            "(COALESCE(d.status, '') != 'claimed' OR d.lease_expires_at <= ?)",
            "(m.recipient_id IN ('all', '*') OR COALESCE(json_extract(m.payload_json, '$.recipient_mailbox_epoch'), 0) = ?"
            " OR (? <= 1 AND COALESCE(json_extract(m.payload_json, '$.recipient_mailbox_epoch'), 0) = 0))"]
        values: list[Any] = [participant_id, now_ms, mailbox_epoch, mailbox_epoch]
        if trigger_turn_only:
            clauses.append("(COALESCE(json_extract(m.payload_json, '$.delivery_mode'), 'trigger_turn') = 'trigger_turn' OR m.message_kind = 'shutdown_request')")
        if excluded_message_kinds:
            clauses.append(f"m.message_kind NOT IN ({','.join('?' for _ in excluded_message_kinds)})")
            values.extend(excluded_message_kinds)
        if conversation_id:
            clauses.append("m.conversation_id = ?")
            values.append(conversation_id)
        if since_seq > 0:
            clauses.append("m.seq > ?")
            values.append(since_seq)
        cursor_key = None
        while True:
            page_clauses, page_values = list(clauses), list(values)
            if cursor_key is not None:
                page_clauses.append("(m.seq, m.created_at, m.message_id) > (?, ?, ?)")
                page_values.extend(cursor_key)
            rows = connection.execute(f"""
                SELECT m.message_id, m.payload_json, m.seq, m.created_at
                FROM messages m LEFT JOIN mailbox_deliveries d
                  ON d.message_id = m.message_id AND d.participant_id = ? AND d.mailbox_epoch = ?
                WHERE {' AND '.join(page_clauses)}
                ORDER BY m.seq ASC, m.created_at ASC, m.message_id ASC LIMIT 1000
            """, (participant_id, mailbox_epoch, *page_values)).fetchall()
            for row in rows:
                cursor_key = (row["seq"], row["created_at"], row["message_id"])
                message = json.loads(row["payload_json"])
                if self._message_targets_incarnation(message, participant_id=participant_id, mailbox_epoch=mailbox_epoch):
                    yield row, message
            if len(rows) < 1000:
                return

    def has_pending_messages(self, *, participant_id: str, mailbox_epoch: int,
        conversation_id: str, excluded_message_kinds: tuple[str, ...] = (), trigger_turn_only: bool = False) -> bool:
        """Read pending input without consuming a claim or waking another turn."""
        with closing(self._connect()) as connection:
            return next(self._claimable_message_rows(connection, participant_id=participant_id,
                mailbox_epoch=mailbox_epoch, conversation_id=conversation_id, since_seq=0, now_ms=epoch_ms(),
                excluded_message_kinds=excluded_message_kinds, trigger_turn_only=trigger_turn_only), None) is not None

    def claim_messages(
        self,
        *,
        participant_id: str,
        mailbox_epoch: int,
        claim_owner: str,
        conversation_id: str = "",
        since_seq: int = 0,
        limit: int = 100,
        now_ms: int | None = None,
        lease_ms: int = MAILBOX_MESSAGE_LEASE_MS,
        trigger_turn_only: bool = False,
    ) -> list[dict[str, Any]]:
        """Atomically claim incoming messages for one agent incarnation.

        Claims are exclusive until acknowledged or their lease expires. The
        returned delivery metadata is intentionally separate from the message
        payload so mailbox history remains immutable.
        """
        participant = str(participant_id or "").strip()
        owner = str(claim_owner or "").strip()
        if not participant or not owner:
            raise ValueError("mailbox claim requires participant_id and claim_owner")
        epoch = max(0, int(mailbox_epoch or 0))
        now = int(now_ms if now_ms is not None else epoch_ms())
        expires_at = now + max(1_000, int(lease_ms))
        bounded_limit = max(1, min(int(limit or 100), 100))
        claimed: list[dict[str, Any]] = []
        with self._write() as connection:
            # Filter the ledger before decoding payloads. Already consumed
            # history must not add one JSON decode and one query per turn.
            for row, message in self._claimable_message_rows(connection, participant_id=participant,
                mailbox_epoch=epoch, conversation_id=str(conversation_id), since_seq=max(0, int(since_seq)),
                now_ms=now, trigger_turn_only=trigger_turn_only):
                claim_token = _new_id("claim")
                connection.execute(
                        """
                        INSERT INTO mailbox_deliveries(
                            message_id, participant_id, mailbox_epoch, status,
                            claim_owner, claim_token, claimed_at, lease_expires_at, acked_at
                        ) VALUES (?, ?, ?, 'claimed', ?, ?, ?, ?, 0)
                        ON CONFLICT(message_id, participant_id, mailbox_epoch) DO UPDATE SET
                            status = 'claimed',
                            claim_owner = excluded.claim_owner,
                            claim_token = excluded.claim_token,
                            claimed_at = excluded.claimed_at,
                            lease_expires_at = excluded.lease_expires_at,
                            acked_at = 0
                        """,
                        (
                            row["message_id"], participant, epoch, owner,
                            claim_token, now, expires_at,
                        ),
                )
                claimed.append({
                        "message": message,
                        "participant_id": participant,
                        "mailbox_epoch": epoch,
                        "claim_owner": owner,
                        "claim_token": claim_token,
                        "lease_expires_at": expires_at,
                })
                if len(claimed) >= bounded_limit:
                    break
        return claimed

    def ack_message_claims(
        self,
        claims: list[dict[str, Any]],
        *,
        claim_owner: str,
        acked_at: int | None = None,
    ) -> int:
        owner = str(claim_owner or "").strip()
        if not owner or not claims:
            return 0
        now = int(acked_at if acked_at is not None else epoch_ms())
        count = 0
        with self._write() as connection:
            for claim in claims:
                cursor = connection.execute(
                    """
                    UPDATE mailbox_deliveries
                    SET status = 'acked', acked_at = ?, lease_expires_at = 0
                    WHERE message_id = ? AND participant_id = ? AND mailbox_epoch = ?
                      AND status = 'claimed' AND claim_owner = ? AND claim_token = ?
                    """,
                    (
                        now,
                        str(claim.get("message_id") or ""),
                        str(claim.get("participant_id") or ""),
                        max(0, int(claim.get("mailbox_epoch") or 0)),
                        owner,
                        str(claim.get("claim_token") or ""),
                    ),
                )
                count += max(0, int(cursor.rowcount or 0))
        return count

    def renew_message_claims(
        self,
        claims: list[dict[str, Any]],
        *,
        claim_owner: str,
        lease_ms: int = MAILBOX_MESSAGE_LEASE_MS,
        now_ms: int | None = None,
    ) -> int:
        """Extend only still-owned claims while their provider request is live."""

        owner = str(claim_owner or "").strip()
        if not owner or not claims:
            return 0
        now = int(now_ms if now_ms is not None else epoch_ms())
        expires_at = now + max(1_000, int(lease_ms))
        count = 0
        with self._write() as connection:
            for claim in claims:
                cursor = connection.execute(
                    """
                    UPDATE mailbox_deliveries
                    SET lease_expires_at = ?
                    WHERE message_id = ? AND participant_id = ? AND mailbox_epoch = ?
                      AND status = 'claimed' AND claim_owner = ? AND claim_token = ?
                    """,
                    (
                        expires_at,
                        str(claim.get("message_id") or ""),
                        str(claim.get("participant_id") or ""),
                        max(0, int(claim.get("mailbox_epoch") or 0)),
                        owner,
                        str(claim.get("claim_token") or ""),
                    ),
                )
                count += max(0, int(cursor.rowcount or 0))
        return count

    def release_message_claims(
        self,
        claims: list[dict[str, Any]],
        *,
        claim_owner: str,
    ) -> int:
        owner = str(claim_owner or "").strip()
        if not owner or not claims:
            return 0
        count = 0
        with self._write() as connection:
            for claim in claims:
                cursor = connection.execute(
                    """
                    DELETE FROM mailbox_deliveries
                    WHERE message_id = ? AND participant_id = ? AND mailbox_epoch = ?
                      AND status = 'claimed' AND claim_owner = ? AND claim_token = ?
                    """,
                    (
                        str(claim.get("message_id") or ""),
                        str(claim.get("participant_id") or ""),
                        max(0, int(claim.get("mailbox_epoch") or 0)),
                        owner,
                        str(claim.get("claim_token") or ""),
                    ),
                )
                count += max(0, int(cursor.rowcount or 0))
        return count

    def create_task(self, payload: dict[str, Any]) -> dict[str, Any]:
        conversation_id = str(payload.get("conversation_id") or "").strip()
        with self._write() as connection:
            task = self._new_task(payload, self._next_seq(connection, conversation_id))
            self._insert_task(connection, task)
            referenced = self._get_task(connection, task["task_id"], conversation_id=conversation_id)
            self._replace_dependencies(
                connection,
                task["task_id"],
                conversation_id=task["conversation_id"],
                blocks=sorted(set(task["blocks"]) | set(referenced["blocks"])),
                blocked_by=sorted(set(task["blocked_by"]) | set(referenced["blocked_by"])),
            )
            return self._get_task(connection, task["task_id"]) or dict(task)

    @staticmethod
    def _new_task(payload: dict[str, Any], seq: int) -> dict[str, Any]:
        now = epoch_ms()
        status = str(payload.get("status") or "pending")
        return {
            "task_id": str(payload.get("task_id") or _new_id("swarm_task")),
            "title": str(payload.get("title") or ""),
            "description": str(payload.get("description") or ""),
            "assignee": str(payload.get("assignee") or ""),
            "conversation_id": str(payload.get("conversation_id") or "").strip(),
            "agent_type": str(payload.get("agent_type") or "general-purpose").strip() or "general-purpose",
            "role": str(payload.get("role") or ""),
            "objective": str(payload.get("objective") or ""),
            "read_only": bool(payload.get("read_only", False)),
            "write_scope": _string_list(payload.get("write_scope")),
            "status": status,
            "priority": str(payload.get("priority") or "normal"),
            "team_name": str(payload.get("team_name") or ""),
            "created_by": str(payload.get("created_by") or ""),
            "created_at": int(payload.get("created_at") or now),
            "updated_at": int(payload.get("updated_at") or now),
            "completed_at": payload.get("completed_at") or (now if status in {"completed", "cancelled"} else None),
            "blocks": _string_list(payload.get("blocks")),
            "blocked_by": _string_list(payload.get("blocked_by")),
            "outputs": list(payload.get("outputs") or []),
            "seq": int(seq),
        }

    @staticmethod
    def _task_storage_payload(task: dict[str, Any]) -> dict[str, Any]:
        return {
            key: value
            for key, value in task.items()
            if key not in {"blocks", "blocked_by", "outputs"}
        }

    def _insert_task(self, connection: sqlite3.Connection, task: dict[str, Any]) -> None:
        connection.execute(
            """
            INSERT INTO tasks(
                task_id, conversation_id, assignee, status, team_name,
                updated_at, seq, payload_json
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                task["task_id"],
                task["conversation_id"],
                task["assignee"],
                task["status"],
                task["team_name"],
                task["updated_at"],
                task["seq"],
                _json(self._task_storage_payload(task)),
            ),
        )

    def get_task(
        self,
        task_id: str,
        *,
        conversation_id: str = "",
    ) -> dict[str, Any] | None:
        with closing(self._connect()) as connection:
            return self._get_task(
                connection,
                task_id,
                conversation_id=conversation_id,
            )

    def _get_task(
        self,
        connection: sqlite3.Connection,
        task_id: str,
        *,
        conversation_id: str = "",
    ) -> dict[str, Any] | None:
        row = connection.execute(
            "SELECT payload_json FROM tasks WHERE task_id = ?",
            (task_id,),
        ).fetchone()
        if row is None:
            return None
        task = json.loads(row["payload_json"])
        owner = str(conversation_id or "").strip()
        # A task id is only globally unique inside the durable store.  All
        # user-facing TaskTool operations carry the current conversation owner
        # and must reject a record from another thread before exposing its
        # description or outputs.  Empty owner keeps the low-level migration
        # and embedding API backwards compatible for callers that explicitly
        # operate outside a conversation.
        if owner and str(task.get("conversation_id") or "").strip() != owner:
            return None
        task["outputs"] = [
            json.loads(output["payload_json"])
            for output in connection.execute(
                "SELECT payload_json FROM task_outputs WHERE task_id = ? ORDER BY seq",
                (task_id,),
            ).fetchall()
        ]
        def visible_dependency(candidate_id: str) -> bool:
            candidate = connection.execute(
                "SELECT conversation_id FROM tasks WHERE task_id = ?",
                (candidate_id,),
            ).fetchone()
            return (
                candidate is None
                or not owner
                or str(candidate["conversation_id"] or "").strip() == owner
            )

        task["blocks"] = [
            row["blocked_task_id"]
            for row in connection.execute(
                """
                SELECT blocked_task_id FROM task_dependencies
                WHERE blocker_task_id = ? ORDER BY blocked_task_id
                """,
                (task_id,),
            ).fetchall()
            if visible_dependency(str(row["blocked_task_id"]))
        ]
        task["blocked_by"] = [
            row["blocker_task_id"]
            for row in connection.execute(
                """
                SELECT blocker_task_id FROM task_dependencies
                WHERE blocked_task_id = ? ORDER BY blocker_task_id
                """,
                (task_id,),
            ).fetchall()
            if visible_dependency(str(row["blocker_task_id"]))
        ]
        return task

    def list_tasks(
        self,
        *,
        assignee: str = "",
        status: str = "",
        team_name: str = "",
        conversation_id: str = "",
        since_seq: int = 0,
        limit: int = 50,
    ) -> list[dict[str, Any]]:
        clauses: list[str] = []
        values: list[Any] = []
        for column, value in (
            ("assignee", assignee),
            ("status", status),
            ("team_name", team_name),
            ("conversation_id", conversation_id),
        ):
            if value:
                clauses.append(f"{column} = ?")
                values.append(value)
        if since_seq > 0:
            clauses.append("seq > ?")
            values.append(since_seq)
        where = f"WHERE {' AND '.join(clauses)}" if clauses else ""
        with closing(self._connect()) as connection:
            rows = connection.execute(
                f"""
                SELECT task_id FROM tasks
                {where}
                ORDER BY updated_at DESC, task_id
                LIMIT ?
                """,
                (*values, max(1, min(limit, 100))),
            ).fetchall()
            return [
                task
                for row in rows
                if (task := self._get_task(connection, row["task_id"])) is not None
            ]

    def update_task(
        self,
        task_id: str,
        patch: dict[str, Any],
        *,
        conversation_id: str = "",
    ) -> dict[str, Any] | None:
        with self._write() as connection:
            task = self._get_task(
                connection,
                task_id,
                conversation_id=conversation_id,
            )
            if task is None:
                return None
            for key in (
                "title",
                "description",
                "assignee",
                "priority",
                "team_name",
                "agent_type",
                "role",
                "objective",
            ):
                if key in patch:
                    task[key] = str(patch.get(key) or "").strip()
            if "read_only" in patch:
                task["read_only"] = bool(patch.get("read_only"))
            if "write_scope" in patch:
                task["write_scope"] = _string_list(patch.get("write_scope"))
            if "blocks" in patch:
                task["blocks"] = _string_list(patch.get("blocks"))
            if "blocked_by" in patch:
                task["blocked_by"] = _string_list(patch.get("blocked_by"))
            if "status" in patch:
                status = str(patch.get("status") or "").strip()
                if status:
                    task["status"] = status
                    task["completed_at"] = epoch_ms() if status in {"completed", "cancelled"} else None
            task["updated_at"] = epoch_ms()
            task["seq"] = self._next_seq(connection, task["conversation_id"])
            connection.execute(
                """
                UPDATE tasks SET
                    assignee = ?, status = ?, team_name = ?,
                    updated_at = ?, seq = ?, payload_json = ?
                WHERE task_id = ?
                """,
                (
                    task["assignee"],
                    task["status"],
                    task["team_name"],
                    task["updated_at"],
                    task["seq"],
                    _json(self._task_storage_payload(task)),
                    task_id,
                ),
            )
            self._replace_dependencies(
                connection,
                task_id,
                conversation_id=task["conversation_id"],
                blocks=task["blocks"],
                blocked_by=task["blocked_by"],
            )
            return self._get_task(
                connection,
                task_id,
                conversation_id=conversation_id,
            )

    @staticmethod
    def _replace_dependencies(
        connection: sqlite3.Connection,
        task_id: str,
        *,
        conversation_id: str,
        blocks: list[str],
        blocked_by: list[str],
    ) -> None:
        connection.execute(
            """
            DELETE FROM task_dependencies
            WHERE blocker_task_id = ? OR blocked_task_id = ?
            """,
            (task_id, task_id),
        )

        owner = str(conversation_id or "").strip()

        def same_owner(candidate_id: str) -> bool:
            candidate = str(candidate_id or "").strip()
            if not candidate or candidate == task_id:
                return False
            if not owner:
                return True
            row = connection.execute(
                "SELECT conversation_id FROM tasks WHERE task_id = ?",
                (candidate,),
            ).fetchone()
            # Dependencies may point forward to a task that is not created
            # yet. Once an id exists, the owner check below/at read time keeps
            # edges from crossing conversation boundaries.
            return row is None or str(row["conversation_id"] or "").strip() == owner

        edges = {
            (task_id, blocked_id)
            for blocked_id in _string_list(blocks)
            if same_owner(blocked_id)
        }
        edges.update(
            (blocker_id, task_id)
            for blocker_id in _string_list(blocked_by)
            if same_owner(blocker_id)
        )
        connection.executemany(
            """
            INSERT OR IGNORE INTO task_dependencies(blocker_task_id, blocked_task_id)
            VALUES (?, ?)
            """,
            sorted(edges),
        )

    def append_output(
        self,
        task_id: str,
        payload: dict[str, Any],
        *,
        conversation_id: str = "",
    ) -> dict[str, Any] | None:
        with self._write() as connection:
            task = self._get_task(
                connection,
                task_id,
                conversation_id=conversation_id,
            )
            if task is None:
                return None
            output = {
                "output_id": str(payload.get("output_id") or _new_id("task_output")),
                "author_id": str(payload.get("author_id") or ""),
                "content": str(payload.get("content") or ""),
                "created_at": int(payload.get("created_at") or epoch_ms()),
                "seq": self._next_seq(connection, task["conversation_id"]),
            }
            connection.execute(
                """
                INSERT INTO task_outputs(output_id, task_id, created_at, seq, payload_json)
                VALUES (?, ?, ?, ?, ?)
                """,
                (
                    output["output_id"],
                    task_id,
                    output["created_at"],
                    output["seq"],
                    _json(output),
                ),
            )
            task["updated_at"] = epoch_ms()
            task["seq"] = self._next_seq(connection, task["conversation_id"])
            connection.execute(
                """
                UPDATE tasks SET updated_at = ?, seq = ?, payload_json = ?
                WHERE task_id = ?
                """,
                (
                    task["updated_at"],
                    task["seq"],
                    _json(self._task_storage_payload(task)),
                    task_id,
                ),
            )
            return self._get_task(
                connection,
                task_id,
                conversation_id=conversation_id,
            )

    def create_team(self, payload: dict[str, Any]) -> dict[str, Any]:
        conversation_id = str(payload.get("conversation_id") or "").strip()
        team_name = str(payload.get("team_name") or "").strip()
        with self._write() as connection:
            now = epoch_ms()
            existing = connection.execute(
                "SELECT team_id FROM teams WHERE conversation_id = ? AND team_name = ?",
                (conversation_id, team_name),
            ).fetchone()
            if existing is not None:
                # TeamCreate replaces a same-name live team while advancing
                # the conversation event sequence for the replacement.
                connection.execute("DELETE FROM teams WHERE team_id = ?", (existing["team_id"],))
            team = {
                "team_id": str(payload.get("team_id") or _new_id("team")),
                "team_name": team_name,
                "description": str(payload.get("description") or ""),
                "conversation_id": conversation_id,
                "created_by": str(payload.get("created_by") or ""),
                "created_at": int(payload.get("created_at") or now),
                "updated_at": int(payload.get("updated_at") or now),
                "members": self._normalize_members(payload.get("members")),
                "seq": self._next_seq(connection, conversation_id),
            }
            self._insert_team(connection, team)
            return dict(team)

    def add_team_member(
        self,
        *,
        conversation_id: str,
        team_name: str,
        member: dict[str, Any],
    ) -> dict[str, Any] | None:
        with self._write() as connection:
            row = connection.execute(
                "SELECT team_id, payload_json FROM teams WHERE conversation_id = ? AND team_name = ?",
                (str(conversation_id or "").strip(), str(team_name or "").strip()),
            ).fetchone()
            if row is None:
                return None
            team = json.loads(row["payload_json"])
            members = self._normalize_members(team.get("members"))
            candidate = self._normalize_members([member])
            if not candidate:
                raise ValueError("team member requires a stable id/name")
            new_member = candidate[0]
            if any(
                str(existing.get("id") or "").casefold()
                == str(new_member.get("id") or "").casefold()
                for existing in members
            ):
                raise ValueError(f"team member already exists: {new_member['id']}")
            members.append(new_member)
            team["members"] = members
            team["updated_at"] = epoch_ms()
            team["seq"] = self._next_seq(connection, team["conversation_id"])
            connection.execute(
                "UPDATE teams SET updated_at = ?, seq = ?, payload_json = ? WHERE team_id = ?",
                (team["updated_at"], team["seq"], _json(team), row["team_id"]),
            )
            return team

    @staticmethod
    def _insert_team(connection: sqlite3.Connection, team: dict[str, Any]) -> None:
        connection.execute(
            """
            INSERT INTO teams(
                team_id, conversation_id, team_name, updated_at, seq, payload_json
            ) VALUES (?, ?, ?, ?, ?, ?)
            """,
            (
                team["team_id"],
                team["conversation_id"],
                team["team_name"],
                team["updated_at"],
                team["seq"],
                _json(team),
            ),
        )

    def list_teams(
        self,
        *,
        conversation_id: str = "",
        team_name: str = "",
        since_seq: int = 0,
        limit: int = 50,
    ) -> list[dict[str, Any]]:
        clauses: list[str] = []
        values: list[Any] = []
        if conversation_id:
            clauses.append("conversation_id = ?")
            values.append(conversation_id)
        if team_name:
            clauses.append("team_name = ?")
            values.append(team_name)
        if since_seq > 0:
            clauses.append("seq > ?")
            values.append(since_seq)
        where = f"WHERE {' AND '.join(clauses)}" if clauses else ""
        with closing(self._connect()) as connection:
            rows = connection.execute(
                f"""
                SELECT payload_json FROM teams
                {where}
                ORDER BY updated_at DESC, team_id
                LIMIT ?
                """,
                (*values, max(1, min(limit, 100))),
            ).fetchall()
        return [json.loads(row["payload_json"]) for row in rows]

    def delete_team(self, *, conversation_id: str = "", team_name: str = "") -> dict[str, Any] | None:
        with self._write() as connection:
            row = connection.execute(
                """
                SELECT team_id, payload_json FROM teams
                WHERE conversation_id = ? AND team_name = ?
                """,
                (conversation_id, team_name),
            ).fetchone()
            if row is None:
                return None
            removed = json.loads(row["payload_json"])
            removed["deleted_seq"] = self._next_seq(connection, conversation_id)
            removed["deleted_at"] = epoch_ms()
            connection.execute("DELETE FROM teams WHERE team_id = ?", (row["team_id"],))
            return removed

    def purge_conversation(
        self,
        conversation_id: str,
        *,
        allowed_active_owner_tokens: set[str] | None = None,
        before_delete: Callable[[dict[str, Any]], list[dict[str, str]]] | None = None,
    ) -> dict[str, Any]:
        """Retire owned resources outside SQLite, then delete the same owner snapshot."""
        owner = str(conversation_id or "").strip()
        empty = {"run_ids": [], "subagent_ids": [], "task_ids": [], "message_ids": [], "team_ids": []}
        if not owner:
            return empty

        def read_scope(connection):
            runs = connection.execute(
                "SELECT run_id, owner_token, payload_json FROM agent_runs WHERE conversation_id = ? ORDER BY run_id",
                (owner,),
            ).fetchall()
            children = connection.execute(
                """
                WITH RECURSIVE owned_subagents(subagent_id) AS (
                    SELECT subagent_id FROM subagent_runs
                    WHERE parent_run_id IN (
                        SELECT run_id FROM agent_runs WHERE conversation_id = ?
                    ) OR task_id IN (
                        SELECT task_id FROM tasks WHERE conversation_id = ?
                    )
                    UNION
                    SELECT child.subagent_id FROM subagent_runs AS child
                    JOIN owned_subagents AS parent ON child.parent_run_id = parent.subagent_id
                )
                SELECT subagent_id, owner_token, agent_path, mailbox_epoch, payload_json
                FROM subagent_runs WHERE subagent_id IN (SELECT subagent_id FROM owned_subagents)
                ORDER BY subagent_id
                """,
                (owner, owner),
            ).fetchall()
            ids = {
                "run_ids": [row["run_id"] for row in runs],
                "subagent_ids": [row["subagent_id"] for row in children],
            }
            for key, table, column in (
                ("task_ids", "tasks", "task_id"),
                ("message_ids", "messages", "message_id"),
                ("team_ids", "teams", "team_id"),
            ):
                ids[key] = [row[column] for row in connection.execute(
                    f"SELECT {column} FROM {table} WHERE conversation_id = ? ORDER BY {column}", (owner,),
                ).fetchall()]
            return ids, [tuple(row) for row in runs], [tuple(row) for row in children]

        def require_owner(connection, runs, children):
            if allowed_active_owner_tokens is None:
                return
            protected = {
                str(row["owner_token"]) for row in connection.execute(
                    "SELECT owner_token FROM runtime_leases WHERE expires_at > ?", (epoch_ms(),),
                ).fetchall()
            } - {str(token or "").strip() for token in allowed_active_owner_tokens}
            if protected & {str(row[1]) for row in runs + children}:
                raise RuntimeError("conversation runtime is still owned by another live process")

        with closing(self._connect()) as reader:
            initial_ids, _initial_runs, initial_children = read_scope(reader)
        resource_paths = [
            Path(item["resource_id"]) for row in initial_children
            for item in json.loads(row[4]).get("cleanup_resources", [])
            if item["resource_kind"] == "worktree"
        ]
        with file_mutation_locks(resource_paths):
            with self._write() as connection:
                ids, runs, children = read_scope(connection)
                require_owner(connection, runs, children)
                if ids != initial_ids or children != initial_children:
                    raise SubagentResourceOwnershipError(
                        "Conversation ownership changed before resource retirement"
                    )
                subagent_records = []
                if before_delete is not None:
                    from backend.agent.worktree_owner_upgrade import upgrade_legacy_worktree_owners

                    def read_creation_run(run_id):
                        run = connection.execute("SELECT payload_json FROM agent_runs WHERE run_id = ?", (run_id,)).fetchone()
                        return json.loads(run["payload_json"]) if run is not None else None

                    for row in children:
                        record = json.loads(row[4])
                        upgraded = upgrade_legacy_worktree_owners(record, journal_root=self.root.parent / "sidechains", read_run=read_creation_run,
                            states={"active", "retiring", "continuation"})
                        retiring = False
                        for resource in record.get("cleanup_resources", []):
                            if resource["resource_kind"] == "worktree" and resource["state"] == "continuation":
                                resource["state"] = "retiring"
                                resource["metadata"].pop("continuation", None)
                                retiring = True
                        if retiring:
                            record.update(cleanup_pending=True, cleanup_reason="conversation_deleted",
                                cleanup_requested_at=epoch_ms(), cleanup_completed_at=None)
                        if retiring or upgraded:
                            connection.execute(
                                "UPDATE subagent_runs SET payload_json = ?, updated_at = ? WHERE subagent_id = ?",
                                (_json(record), epoch_ms(), record["subagent_id"]),
                            )
                        subagent_records.append(record)
                frozen_scope = read_scope(connection)

            # The resource lock excludes takeover of these worktrees. Other
            # recipients keep their normal short SQLite message transactions.
            if before_delete is not None:
                cleanup_errors = before_delete({**ids, "subagent_records": subagent_records})
                if cleanup_errors:
                    return {**empty, "cleanup_errors": cleanup_errors, "cleanup_pending": True}

            with self._write() as connection:
                current_scope = read_scope(connection)
                require_owner(connection, current_scope[1], current_scope[2])
                if current_scope != frozen_scope:
                    raise SubagentResourceOwnershipError(
                        "Conversation ownership changed while its resources were retiring"
                    )
                connection.executemany(
                    "DELETE FROM lifecycle_response_fences WHERE participant_id = ?",
                    ((subagent_id,) for subagent_id in ids["subagent_ids"]),
                )
                connection.executemany(
                    "DELETE FROM subagent_results WHERE subagent_id = ?",
                    ((subagent_id,) for subagent_id in ids["subagent_ids"]),
                )
                connection.executemany(
                    "DELETE FROM subagent_runs WHERE subagent_id = ?",
                    ((subagent_id,) for subagent_id in ids["subagent_ids"]),
                )
                connection.execute("DELETE FROM agent_runs WHERE conversation_id = ?", (owner,))
                connection.execute(
                    "DELETE FROM mailbox_deliveries WHERE message_id IN "
                    "(SELECT message_id FROM messages WHERE conversation_id = ?)", (owner,),
                )
                connection.execute("DELETE FROM messages WHERE conversation_id = ?", (owner,))
                connection.execute(
                    "DELETE FROM task_dependencies WHERE blocker_task_id IN "
                    "(SELECT task_id FROM tasks WHERE conversation_id = ?) OR blocked_task_id IN "
                    "(SELECT task_id FROM tasks WHERE conversation_id = ?)", (owner, owner),
                )
                connection.execute(
                    "DELETE FROM task_outputs WHERE task_id IN "
                    "(SELECT task_id FROM tasks WHERE conversation_id = ?)", (owner,),
                )
                connection.execute("DELETE FROM tasks WHERE conversation_id = ?", (owner,))
                connection.execute("DELETE FROM teams WHERE conversation_id = ?", (owner,))
                connection.execute("DELETE FROM scope_counters WHERE conversation_id = ?", (owner,))

        return ids

    def conversation_agent_ids(self, conversation_id: str) -> dict[str, list[str]]:
        """Read durable run/task/subagent ownership without mutating records."""

        owner = str(conversation_id or "").strip()
        if not owner:
            return {"run_ids": [], "task_ids": [], "subagent_ids": []}
        with closing(self._connect()) as connection:
            run_ids = [
                str(row["run_id"])
                for row in connection.execute(
                    "SELECT run_id FROM agent_runs WHERE conversation_id = ?",
                    (owner,),
                ).fetchall()
            ]
            task_ids = [
                str(row["task_id"])
                for row in connection.execute(
                    "SELECT task_id FROM tasks WHERE conversation_id = ?",
                    (owner,),
                ).fetchall()
            ]
            subagent_ids = [
                str(row["subagent_id"])
                for row in connection.execute(
                    """
                    WITH RECURSIVE owned_subagents(subagent_id) AS (
                        SELECT subagent_id FROM subagent_runs
                        WHERE parent_run_id IN (
                            SELECT run_id FROM agent_runs WHERE conversation_id = ?
                        ) OR task_id IN (
                            SELECT task_id FROM tasks WHERE conversation_id = ?
                        )
                        UNION
                        SELECT child.subagent_id
                        FROM subagent_runs AS child
                        JOIN owned_subagents AS parent
                          ON child.parent_run_id = parent.subagent_id
                    )
                    SELECT subagent_id FROM owned_subagents
                    """,
                    (owner, owner),
                ).fetchall()
            ]
        return {
            "run_ids": run_ids,
            "task_ids": task_ids,
            "subagent_ids": subagent_ids,
        }

    @staticmethod
    def _normalize_members(value: Any) -> list[dict[str, str]]:
        if not isinstance(value, list):
            return []
        members: list[dict[str, str]] = []
        seen: set[str] = set()
        for item in value:
            if not isinstance(item, dict):
                continue
            member_id = str(item.get("id") or item.get("member_id") or item.get("name") or "").strip()
            if not member_id or member_id in seen:
                continue
            seen.add(member_id)
            members.append({
                "id": member_id,
                "role": str(item.get("role") or "").strip(),
                "agent_type": str(item.get("agent_type") or "general-purpose").strip() or "general-purpose",
                "description": str(item.get("description") or "").strip(),
            })
        return members

    def _import_legacy_json(self) -> None:
        LegacySwarmMigrator(self).run()

    def _import_legacy_state(
        self,
        connection: sqlite3.Connection,
        state: dict[str, Any],
        fallback_scope: str,
        source: Path,
    ) -> dict[str, Any]:
        counts = {
            "messages": 0,
            "tasks": 0,
            "task_outputs": 0,
            "teams": 0,
        }
        record_ids: dict[str, list[str]] = {
            "messages": [],
            "tasks": [],
            "task_outputs": [],
            "teams": [],
        }
        scopes: set[str] = {fallback_scope}
        for raw in state.get("messages") or []:
            if not isinstance(raw, dict):
                continue
            payload = dict(raw)
            payload["conversation_id"] = str(payload.get("conversation_id") or fallback_scope)
            scopes.add(payload["conversation_id"])
            message_id = str(payload.get("message_id") or _new_id("msg"))
            self._insert_legacy_unique(
                connection,
                table="messages",
                id_column="message_id",
                record_id=message_id,
                payload=payload,
                source=source,
                insert=lambda record: self._insert_message(connection, record),
                normalize=lambda record: {
                    "message_id": str(record.get("message_id") or _new_id("msg")),
                    "sender_id": str(record.get("sender_id") or ""),
                    "recipient_id": str(record.get("recipient_id") or ""),
                    "content": str(record.get("content") or ""),
                    "conversation_id": str(record.get("conversation_id") or fallback_scope),
                    "team_name": str(record.get("team_name") or ""),
                    "task_id": str(record.get("task_id") or ""),
                "created_at": int(record.get("created_at") or epoch_ms()),
                    "seq": int(record.get("seq") or 0),
                },
            )
            counts["messages"] += 1
            record_ids["messages"].append(message_id)

        dependency_edges: set[tuple[str, str]] = set()
        for raw in state.get("tasks") or []:
            if not isinstance(raw, dict):
                continue
            payload = dict(raw)
            payload["conversation_id"] = str(payload.get("conversation_id") or fallback_scope)
            scopes.add(payload["conversation_id"])
            task = self._new_task(payload, int(payload.get("seq") or 0))
            counts["tasks"] += 1
            record_ids["tasks"].append(task["task_id"])
            outputs = list(task.pop("outputs", []))
            blocks = list(task.get("blocks", []))
            blocked_by = list(task.get("blocked_by", []))
            existing = connection.execute(
                "SELECT payload_json FROM tasks WHERE task_id = ?",
                (task["task_id"],),
            ).fetchone()
            if existing is not None:
                if json.loads(existing["payload_json"]) != self._task_storage_payload(task):
                    raise RuntimeError(
                        f"Conflicting legacy task id {task['task_id']} while importing {source}"
                    )
            else:
                self._insert_task(connection, task)
            for output_raw in outputs:
                if not isinstance(output_raw, dict):
                    continue
                output = {
                    "output_id": str(output_raw.get("output_id") or _new_id("task_output")),
                    "author_id": str(output_raw.get("author_id") or ""),
                    "content": str(output_raw.get("content") or ""),
                "created_at": int(output_raw.get("created_at") or epoch_ms()),
                    "seq": int(output_raw.get("seq") or 0),
                }
                existing_output = connection.execute(
                    """
                    SELECT task_id, payload_json FROM task_outputs
                    WHERE output_id = ?
                    """,
                    (output["output_id"],),
                ).fetchone()
                if existing_output is None:
                    connection.execute(
                        """
                        INSERT INTO task_outputs(output_id, task_id, created_at, seq, payload_json)
                        VALUES (?, ?, ?, ?, ?)
                        """,
                        (
                            output["output_id"],
                            task["task_id"],
                            output["created_at"],
                            output["seq"],
                            _json(output),
                        ),
                    )
                elif (
                    existing_output["task_id"] != task["task_id"]
                    or json.loads(existing_output["payload_json"]) != output
                ):
                    raise RuntimeError(
                        f"Conflicting legacy output id {output['output_id']} while importing {source}"
                    )
                counts["task_outputs"] += 1
                record_ids["task_outputs"].append(output["output_id"])
            dependency_edges.update((task["task_id"], blocked) for blocked in blocks if blocked != task["task_id"])
            dependency_edges.update((blocker, task["task_id"]) for blocker in blocked_by if blocker != task["task_id"])

        connection.executemany(
            """
            INSERT OR IGNORE INTO task_dependencies(blocker_task_id, blocked_task_id)
            VALUES (?, ?)
            """,
            sorted(dependency_edges),
        )

        for raw in state.get("teams") or []:
            if not isinstance(raw, dict):
                continue
            payload = dict(raw)
            payload["conversation_id"] = str(payload.get("conversation_id") or fallback_scope)
            scopes.add(payload["conversation_id"])
            team = {
                "team_id": str(payload.get("team_id") or _new_id("team")),
                "team_name": str(payload.get("team_name") or ""),
                "description": str(payload.get("description") or ""),
                "conversation_id": payload["conversation_id"],
                "created_by": str(payload.get("created_by") or ""),
                "created_at": int(payload.get("created_at") or epoch_ms()),
                "updated_at": int(payload.get("updated_at") or epoch_ms()),
                "members": self._normalize_members(payload.get("members")),
                "seq": int(payload.get("seq") or 0),
            }
            counts["teams"] += 1
            record_ids["teams"].append(team["team_id"])
            existing = connection.execute(
                "SELECT payload_json FROM teams WHERE team_id = ?",
                (team["team_id"],),
            ).fetchone()
            if existing is not None:
                if json.loads(existing["payload_json"]) != team:
                    raise RuntimeError(
                        f"Conflicting legacy team id {team['team_id']} while importing {source}"
                    )
            else:
                try:
                    self._insert_team(connection, team)
                except sqlite3.IntegrityError as error:
                    raise RuntimeError(
                        f"Conflicting legacy team {team['team_name']} while importing {source}"
                    ) from error

        high_water = int(state.get("high_water") or 0)
        for scope in scopes:
            record_max = connection.execute(
                """
                SELECT MAX(seq) FROM (
                    SELECT seq FROM messages WHERE conversation_id = ?
                    UNION ALL SELECT seq FROM tasks WHERE conversation_id = ?
                    UNION ALL SELECT seq FROM teams WHERE conversation_id = ?
                )
                """,
                (scope, scope, scope),
            ).fetchone()[0]
            output_max = connection.execute(
                """
                SELECT MAX(task_outputs.seq)
                FROM task_outputs
                JOIN tasks ON tasks.task_id = task_outputs.task_id
                WHERE tasks.conversation_id = ?
                """,
                (scope,),
            ).fetchone()[0]
            self._set_high_water(
                connection,
                scope,
                max(high_water if scope == fallback_scope else 0, int(record_max or 0), int(output_max or 0)),
            )
        return {"counts": counts, "record_ids": record_ids}

    @staticmethod
    def _verify_legacy_records(
        connection: sqlite3.Connection,
        record_ids: dict[str, list[str]],
        source: Path,
    ) -> str:
        identifiers = {
            "messages": "message_id",
            "tasks": "task_id",
            "task_outputs": "output_id",
            "teams": "team_id",
        }
        canonical_records: list[dict[str, Any]] = []
        for table, ids in record_ids.items():
            id_column = identifiers[table]
            for record_id in ids:
                found = connection.execute(
                    f"SELECT payload_json FROM {table} WHERE {id_column} = ?",
                    (record_id,),
                ).fetchone()
                if found is None:
                    raise RuntimeError(
                        f"Legacy import verification failed for {source}: "
                        f"missing {table}.{id_column}={record_id}"
                    )
                canonical_records.append({
                    "table": table,
                    "id": record_id,
                    "payload": json.loads(found["payload_json"]),
                })
        canonical_records.sort(key=lambda item: (item["table"], item["id"]))
        return sha256(_json(canonical_records).encode("utf-8")).hexdigest()

    @staticmethod
    def _insert_legacy_unique(
        connection: sqlite3.Connection,
        *,
        table: str,
        id_column: str,
        record_id: str,
        payload: dict[str, Any],
        source: Path,
        insert: Any,
        normalize: Any,
    ) -> None:
        record = normalize({**payload, id_column: record_id})
        existing = connection.execute(
            f"SELECT payload_json FROM {table} WHERE {id_column} = ?",
            (record_id,),
        ).fetchone()
        if existing is None:
            insert(record)
            return
        if json.loads(existing["payload_json"]) != record:
            raise RuntimeError(
                f"Conflicting legacy {id_column} {record_id} while importing {source}"
            )
