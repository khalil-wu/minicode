"""Schema and legacy-data migration orchestration for the swarm store."""

from __future__ import annotations

import json
import logging
import sqlite3
from dataclasses import dataclass
from hashlib import sha256
from typing import Any, Sequence

from backend.agent.runtime_records import epoch_ms

logger = logging.getLogger(__name__)

MIGRATION_KEY = "legacy_json_import_v1"
MIGRATION_REPORT_KEY = "legacy_json_import_report_v1"
_LEGACY_SWARM_KEYS = frozenset({"messages", "tasks", "teams", "task_outputs", "seq"})


def _is_legacy_swarm_payload(data: Any) -> bool:
    if not isinstance(data, dict):
        return False
    return not data or bool(set(data.keys()) & _LEGACY_SWARM_KEYS)


def _split_sql_statements(sql: str) -> list[str]:
    """Split a migration SQL script into executable statements, ignoring trailing comments/whitespace."""
    statements: list[str] = []
    buf: list[str] = []
    has_code = False
    i = 0
    n = len(sql)
    in_single = False
    in_double = False
    in_line_comment = False
    in_block_comment = False
    while i < n:
        ch = sql[i]
        nxt = sql[i + 1] if i + 1 < n else ""
        if in_line_comment:
            buf.append(ch)
            if ch == "\n":
                in_line_comment = False
            i += 1
            continue
        if in_block_comment:
            buf.append(ch)
            if ch == "*" and nxt == "/":
                buf.append(nxt)
                in_block_comment = False
                i += 2
                continue
            i += 1
            continue
        if in_single:
            buf.append(ch)
            if ch == "'":
                if nxt == "'":
                    buf.append(nxt)
                    i += 2
                    continue
                in_single = False
            i += 1
            continue
        if in_double:
            buf.append(ch)
            if ch == '"':
                if nxt == '"':
                    buf.append(nxt)
                    i += 2
                    continue
                in_double = False
            i += 1
            continue
        if ch == "-" and nxt == "-":
            buf.append(ch)
            buf.append(nxt)
            in_line_comment = True
            i += 2
            continue
        if ch == "/" and nxt == "*":
            buf.append(ch)
            buf.append(nxt)
            in_block_comment = True
            i += 2
            continue
        if ch == "'":
            in_single = True
            has_code = True
            buf.append(ch)
            i += 1
            continue
        if ch == '"':
            in_double = True
            has_code = True
            buf.append(ch)
            i += 1
            continue
        buf.append(ch)
        if not ch.isspace() and ch != ";":
            has_code = True
        if ch == ";":
            candidate = "".join(buf)
            if has_code and sqlite3.complete_statement(candidate):
                statements.append(candidate.strip())
                buf.clear()
                has_code = False
            elif not has_code:
                buf.clear()
        i += 1
    tail = "".join(buf).strip()
    if tail and has_code:
        statements.append(tail)
    return statements


def _json(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), sort_keys=True)


class LegacySwarmMigrator:
    """One-shot importer for pre-SQLite swarm JSON snapshots.

    Record normalization and insertion remain store-owned so the migrator does
    not duplicate canonical persistence rules. This class owns discovery,
    verification, reporting, and the one-shot migration marker.
    """

    def __init__(self, store: Any) -> None:
        self.store = store

    def run(self) -> None:
        with self.store._write() as connection:
            if connection.execute(
                "SELECT 1 FROM metadata WHERE key = ?",
                (MIGRATION_KEY,),
            ).fetchone():
                if not connection.execute(
                    "SELECT 1 FROM metadata WHERE key = ?",
                    (MIGRATION_REPORT_KEY,),
                ).fetchone():
                    unverified_legacy = False
                    for path in sorted(self.store.root.glob("*.json")):
                        try:
                            parsed = json.loads(path.read_bytes().decode("utf-8"))
                        except Exception:
                            unverified_legacy = True
                            break
                        if not _is_legacy_swarm_payload(parsed):
                            continue
                        # Verify any legacy records from retained JSON files already exist in SQLite.
                        for table, key_name, id_field in (
                            ("messages", "messages", "message_id"),
                            ("tasks", "tasks", "task_id"),
                            ("teams", "teams", "team_id"),
                        ):
                            for raw_entry in parsed.get(key_name) or []:
                                if not isinstance(raw_entry, dict):
                                    continue
                                record_id = str(raw_entry.get(id_field) or "").strip()
                                if record_id and not connection.execute(
                                    f"SELECT 1 FROM {table} WHERE {id_field} = ?",
                                    (record_id,),
                                ).fetchone():
                                    unverified_legacy = True
                                    break
                            if unverified_legacy:
                                break
                        if unverified_legacy:
                            break
                    empty_report = {
                        "version": 1,
                        "completed_at": epoch_ms(),
                        "verified": not unverified_legacy,
                        "totals": {
                            "messages": 0,
                            "tasks": 0,
                            "task_outputs": 0,
                            "teams": 0,
                        },
                        "canonical_sha256": sha256(b"[]").hexdigest(),
                        "sources": [],
                    }
                    connection.execute(
                        "INSERT INTO metadata(key, value) VALUES (?, ?)",
                        (MIGRATION_REPORT_KEY, _json(empty_report)),
                    )
                return

            sources: list[dict[str, Any]] = []
            totals = {
                "messages": 0,
                "tasks": 0,
                "task_outputs": 0,
                "teams": 0,
            }
            for path in sorted(self.store.root.glob("*.json")):
                try:
                    source_bytes = path.read_bytes()
                    state = json.loads(source_bytes.decode("utf-8"))
                except Exception as error:
                    raise RuntimeError(f"Failed to import legacy swarm store {path}: {error}") from error
                if not _is_legacy_swarm_payload(state):
                    logger.debug(
                        "Skipping non-legacy JSON file in swarm store directory: %s",
                        path.name,
                    )
                    continue
                fallback_scope = "" if path.stem == "global" else path.stem
                imported = self.store._import_legacy_state(
                    connection,
                    state,
                    fallback_scope,
                    path,
                )
                canonical_sha256 = self.store._verify_legacy_records(
                    connection,
                    imported["record_ids"],
                    path,
                )
                counts = imported["counts"]
                for key in totals:
                    totals[key] += int(counts[key])
                sources.append({
                    "path": path.name,
                    "sha256": sha256(source_bytes).hexdigest(),
                    "canonical_sha256": canonical_sha256,
                    "counts": counts,
                })

            canonical_manifest = [
                {
                    "path": source["path"],
                    "canonical_sha256": source["canonical_sha256"],
                }
                for source in sources
            ]
            report = {
                "version": 1,
                        "completed_at": epoch_ms(),
                "verified": True,
                "totals": totals,
                "canonical_sha256": sha256(_json(canonical_manifest).encode("utf-8")).hexdigest(),
                "sources": sources,
            }
            connection.execute(
                "INSERT INTO metadata(key, value) VALUES (?, ?)",
                (MIGRATION_KEY, str(epoch_ms())),
            )
            connection.execute(
                "INSERT INTO metadata(key, value) VALUES (?, ?)",
                (MIGRATION_REPORT_KEY, _json(report)),
            )


