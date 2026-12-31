"""Indexed thread summaries and keyset pagination over committed conversations."""
from __future__ import annotations

import base64
from contextlib import contextmanager
import json
import logging
import os
import sqlite3
import threading
import uuid
import weakref

from backend.conversations.models import ConversationSummary


SORT_COLUMNS = {"created_at": "created_at", "updated_at": "updated_at", "recency_at": "recency_at",
    "section_position": "section_position", "sidebar_position": "sidebar_position"}
_UNRANKED = 2**63 - 1
logger = logging.getLogger(__name__)
ATTACHED_PARENT = "coalesce(json_extract(payload, '$.attached_to_thread_id'),'')"
NOT_EPHEMERAL = "coalesce(json_extract(payload, '$.ephemeral'), 0)=0"


def _decode_summary(payload, *, first_user_text: str = ""):
    from backend.conversations.read_state import initial_read_state

    item = json.loads(payload)
    if first_user_text and not item.get("first_user_text"):
        item["first_user_text"] = first_user_text
    item["read_state"] = item.get("read_state") or initial_read_state(item["id"], item.get("has_unread_turn", False))
    return item


_SCHEMA_DDL = """
CREATE TABLE IF NOT EXISTS directory_state (singleton INTEGER PRIMARY KEY CHECK(singleton=1),
    instance_id TEXT NOT NULL, revision INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS threads (id TEXT PRIMARY KEY, created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL, recency_at TEXT NOT NULL, provider TEXT NOT NULL,
    source_kind TEXT NOT NULL, archived INTEGER NOT NULL, conversation_type TEXT NOT NULL,
    project_id TEXT, project_key TEXT NOT NULL, cwd TEXT NOT NULL, parent_id TEXT NOT NULL, pinned INTEGER NOT NULL,
    payload TEXT NOT NULL, change_revision INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS directory_created ON threads(archived,conversation_type,created_at,id);
CREATE INDEX IF NOT EXISTS directory_updated ON threads(archived,conversation_type,updated_at,id);
CREATE INDEX IF NOT EXISTS directory_recency ON threads(archived,conversation_type,recency_at,id);
CREATE INDEX IF NOT EXISTS directory_project ON threads(project_id,archived,updated_at,id);
CREATE INDEX IF NOT EXISTS directory_sidebar_project ON threads(project_key,archived,updated_at,id);
CREATE INDEX IF NOT EXISTS directory_parent ON threads(parent_id);
CREATE INDEX IF NOT EXISTS directory_attached ON threads(
    coalesce(json_extract(payload, '$.attached_to_thread_id'),''),archived,created_at,id);
CREATE TABLE IF NOT EXISTS thread_search_meta (
    thread_id TEXT PRIMARY KEY,
    revision INTEGER NOT NULL,
    first_user_text TEXT NOT NULL,
    fts_rowid INTEGER NOT NULL
);
CREATE VIRTUAL TABLE IF NOT EXISTS thread_search_fts USING fts5(
    thread_id UNINDEXED,
    title,
    summary,
    body,
    tokenize='trigram'
);
"""


def _close_sqlite_connection(conn_box: list[sqlite3.Connection | None]) -> None:
    conn = conn_box[0]
    conn_box[0] = None
    if conn is not None:
        try:
            conn.close()
        except Exception:
            pass