class SchemaMigrationRunner:
    """Applies an ordered schema manifest and verifies immutable history."""

    def __init__(self, migrations: Sequence["SchemaMigration"]) -> None:
        ordered = tuple(sorted(migrations, key=lambda migration: migration.version))
        versions = [migration.version for migration in ordered]
        if versions != list(range(1, len(ordered) + 1)):
            raise ValueError("schema migrations must be contiguous and start at version 1")
        self.migrations = ordered

    def run(self, connection: Any) -> int:
        has_metadata = connection.execute(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'metadata'"
        ).fetchone() is not None
        current_version = 0
        if has_metadata:
            row = connection.execute(
                "SELECT value FROM metadata WHERE key = 'schema_version'"
            ).fetchone()
            current_version = int(row["value"]) if row is not None else 0

        max_version = self.migrations[-1].version if self.migrations else 0
        if current_version > max_version:
            raise RuntimeError(
                f"database schema_version v{current_version} is newer than supported v{max_version}; "
                "downgrading is not supported"
            )

        for migration in self.migrations:
            checksum = migration.checksum
            key = f"migration_checksum_v{migration.version}"
            existing = None
            if has_metadata:
                existing = connection.execute(
                    "SELECT value FROM metadata WHERE key = ?",
                    (key,),
                ).fetchone()
            if existing is not None and str(existing["value"]) != checksum:
                raise RuntimeError(
                    f"migration checksum mismatch for v{migration.version}: "
                    f"expected {existing['value']}, got {checksum}"
                )
            if migration.version > current_version:
                # executescript commits the caller's transaction before DDL.
                # Execute complete SQL statements within the store's existing
                # transaction so schema and version/checksum advance together.
                for statement in _split_sql_statements(migration.sql):
                    connection.execute(statement)
                has_metadata = True
                current_version = migration.version
            if existing is None:
                connection.execute(
                    "INSERT INTO metadata(key, value) VALUES (?, ?)",
                    (key, checksum),
                )
            connection.execute(
                "INSERT OR REPLACE INTO metadata(key, value) VALUES ('schema_version', ?)",
                (str(current_version),),
            )
        return current_version

    @staticmethod
    def record_or_verify(connection: Any, version: int) -> str:
        rows = connection.execute(
            """
            SELECT type, name, tbl_name, sql
            FROM sqlite_master
            WHERE name NOT LIKE 'sqlite_%' AND sql IS NOT NULL
            ORDER BY type, name
            """
        ).fetchall()
        manifest = [
            {
                "type": str(row["type"]),
                "name": str(row["name"]),
                "table": str(row["tbl_name"]),
                "sql": " ".join(str(row["sql"]).split()),
            }
            for row in rows
        ]
        checksum = sha256(_json(manifest).encode("utf-8")).hexdigest()
        key = f"schema_checksum_v{int(version)}"
        existing = connection.execute(
            "SELECT value FROM metadata WHERE key = ?",
            (key,),
        ).fetchone()
        if existing is not None and str(existing["value"]) != checksum:
            raise RuntimeError(
                f"schema checksum mismatch for v{version}: "
                f"expected {existing['value']}, got {checksum}"
            )
        if existing is None:
            connection.execute(
                "INSERT INTO metadata(key, value) VALUES (?, ?)",
                (key, checksum),
            )
        return checksum


@dataclass(frozen=True)
class SchemaMigration:
    version: int
    sql: str

    @property
    def checksum(self) -> str:
        manifest = {
            "version": self.version,
            "sql": " ".join(self.sql.split()),
        }
        return sha256(_json(manifest).encode("utf-8")).hexdigest()