class ConversationDirectory:
    def __init__(self, repository):
        self.repository = repository
        self.path = repository.storage_root / ".conversation-directory.sqlite3"
        self._indexed_source = None
        self._conn_lock = threading.RLock()
        self._conn_box: list[sqlite3.Connection | None] = [None]
        self._conn_inode: tuple[int, int] | None = None
        self._connect_depth = 0
        self._finalizer = weakref.finalize(self, _close_sqlite_connection, self._conn_box)

    def close(self) -> None:
        with self._conn_lock:
            _close_sqlite_connection(self._conn_box)
            self._conn_inode = None
            self._connect_depth = 0

    def _current_file_inode(self) -> tuple[int, int] | None:
        try:
            st = self.path.stat()
            return (st.st_dev, st.st_ino)
        except OSError:
            return None

    def _open_connection(self):
        with self._conn_lock:
            existing = self._conn_box[0]
            if existing is not None:
                current_inode = self._current_file_inode()
                if current_inode is not None and current_inode == self._conn_inode:
                    return existing
                _close_sqlite_connection(self._conn_box)
                self._conn_inode = None

            if self.path.exists():
                try:
                    with self.path.open("rb") as fh:
                        header = fh.read(16)
                except OSError:
                    header = b""
                if header and header != b"SQLite format 3\x00":
                    err = sqlite3.DatabaseError("file is not a database")
                    err.sqlite_errorcode = sqlite3.SQLITE_NOTADB
                    raise err

            connection = sqlite3.connect(self.path, check_same_thread=False)
            connection.row_factory = sqlite3.Row
            try:
                connection.execute("PRAGMA busy_timeout=5000")
                connection.execute("PRAGMA journal_mode=WAL")
                connection.execute("PRAGMA synchronous=NORMAL")
                connection.execute("PRAGMA temp_store=MEMORY")
                connection.executescript(_SCHEMA_DDL)
                self._conn_box[0] = connection
                self._conn_inode = self._current_file_inode()
                return connection
            except BaseException:
                connection.close()
                raise

    @contextmanager
    def connect(self):
        # All index users share publication ownership, including recovery of
        # a confirmed corrupt SQLite file. Canonical manifests are untouched.
        with self.repository._store_lock(), self._conn_lock:
            try:
                connection = self._open_connection()
            except sqlite3.DatabaseError as error:
                if error.sqlite_errorcode & 0xFF not in {sqlite3.SQLITE_CORRUPT, sqlite3.SQLITE_NOTADB}:
                    raise
                self.close()
                backup = self.path.parent / "db-backups" / uuid.uuid4().hex
                backup.mkdir(parents=True)
                for suffix in ("", "-wal", "-shm", "-journal"):
                    source = self.path.with_name(self.path.name + suffix)
                    if source.exists():
                        source.rename(backup / source.name)
                self._indexed_source = None
                logger.warning("Preserved corrupt conversation directory at %s before rebuilding: %s", backup, error)
                connection = self._open_connection()
            is_outer = self._connect_depth == 0
            self._connect_depth += 1
            try:
                if is_outer:
                    with connection:
                        yield connection
                else:
                    yield connection
            except sqlite3.DatabaseError as error:
                if error.sqlite_errorcode & 0xFF in {sqlite3.SQLITE_CORRUPT, sqlite3.SQLITE_NOTADB}:
                    self.close()
                raise
            finally:
                self._connect_depth = max(0, self._connect_depth - 1)

    _UPSERT = """INSERT INTO threads VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET created_at=excluded.created_at, updated_at=excluded.updated_at,
            recency_at=excluded.recency_at, provider=excluded.provider, source_kind=excluded.source_kind,
            archived=excluded.archived, conversation_type=excluded.conversation_type,
            project_id=excluded.project_id, project_key=excluded.project_key, cwd=excluded.cwd, parent_id=excluded.parent_id,
            pinned=excluded.pinned, payload=excluded.payload, change_revision=excluded.change_revision
        WHERE threads.payload != excluded.payload"""

    @staticmethod
    def _values(summary, revision, project_keys):
        from backend.conversations.sidebar_order import project_key

        membership = summary.project_id if summary.project_id is not None else summary.worktree_path or summary.workspace_root
        if membership not in project_keys:
            project_keys[membership] = project_key(membership)
        # Encoding owns the resulting string; deepcopying all summary fields
        # first adds no ownership boundary to the stored JSON.
        payload = json.dumps(vars(summary), ensure_ascii=False, separators=(",", ":"))
        return (summary.id, summary.created_at, summary.updated_at, summary.content_updated_at or summary.updated_at,
            summary.model_selection.get("provider", ""), summary.thread_source, summary.archived, summary.conversation_type,
            summary.project_id, project_keys[membership], summary.execution_cwd or summary.worktree_path or summary.workspace_root,
            summary.parent_conversation_id, summary.pinned, payload, revision)

    @staticmethod
    def _delete_fts_row(connection: sqlite3.Connection, conversation_id: str) -> None:
        row = connection.execute(
            "SELECT fts_rowid FROM thread_search_meta WHERE thread_id=?",
            (conversation_id,),
        ).fetchone()
        if row is not None:
            connection.execute("DELETE FROM thread_search_fts WHERE rowid=?", (row[0],))
            connection.execute("DELETE FROM thread_search_meta WHERE thread_id=?", (conversation_id,))

    @classmethod
    def _upsert_fts_row(
        cls,
        connection: sqlite3.Connection,
        summary: ConversationSummary,
        *,
        first_user_text: str,
        body: str,
    ) -> None:
        title = str(getattr(summary, "title", "") or "")
        summary_text = str(getattr(summary, "summary", "") or "")
        cls._delete_fts_row(connection, summary.id)
        cursor = connection.execute(
            "INSERT INTO thread_search_fts(thread_id, title, summary, body) VALUES (?,?,?,?)",
            (summary.id, title, summary_text, body),
        )
        connection.execute(
            "INSERT OR REPLACE INTO thread_search_meta(thread_id, revision, first_user_text, fts_rowid) VALUES (?,?,?,?)",
            (summary.id, int(getattr(summary, "revision", 0) or 0), first_user_text, int(cursor.lastrowid)),
        )

    def committed(
        self,
        summary: ConversationSummary | None,
        *,
        conversation_id: str,
        revision: int,
        transcript: list[dict] | None = None,
    ):
        # Until the first directory query, the existing manifests remain the
        # only index. Once built, every writer publishes its committed row.
        if not self.path.exists():
            return
        with self.connect() as connection:
            if summary is None:
                connection.execute("DELETE FROM threads WHERE id=?", (conversation_id,))
                self._delete_fts_row(connection, conversation_id)
            else:
                connection.execute(self._UPSERT, self._values(summary, revision, {}))
                if transcript is not None:
                    from backend.conversations.search import extract_public_search_fields

                    first_user_text, body = extract_public_search_fields(transcript)
                    self._upsert_fts_row(
                        connection,
                        summary,
                        first_user_text=first_user_text,
                        body=body,
                    )
                else:
                    # A missed publication may have changed the transcript.
                    # Only carry forward the body from the preceding revision.
                    existing = connection.execute(
                        "SELECT fts_rowid, first_user_text FROM thread_search_meta WHERE thread_id=? AND revision=?",
                        (conversation_id, summary.revision - 1),
                    ).fetchone()
                    if existing is not None:
                        fts_row = connection.execute(
                            "SELECT body FROM thread_search_fts WHERE rowid=?",
                            (existing["fts_rowid"],),
                        ).fetchone()
                        if fts_row is not None:
                            self._upsert_fts_row(
                                connection,
                                summary,
                                first_user_text=str(getattr(summary, "first_user_text", "") or existing["first_user_text"] or ""),
                                body=str(fts_row["body"] or ""),
                            )
            # A missing revision may be an interrupted publication. Leave the
            # repair boundary behind it so a normal read rebuilds that gap.
            connection.execute("UPDATE directory_state SET revision=? WHERE singleton=1 AND revision=?",
                (revision, revision - 1))

    def reordered(self, revision):
        if self.path.exists():
            with self.connect() as connection:
                connection.execute("UPDATE directory_state SET revision=? WHERE singleton=1 AND revision=?", (revision, revision - 1))

    def _repair(self):
        repository = self.repository
        while True:
            with repository._store_lock():
                instance = repository._read_or_create_store_instance_id_unlocked()
                revision = repository._read_store_revision_unlocked()
            # Cold migration reads atomic manifests outside the publication
            # lock. A concurrent writer changes revision and restarts capture.
            with repository._process_lock:
                repository._ensure_summary_index_loaded()
                summaries = dict(repository._summary_index)
                # History recovery can replace a cached summary with an older
                # readable generation while the manifest's file stamp stays
                # unchanged. The directory must publish that observed revision.
                source = (instance, revision, {identifier: (repository._summary_index_stamps[identifier], summary.revision)
                    for identifier, summary in summaries.items()})
            project_keys = {}
            prepared = (None if source == self._indexed_source else
                [self._values(summary, revision, project_keys) for summary in summaries.values()])
            with repository._store_lock(), self.connect() as connection:
                if revision != repository._read_store_revision_unlocked() or instance != repository._read_or_create_store_instance_id_unlocked():
                    continue
                state = connection.execute("SELECT instance_id,revision FROM directory_state WHERE singleton=1").fetchone()
                # Discovery still observes external file edits. An unchanged
                # source and published index need no JSON encoding or upserts.
                if prepared is None and state is not None and (state[0], state[1]) == (instance, revision):
                    return
                if prepared is None:
                    prepared = [self._values(summary, revision, project_keys) for summary in summaries.values()]
                previous = {row[0] for row in connection.execute("SELECT id FROM threads")}
                if state is not None and state[0] != instance:
                    connection.execute("DELETE FROM threads")
                    connection.execute("DELETE FROM thread_search_fts")
                    connection.execute("DELETE FROM thread_search_meta")
                    previous = set()
                connection.executemany(self._UPSERT, prepared)
                for identifier in previous - summaries.keys():
                    connection.execute("DELETE FROM threads WHERE id=?", (identifier,))
                    self._delete_fts_row(connection, identifier)
                connection.execute("INSERT OR REPLACE INTO directory_state VALUES (1,?,?)", (instance, revision))
            self._indexed_source = source
            return

    def _sync_fts_index(self) -> dict[str, ConversationSummary]:
        """Ensure every live thread has an up-to-date FTS5 document without mutating `_record_cache`."""
        self._repair()
        with self.repository._process_lock:
            summaries = dict(self.repository._summary_index)
        with self.connect() as connection:
            if connection.execute("PRAGMA user_version").fetchone()[0] == 0:
                # Legacy summary-only writes could publish an empty FTS body
                # at the current revision. Invalidate those rows once so the
                # usual public-history reader repairs them outside the lock.
                connection.execute(
                    "UPDATE thread_search_meta SET revision=-1 WHERE fts_rowid IN "
                    "(SELECT rowid FROM thread_search_fts WHERE body='')"
                )
                connection.execute("PRAGMA user_version=1")
            indexed_rows = {
                str(row["thread_id"]): int(row["revision"])
                for row in connection.execute("SELECT thread_id, revision FROM thread_search_meta")
            }
            stale_ids = [
                tid
                for tid, summary in summaries.items()
                if indexed_rows.get(tid) != int(getattr(summary, "revision", 0) or 0)
            ]
            removed_ids = set(indexed_rows) - set(summaries)
            for removed_id in removed_ids:
                self._delete_fts_row(connection, removed_id)
        if not stale_ids:
            return summaries
        extracted: list[tuple[ConversationSummary, str, str]] = []
        for tid in stale_ids:
            summary = summaries.get(tid)
            if summary is None:
                continue
            first_user_text, body = self.repository._read_public_search_fields_uncached(tid)
            extracted.append((summary, first_user_text, body))
        if extracted:
            with self.connect() as connection:
                for summary, first_user_text, body in extracted:
                    self._upsert_fts_row(
                        connection,
                        summary,
                        first_user_text=first_user_text,
                        body=body,
                    )
        return summaries

    def search_threads_fts(
        self,
        query: str,
        *,
        archived: bool | None = None,
    ) -> list[dict[str, object]]:
        """Full-text search across title, summary, and public transcript via SQLite FTS5."""
        from backend.conversations.search import extract_search_snippet

        trimmed = str(query or "").strip()
        if not trimmed:
            return []
        collapsed = " ".join(trimmed.split())
        summaries = self._sync_fts_index()
        matches: list[dict[str, object]] = []
        with self.connect() as connection:
            if len(collapsed) >= 3:
                fts_expr = '"' + collapsed.replace('"', '""') + '"'
                rows = connection.execute(
                    "SELECT m.thread_id, m.first_user_text, f.title, f.summary, f.body "
                    "FROM thread_search_fts f "
                    "JOIN thread_search_meta m ON m.fts_rowid = f.rowid "
                    "WHERE thread_search_fts MATCH ?",
                    (fts_expr,),
                ).fetchall()
            else:
                needle_lower = collapsed.lower()
                rows = connection.execute(
                    "SELECT m.thread_id, m.first_user_text, f.title, f.summary, f.body "
                    "FROM thread_search_fts f "
                    "JOIN thread_search_meta m ON m.fts_rowid = f.rowid "
                    "WHERE instr(lower(f.title), ?) > 0 "
                    "   OR instr(lower(f.summary), ?) > 0 "
                    "   OR instr(lower(f.body), ?) > 0",
                    (needle_lower, needle_lower, needle_lower),
                ).fetchall()
        needle_lower = collapsed.lower()
        for row in rows:
            tid = str(row["thread_id"])
            summary = summaries.get(tid)
            if summary is None:
                continue
            if archived is not None and bool(getattr(summary, "archived", False)) is not archived:
                continue
            title = str(row["title"] or "")
            summary_text = str(row["summary"] or "")
            body = str(row["body"] or "")
            first_user_text = str(row["first_user_text"] or "")
            snippet = ""
            if needle_lower not in title.lower() and needle_lower not in summary_text.lower():
                snippet = extract_search_snippet(body, collapsed)
            matches.append(
                {
                    "summary": summary,
                    "preview": summary_text or first_user_text or title,
                    "snippet": snippet or summary_text or first_user_text or title,
                }
            )
        return matches

    def search_body_candidate_ids_fts(self, query: str) -> set[str]:
        """Return candidate thread IDs whose public transcript body matches `query` via FTS5."""
        trimmed = str(query or "").strip()
        if not trimmed:
            return set()
        collapsed = " ".join(trimmed.split())
        self._sync_fts_index()
        with self.connect() as connection:
            if len(collapsed) >= 3:
                fts_expr = 'body : "' + collapsed.replace('"', '""') + '"'
                rows = connection.execute(
                    "SELECT thread_id FROM thread_search_fts WHERE thread_search_fts MATCH ?",
                    (fts_expr,),
                ).fetchall()
            else:
                needle_lower = collapsed.lower()
                rows = connection.execute(
                    "SELECT thread_id FROM thread_search_fts WHERE instr(lower(body), ?) > 0",
                    (needle_lower,),
                ).fetchall()
        return {str(row[0]) for row in rows}

    @staticmethod
    def _cursor(instance, sort_key, direction, value, identifier, *, backwards=False):
        payload = json.dumps([1, instance, sort_key, direction, value, identifier, backwards], separators=(",", ":"))
        return base64.urlsafe_b64encode(payload.encode()).decode().rstrip("=")

    @staticmethod
    def _read_cursor(cursor, instance, sort_key, direction):
        try:
            values = json.loads(base64.b64decode(cursor + "=" * (-len(cursor) % 4), altchars=b"-_", validate=True))
            version, stored_instance, stored_key, stored_direction, value, identifier, backwards = values
            # Only the manual sidebar has both saved slots and an unranked tail.
            if sort_key == "sidebar_position":
                valid_value = isinstance(value, str) or (type(value) is int and 0 <= value < _UNRANKED)
            else:
                valid_value = isinstance(value, int if sort_key.endswith("_position") else str)
            if (version != 1 or stored_instance != instance or stored_key != sort_key or stored_direction != direction
                    or not isinstance(identifier, str) or not isinstance(backwards, bool)
                    or not valid_value):
                raise ValueError("cursor does not match this directory or ordering")
            return value, identifier, backwards
        except (ValueError, TypeError, UnicodeDecodeError) as error:
            raise ValueError("Invalid conversation directory cursor") from error

    def page(self, query: dict | None = None):
        query = query or {}
        sort_key = query.get("sort_key") or "created_at"
        if sort_key not in SORT_COLUMNS:
            raise ValueError("Unknown conversation directory sort key")
        column = SORT_COLUMNS[sort_key]
        direction = query.get("sort_direction") or ("asc" if sort_key.endswith("_position") else "desc")
        if direction not in {"asc", "desc"}:
            raise ValueError("sort_direction must be asc or desc")
        limit = min(100, max(1, query.get("limit") if query.get("limit") is not None else 25))
        excluded = query.get("excluded_thread_ids") or []
        if len(excluded) > 100:
            raise ValueError("excluded_thread_ids accepts at most 100 entries")
        for identifier in excluded:
            self.repository._safe_id(identifier)
        if query.get("originators"):
            raise ValueError("originator filtering is not supported by the local thread directory")
        if query.get("parent_thread_id") and query.get("ancestor_thread_id"):
            raise ValueError("parent_thread_id and ancestor_thread_id are mutually exclusive")
        attached_to = query.get("attached_to_thread_id")
        if attached_to is not None:
            self.repository._safe_id(attached_to)
            if query.get("parent_thread_id") is not None or query.get("ancestor_thread_id") is not None:
                raise ValueError("attached_to_thread_id cannot be combined with parent_thread_id or ancestor_thread_id")
        include_attached_threads = bool(query.get("include_attached_threads", False))
        if include_attached_threads and not str(query.get("search_term") or "").strip():
            raise ValueError("include_attached_threads requires a non-empty search_term")
        if not query.get("use_state_db_only", False):
            self._repair()
        with self.repository._store_lock(), self.connect() as connection:
            state = connection.execute("SELECT * FROM directory_state WHERE singleton=1").fetchone()
            if state is None:
                raise ValueError("Conversation directory is not initialized; perform a normal directory read first")
            if include_attached_threads and attached_to is None and not query.get("parent_thread_id") and not query.get("ancestor_thread_id"):
                clauses, params = ["archived=?", NOT_EPHEMERAL], [bool(query.get("archived"))]
            else:
                clauses, params = ["archived=?", ATTACHED_PARENT + "=?", NOT_EPHEMERAL], [bool(query.get("archived")), attached_to or ""]
            if query.get("conversation_type") is not None:
                clauses.append("conversation_type=?")
                params.append(query["conversation_type"])
            sources = query.get("source_kinds")
            if sources:
                clauses.append("source_kind IN (" + ",".join("?" for _ in sources) + ")")
                params.extend(sources)
            elif attached_to is None and not (query.get("conversation_type") == "side_chat" and query.get("parent_thread_id")):
                clauses.append("conversation_type='main'")
                if query.get("conversation_type") is None and not (query.get("parent_thread_id") or query.get("ancestor_thread_id")):
                    clauses.append("source_kind IN ('user','cli','vscode','appServer','exec')")
            for key, field in (("model_providers", "provider"), ("excluded_thread_ids", "id")):
                values = query.get(key)
                if values:
                    clauses.append(field + (" NOT IN (" if key == "excluded_thread_ids" else " IN (") + ",".join("?" for _ in values) + ")")
                    params.extend(values)
            if "project_id" in query:
                if query["project_id"] == "":
                    raise ValueError("project_id must not be empty")
                if query["project_id"] is None:
                    clauses.append("(project_id IS NULL OR project_id='')")
                else:
                    clauses.append("project_id=?")
                    params.append(query["project_id"])
            cwd = query.get("cwd")
            if cwd is not None:
                paths = [cwd] if isinstance(cwd, str) else cwd
                clauses.append("cwd IN (" + ",".join("?" for _ in paths) + ")")
                params.extend(path if path.startswith("file:") else os.path.abspath(path) for path in paths)
            if query.get("search_term"):
                clauses.append(
                    "("
                    "(coalesce(json_extract(payload, '$.title'),'') NOT IN ('','New thread','New chat') "
                    "AND instr(lower(coalesce(json_extract(payload, '$.title'),'')),lower(?))>0) "
                    "OR instr(lower(coalesce(json_extract(payload, '$.summary'),'')),lower(?))>0 "
                    "OR instr(lower(coalesce(first_user_text,'')),lower(?))>0"
                    ")"
                )
                params.extend((query["search_term"], query["search_term"], query["search_term"]))
            if query.get("parent_thread_id"):
                clauses.append("parent_id=?")
                params.append(query["parent_thread_id"])
            if query.get("ancestor_thread_id"):
                clauses.append("id IN (WITH RECURSIVE descendants(id) AS (SELECT id FROM threads WHERE parent_id=? "
                    "UNION SELECT child.id FROM threads child JOIN descendants parent ON child.parent_id=parent.id) SELECT id FROM descendants)")
                params.append(query["ancestor_thread_id"])
                clauses.append("id!=?")
                params.append(query["ancestor_thread_id"])
            if "pinned" in query:
                clauses.append("pinned=?")
                params.append(query["pinned"])
            if "_sidebar_project" in query:
                aliases = query.get("_sidebar_legacy_roots", ())
                clauses.append("(project_key=? OR (project_id IS NULL AND project_key IN (" + ",".join("?" for _ in aliases) + ")))")
                params.extend((query["_sidebar_project"], *aliases))
            connection.execute("CREATE TEMP TABLE IF NOT EXISTS positions (thread_id TEXT PRIMARY KEY,section_id TEXT,position INTEGER)")
            connection.execute("CREATE TEMP TABLE IF NOT EXISTS sidebar_positions (thread_id TEXT PRIMARY KEY,position INTEGER)")
            connection.execute("DELETE FROM temp.positions")
            connection.execute("DELETE FROM temp.sidebar_positions")
            connection.executemany("INSERT INTO sidebar_positions VALUES (?,?)",
                ((identifier, position) for position, identifier in enumerate(query.get("_sidebar_order_ids", ()))))
            for section in self.repository.thread_sections.list():
                connection.executemany("INSERT INTO positions VALUES (?,?,?)", [(key[7:], section["id"], index)
                    for index, key in enumerate(section["item_keys"]) if key.startswith("thread:")])
            if "section_id" in query:
                clauses.append("positions.section_id IS ?")
                params.append(query["section_id"])
            cursor = query.get("cursor")
            backwards = False
            ascending = direction == "asc"
            if cursor:
                value, identifier, backwards = self._read_cursor(cursor, state["instance_id"], sort_key, direction)
                ascending = ascending != backwards
                comparison = ">" if ascending else "<"
                if sort_key == "sidebar_position" and isinstance(value, str):
                    # Walking backwards past the tail also includes the saved slots.
                    if ascending:
                        clauses.append("sidebar_position=? AND (updated_at,id)<(?,?)")
                    else:
                        clauses.append("(sidebar_position<? OR (updated_at,id)>(?,?))")
                    params.extend((_UNRANKED, value, identifier))
                elif sort_key == "sidebar_position":
                    # Saved positions are unique and independent of later activity.
                    clauses.append(f"sidebar_position {comparison} ?")
                    params.append(value)
                else:
                    clauses.append(f"({column},id) {comparison} (?,?)")
                    params.extend((value, identifier))
            order = "ASC" if ascending else "DESC"
            ordering = f"{column} {order},id {order}"
            if sort_key == "sidebar_position":
                # Native 311292 seeds at most five chats per project. 785732.es
                # retains the remaining input order, here thread_orders' base order.
                tail = "DESC" if ascending else "ASC"
                ordering = f"sidebar_position {order},updated_at {tail},id {tail}"
            rows = connection.execute(f"SELECT * FROM (SELECT threads.*,coalesce(positions.position,{_UNRANKED}) AS section_position,positions.section_id, "
                f"coalesce(sidebar_positions.position,{_UNRANKED}) AS sidebar_position, "
                "coalesce(nullif(json_extract(threads.payload, '$.first_user_text'),''), thread_search_meta.first_user_text, '') AS first_user_text "
                "FROM threads LEFT JOIN positions ON positions.thread_id=threads.id "
                "LEFT JOIN sidebar_positions ON sidebar_positions.thread_id=threads.id "
                "LEFT JOIN thread_search_meta ON thread_search_meta.thread_id=threads.id) WHERE " + " AND ".join(clauses).replace("positions.section_id", "section_id")
                + f" ORDER BY {ordering} LIMIT ?", [*params, limit + 1]).fetchall()
            has_more = len(rows) > limit
            rows = rows[:limit]
            if backwards:
                rows.reverse()

            def cursor_for(row, back):
                value = row[column]
                if sort_key == "sidebar_position" and value == _UNRANKED:
                    value = row["updated_at"]
                return self._cursor(state["instance_id"], sort_key, direction, value, row["id"], backwards=back)

            return {"data": [_decode_summary(row["payload"], first_user_text=str(row["first_user_text"] or "")) for row in rows],
                "next_cursor": cursor_for(rows[-1], False) if rows and (has_more if not backwards else True) else None,
                "backwards_cursor": cursor_for(rows[0], True) if rows else None,
                "inventory_instance_id": state["instance_id"], "inventory_revision": state["revision"]}

    def ensure_current(self):
        """Repair an interrupted index publication before desktop pagination."""
        with self.repository._store_lock(), self.connect() as connection:
            state = connection.execute("SELECT * FROM directory_state WHERE singleton=1").fetchone()
            current = (state is not None and state["instance_id"] == self.repository._read_or_create_store_instance_id_unlocked()
                and state["revision"] == self.repository._read_store_revision_unlocked())
        if not current:
            self._repair()

    def all_summaries(self, conversation_type=None, *, include_attached=False, use_state_db_only=False):
        """Legacy full-list consumers share the same scan/publication boundary."""
        if not use_state_db_only:
            self._repair()
        elif not self.path.exists():
            raise ValueError("Conversation directory is not initialized; perform a normal directory read first")
        with self.repository._store_lock(), self.connect() as connection:
            state = connection.execute("SELECT instance_id,revision FROM directory_state WHERE singleton=1").fetchone()
            if state is None:
                raise ValueError("Conversation directory is not initialized; perform a normal directory read first")
            rows = connection.execute("SELECT threads.payload, coalesce(thread_search_meta.first_user_text,'') AS first_user_text "
                "FROM threads LEFT JOIN thread_search_meta ON thread_search_meta.thread_id=threads.id WHERE "
                + (NOT_EPHEMERAL if include_attached else ATTACHED_PARENT + "='' AND " + NOT_EPHEMERAL)
                + (" AND conversation_type=?" if conversation_type is not None else "")
                + " ORDER BY created_at DESC,id DESC", (conversation_type,) if conversation_type is not None else ()).fetchall()
        summaries = []
        for row in rows:
            decoded = json.loads(row[0])
            first_user_text = str(row[1] or "")
            if first_user_text and not decoded.get("first_user_text"):
                decoded["first_user_text"] = first_user_text
            summaries.append(ConversationSummary.from_dict(decoded))
        return state["instance_id"], state["revision"], summaries

    def inventory(self, *, known_ids=(), since_revision=0, active_id=None, project_keys=()):
        """A sidebar refresh publishes visible heads and changes to known rows."""
        self.ensure_current()
        with self.repository._store_lock(), self.connect() as connection:
            page = self.sidebar_page(limit=25)
            selected = {item["id"]: item for item in page["data"]}
            hidden = {row[0] for row in connection.execute("SELECT id FROM threads WHERE " + ATTACHED_PARENT + "!='' OR NOT (" + NOT_EPHEMERAL + ")")}
            for row in connection.execute(
                "SELECT threads.payload, coalesce(thread_search_meta.first_user_text,'') AS first_user_text "
                "FROM threads LEFT JOIN thread_search_meta ON thread_search_meta.thread_id=threads.id "
                "WHERE pinned=1 AND archived=0 AND conversation_type='main' AND " + ATTACHED_PARENT + "='' AND " + NOT_EPHEMERAL
            ):
                item = _decode_summary(row[0], first_user_text=str(row[1] or ""))
                selected[item["id"]] = item
            sections = self.repository.thread_sections.list()
            for section in sections:
                section["item_keys"] = [key for key in section["item_keys"] if not (key.startswith("thread:") and key[7:] in hidden)]
            wanted = {active_id} if active_id else set()
            wanted.update(key[7:] for section in sections for key in section["item_keys"] if key.startswith("thread:"))
            wanted.update(known_ids)
            connection.execute("CREATE TEMP TABLE IF NOT EXISTS known (id TEXT PRIMARY KEY,refresh INTEGER)")
            connection.execute("DELETE FROM temp.known")
            known = set(known_ids)
            connection.executemany("INSERT INTO known VALUES (?,?)", ((identifier, identifier not in known) for identifier in wanted))
            for row in connection.execute(
                "SELECT threads.payload, coalesce(thread_search_meta.first_user_text,'') AS first_user_text "
                "FROM threads JOIN known ON known.id=threads.id LEFT JOIN thread_search_meta ON thread_search_meta.thread_id=threads.id WHERE "
                "coalesce(json_extract(threads.payload, '$.attached_to_thread_id'),'')='' "
                "AND coalesce(json_extract(threads.payload, '$.ephemeral'), 0)=0 "
                "AND (threads.change_revision> ? OR threads.id=? OR threads.pinned=1 OR known.refresh=1)",
                (since_revision, active_id),
            ):
                item = _decode_summary(row[0], first_user_text=str(row[1] or ""))
                selected[item["id"]] = item
            project_pages = {}
            for key in project_keys:
                project_page = self.sidebar_page(project_key=key, limit=5)
                selected.update((item["id"], item) for item in project_page["data"])
                project_pages[key] = project_page["next_cursor"]
            removed = [row[0] for row in connection.execute("SELECT known.id FROM known LEFT JOIN threads USING(id) WHERE threads.id IS NULL")]
            summaries = [ConversationSummary.from_dict(item) for item in selected.values()]
            pinned = self.repository._read_pinned_order()
            sidebar_order = self.repository._read_sidebar_order()
            sidebar_order["recent_thread_ids"] = [identifier for identifier in sidebar_order["recent_thread_ids"] if identifier not in hidden]
            sidebar_order["project_thread_orders"] = {key: [identifier for identifier in identifiers if identifier not in hidden]
                for key, identifiers in sidebar_order["project_thread_orders"].items()}
            return {"conversations": list(selected.values()), "partial_inventory": True,
                "removed_conversation_ids": removed, "directory_page": {"next_cursor": page["next_cursor"], "project_cursors": project_pages},
                "inventory_instance_id": page["inventory_instance_id"], "inventory_revision": page["inventory_revision"],
                "pinned_conversation_ids": self.repository._ordered_pinned_ids(summaries, pinned["thread_ids"]),
                "pinned_sort_mode": pinned["sort_mode"], "sidebar_order": sidebar_order,
                "sidebar_sections": sections}

    def sidebar_page(self, *, project_key=None, cursor=None, limit=25):
        order = self.repository._read_sidebar_order()
        query = {"limit": limit, "cursor": cursor, "sort_key": "updated_at", "pinned": False,
            "section_id": None, "use_state_db_only": True, "conversation_type": "main"}
        if project_key is not None:
            query["_sidebar_project"] = project_key
            from backend.workspace.recent_projects import RecentProjectStore
            from backend.conversations.sidebar_order import project_key as normalized_project_key

            query["_sidebar_legacy_roots"] = tuple(normalized_project_key(root)
                for project in RecentProjectStore().list() if normalized_project_key(project.path) == project_key and project.named
                for root in project.workspace_roots)
        sort_mode = order["project_sort_mode"] if project_key is not None else order["chat_sort_mode"]
        if sort_mode == "manual":
            query.update(sort_key="sidebar_position", _sidebar_order_ids=(order["recent_thread_ids"]
                if project_key is None else order["project_thread_orders"].get(project_key, [])))
        return self.page(query)
