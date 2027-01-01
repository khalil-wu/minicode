"""Modular Codex app-server extended JSON-RPC handlers reusing native MiniCode services."""
from __future__ import annotations

from .remote_control import dispatch_remote_control
from .user_verification import unavailable_response, validate_cancel_params

from collections.abc import Mapping
import asyncio
import copy
from pathlib import Path
import re
import subprocess
import threading
import time
from typing import Any
import uuid

from backend.app_server.protocol import (
    INTERNAL_ERROR,
    INVALID_PARAMS,
    INVALID_REQUEST,
    METHOD_NOT_FOUND,
    OVERLOADED_ERROR_CODE,
    JsonRpcError,
    JsonRpcSession,
    current_request_id,
)
from backend.async_cleanup import to_thread_cancel_safe
from backend.config import get_active_provider_id, load_config
from backend.conversations.read_state import ReadStateConflict, initial_read_state
from backend.ids import new_uuid7


def _normalize_guardian_action_to_core(raw: Mapping[str, Any]) -> dict[str, Any]:
    """Normalize camelCase v2 GuardianApprovalReviewAction fields to core snake_case."""
    out = copy.deepcopy(dict(raw))
    action_type = str(out.get("type") or "").strip()
    type_map = {
        "writeStdin": "write_stdin",
        "applyPatch": "apply_patch",
        "networkAccess": "network_access",
        "mcpToolCall": "mcp_tool_call",
        "requestPermissions": "request_permissions",
    }
    if action_type in type_map:
        out["type"] = type_map[action_type]
    if out.get("source") == "unifiedExec":
        out["source"] = "unified_exec"
    for camel, snake in (
        ("approvalId", "approval_id"),
        ("processId", "process_id"),
        ("toolName", "tool_name"),
        ("connectorId", "connector_id"),
        ("connectorName", "connector_name"),
        ("toolTitle", "tool_title"),
    ):
        if camel in out and snake not in out:
            out[snake] = out.pop(camel)
    return out


def _non_empty_str(value: Any, field: str) -> str:
    if not isinstance(value, str) or not value.strip():
        raise JsonRpcError(INVALID_PARAMS, f"{field} must be a non-empty string")
    return value.strip()


def _parse_offset_cursor(raw_cursor: Any) -> int:
    if raw_cursor is None:
        return 0
    if not isinstance(raw_cursor, str) or not raw_cursor.strip().isascii() or not raw_cursor.strip().isdigit():
        raise JsonRpcError(INVALID_PARAMS, f"Invalid cursor: {raw_cursor!r}")
    return int(raw_cursor.strip())


def _parse_page_limit(
    raw_limit: Any,
    *,
    default: int = 25,
    maximum: int = 200,
    clamp_zero: bool = False,
) -> int:
    if raw_limit is None:
        return default
    if isinstance(raw_limit, bool) or not isinstance(raw_limit, int) or raw_limit < (0 if clamp_zero else 1):
        raise JsonRpcError(INVALID_PARAMS, f"Invalid limit: {raw_limit!r}")
    return max(1, min(raw_limit, maximum))


def _paginate_slice(items: list[Any], *, start: int, limit: int) -> tuple[list[Any], str | None]:
    if start >= len(items):
        return [], None
    end = start + limit
    page = items[start:end]
    next_cursor = str(end) if end < len(items) else None
    return page, next_cursor


def _message_searchable_text(msg: Mapping[str, Any]) -> str:
    parts: list[str] = []
    content = msg.get("content")
    if isinstance(content, str) and content:
        parts.append(content)
    elif isinstance(content, list):
        for chunk in content:
            if isinstance(chunk, Mapping) and isinstance(chunk.get("text"), str):
                parts.append(chunk["text"])
    summary = msg.get("summary")
    if isinstance(summary, str) and summary:
        parts.append(summary)
    return "\n".join(parts)


class AppServerExtendedHandlersMixin:
    """Mixin adding exact common.rs Codex app-server handlers backed by native services."""

    def _app_server_state_dir(self) -> Path:
        root = Path(self.repository.storage_root) / "app_server_state"
        root.mkdir(parents=True, exist_ok=True)
        return root

    async def handle_collaboration_mode_list(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        """List Codex built-in collaboration mode presets (Plan, Default)."""
        presets = [
            {
                "name": "Plan",
                "mode": "plan",
                "model": None,
                "reasoning_effort": "medium",
            },
            {
                "name": "Default",
                "mode": "default",
                "model": None,
                "reasoning_effort": None,
            },
        ]
        requested_mode = str(params.get("mode") or "").strip().lower()
        if requested_mode:
            presets = [preset for preset in presets if str(preset["mode"]).lower() == requested_mode]
        return {"data": presets}

    async def handle_get_conversation_summary(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        from .thread_rollout import resolve_summary, session_source, summary_time

        summary, transcript_path = await to_thread_cancel_safe(resolve_summary, self.repository, params)
        selection = dict(getattr(summary, "model_selection", {}) or {})
        provider = str(selection.get("provider") or "").strip()
        if not provider:
            cfg = await to_thread_cancel_safe(load_config, cwd=self.default_workspace, resolve_credentials=False)
            settings = cfg.config_layer_stack.effective_config()
            provider = get_active_provider_id(settings) or str(getattr(cfg.llm, "provider", "") or "openai")

        from backend.app_server import service as _svc

        cwd = str(getattr(summary, "execution_cwd", "") or getattr(summary, "workspace_root", "") or self.default_workspace)
        raw_cli_version = getattr(summary, "cli_version", None)
        cli_version = (
            raw_cli_version
            if isinstance(raw_cli_version, str) and raw_cli_version
            else _svc._APP_SERVER_CLI_VERSION
        )
        return {
            "summary": {
                "conversationId": str(summary.id),
                "path": str(transcript_path),
                "preview": _svc._extract_thread_preview(summary),
                "timestamp": summary_time(summary.created_at),
                "updatedAt": summary_time(summary.updated_at),
                "modelProvider": provider,
                "cwd": cwd,
                "cliVersion": cli_version,
                "source": session_source(summary, self.repository.get_conversation_summary, v1=True),
                "gitInfo": _svc._serialize_git_info(summary),
            }
        }

    async def handle_git_diff_to_remote(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        """Compute unified Git diff against upstream remote tracking branch (or origin/HEAD / HEAD fallback)."""
        from backend.app_server import service as _svc

        cwd = _svc._resolve_fs_path(params.get("cwd") or ".", self.default_workspace)
        if not await self._is_git_repo(cwd):
            raise JsonRpcError(INVALID_PARAMS, f"Not a git repository: {cwd}")

        def _compute_remote_diff() -> dict[str, Any]:
            base_ref = "HEAD"
            for candidate in ("@{u}", "refs/remotes/origin/HEAD"):
                probe = subprocess.run(
                    ["git", "rev-parse", "--verify", "--quiet", candidate],
                    cwd=str(cwd),
                    capture_output=True,
                    text=True,
                )
                if probe.returncode == 0 and probe.stdout.strip():
                    base_ref = candidate
                    break
            sha_proc = subprocess.run(
                ["git", "rev-parse", base_ref],
                cwd=str(cwd),
                capture_output=True,
                text=True,
            )
            sha = sha_proc.stdout.strip() if sha_proc.returncode == 0 else ""
            diff_proc = subprocess.run(
                ["git", "diff", base_ref],
                cwd=str(cwd),
                capture_output=True,
                text=True,
            )
            if diff_proc.returncode != 0:
                raise JsonRpcError(INVALID_PARAMS, diff_proc.stderr.strip() or "git diff failed")
            return {"sha": sha, "diff": diff_proc.stdout}

        return await to_thread_cancel_safe(_compute_remote_diff)

    async def _execute_thread_search(
        self,
        params: dict[str, Any],
    ) -> tuple[list[dict[str, Any]], str | None, str | None]:
        """Validate and execute thread search (shared by thread/search and thread/search/stream)."""
        from backend.app_server import service as _svc

        raw_search_term = params.get("searchTerm")
        if raw_search_term is not None and not isinstance(raw_search_term, str):
            raise JsonRpcError(INVALID_PARAMS, "searchTerm must be a string")
        search_term = (raw_search_term or "").strip()
        if not search_term:
            raise JsonRpcError(INVALID_REQUEST, "thread/search requires a non-empty searchTerm")
        needle = search_term.lower()
        raw_archived = params.get("archived")
        if raw_archived is not None and not isinstance(raw_archived, bool):
            raise JsonRpcError(INVALID_PARAMS, "archived must be a boolean")
        archived_filter = False if raw_archived is None else raw_archived
        sort_dir = str(params.get("sortDirection") or "desc").strip().lower()
        if sort_dir not in {"asc", "desc"}:
            raise JsonRpcError(INVALID_PARAMS, "sortDirection must be asc or desc")
        raw_sort_key = params.get("sortKey")
        if raw_sort_key is None:
            sort_key = "created_at"
        elif isinstance(raw_sort_key, str) and raw_sort_key.strip() in {
            "createdAt",
            "created_at",
            "updatedAt",
            "updated_at",
            "recencyAt",
            "recency_at",
        }:
            sort_key = raw_sort_key.strip()
        else:
            raise JsonRpcError(INVALID_PARAMS, f"Invalid sortKey: {raw_sort_key!r}")
        start = _parse_offset_cursor(params.get("cursor"))
        limit = _parse_page_limit(params.get("limit"), default=25, maximum=100, clamp_zero=True)

        def _to_unix_sec(raw_ts: Any) -> int:
            ms = _svc._normalize_timestamp_ms(raw_ts)
            return int(ms // 1000) if ms is not None else 0

        serialize_fn = getattr(self, "_serialize_thread_for_service", None)
        store_id_fn = getattr(self, "_store_id", None)
        store_id = store_id_fn() if callable(store_id_fn) else None

        def _build_search_thread(
            summary: Any,
            *,
            title: str,
            preview: str,
            section_map: Mapping[str, tuple[dict[str, Any], int | None]],
        ) -> dict[str, Any]:
            if callable(serialize_fn):
                return serialize_fn(
                    summary,
                    preview_override=preview or title,
                    store_id=store_id,
                    section_map=section_map,
                )
            selection = dict(getattr(summary, "model_selection", {}) or {})
            provider = str(selection.get("provider") or "").strip()
            cwd_val = str(
                getattr(summary, "execution_cwd", "") or getattr(summary, "workspace_root", "") or ""
            )
            created_sec = _to_unix_sec(getattr(summary, "created_at", None))
            updated_sec = _to_unix_sec(getattr(summary, "updated_at", None))
            return {
                "id": str(summary.id),
                "name": title or None,
                "preview": preview or title,
                "archived": bool(getattr(summary, "archived", False)),
                "createdAt": created_sec,
                "updatedAt": updated_sec,
                "cwd": cwd_val,
                "modelProvider": provider,
            }

        def _scan() -> list[dict[str, Any]]:
            matches: list[dict[str, Any]] = []
            thread_sections = getattr(self.repository, "thread_sections", None)
            section_map = (
                thread_sections.thread_section_map()
                if thread_sections is not None and callable(getattr(thread_sections, "thread_section_map", None))
                else {}
            )
            fts_search = getattr(self.repository, "search_threads_fts", None)
            if callable(fts_search):
                hits = fts_search(search_term, archived=archived_filter)
                for hit in hits:
                    summary = hit["summary"]
                    title = str(getattr(summary, "title", "") or "")
                    preview = str(hit.get("preview") or getattr(summary, "summary", "") or title)
                    snippet = str(hit.get("snippet") or preview or title)
                    matches.append(
                        {
                            "thread": _build_search_thread(
                                summary,
                                title=title,
                                preview=preview,
                                section_map=section_map,
                            ),
                            "snippet": snippet or preview or title,
                        }
                    )
            else:
                summaries = list(self.repository.list_conversations())
                pattern = re.compile(re.escape(search_term), re.IGNORECASE)
                find_match_fn = getattr(self.repository, "find_transcript_match", None)
                for summary in summaries:
                    if bool(getattr(summary, "archived", False)) is not archived_filter:
                        continue
                    title = str(getattr(summary, "title", "") or "")
                    preview = str(getattr(summary, "summary", "") or "")
                    snippet = ""
                    matched = needle in title.lower() or needle in preview.lower()
                    if not matched and callable(find_match_fn):
                        hit = find_match_fn(summary.id, pattern)
                        if hit is not None:
                            matched = True
                            snippet = str(hit.get("snippet") or "")
                    elif not matched and hasattr(self.repository, "get_conversation"):
                        record = self.repository.get_conversation(summary.id)
                        if record is not None:
                            for row in getattr(record, "transcript", []):
                                if isinstance(row, Mapping):
                                    txt = _message_searchable_text(row)
                                    pos = txt.lower().find(needle)
                                    if pos >= 0:
                                        matched = True
                                        lo = max(0, pos - 40)
                                        hi = min(len(txt), pos + len(search_term) + 80)
                                        snippet = txt[lo:hi].replace("\n", " ").strip()
                                        break
                    if matched:
                        matches.append(
                            {
                                "thread": _build_search_thread(
                                    summary,
                                    title=title,
                                    preview=preview,
                                    section_map=section_map,
                                ),
                                "snippet": snippet or preview or title,
                            }
                        )
            reverse = sort_dir == "desc"
            if sort_key in {"createdAt", "created_at"}:
                key_attr = "createdAt"
            elif sort_key in {"recencyAt", "recency_at"}:
                key_attr = "recencyAt"
            else:
                key_attr = "updatedAt"
            matches.sort(
                key=lambda item: (
                    item["thread"].get(key_attr, item["thread"].get("updatedAt", 0)),
                    item["thread"].get("id", ""),
                ),
                reverse=reverse,
            )
            return matches

        all_matches = await to_thread_cancel_safe(_scan)
        page, next_cursor = _paginate_slice(all_matches, start=start, limit=limit)
        # codex-rs app-server/src/request_processors/thread_processor.rs:3036-3046 &
        # thread_from_stored_thread (6791-6795): replace empty stored modelProvider
        # with the configured fallback provider on paginated search results.
        if any(not str(item["thread"].get("modelProvider") or "").strip() for item in page):
            resolve_fallback = getattr(self, "_resolve_fallback_provider", None)
            if callable(resolve_fallback):
                fallback_provider = await to_thread_cancel_safe(resolve_fallback)
            else:
                def _standalone_fallback_provider() -> str:
                    cfg = load_config(cwd=getattr(self, "default_workspace", None), resolve_credentials=False)
                    stack = getattr(cfg, "config_layer_stack", None)
                    settings = stack.effective_config() if stack is not None else None
                    return (
                        get_active_provider_id(settings)
                        or str(getattr(getattr(cfg, "llm", None), "provider", "") or "openai").strip()
                        or "openai"
                    )

                fallback_provider = await to_thread_cancel_safe(_standalone_fallback_provider)
            for item in page:
                if not str(item["thread"].get("modelProvider") or "").strip():
                    item["thread"]["modelProvider"] = fallback_provider
        # codex-rs app-server/src/request_processors/thread_processor.rs:3049-3054 &
        # thread_enrichment.rs:14-90: overlay live status, settings, and sub-agent state
        # on paginated thread/search results (matching thread/list:2921-2926).
        enrich_fn = getattr(self, "_enrich_loaded_threads", None)
        if callable(enrich_fn) and page:
            enrich_fn([item["thread"] for item in page])
        backwards_cursor = str(max(0, start - limit)) if start > 0 else None
        return page, next_cursor, backwards_cursor

    async def handle_thread_search(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        """Search conversation titles, summaries, and transcripts across stored threads."""
        page, next_cursor, backwards_cursor = await self._execute_thread_search(params)
        return {"data": page, "nextCursor": next_cursor, "backwardsCursor": backwards_cursor}

    async def handle_thread_search_stream(self, params: dict[str, Any], session: JsonRpcSession) -> dict[str, Any]:
        """Stream progressive thread/search/partial notifications (Codex 49173)."""
        req_id = current_request_id()
        if req_id is None:
            req_id = params.get("requestId")
        cancel_event = asyncio.Event()
        stream_key = str(req_id) if req_id is not None else None
        streams = getattr(self, "_active_search_streams", None)
        if streams is not None and stream_key is not None:
            streams[stream_key] = cancel_event
        try:
            page, next_cursor, backwards_cursor = await self._execute_thread_search(params)
            if cancel_event.is_set():
                return {"data": [], "nextCursor": None, "backwardsCursor": None}
            chunk_size = 10
            for idx in range(0, len(page), chunk_size):
                if cancel_event.is_set():
                    return {"data": [], "nextCursor": None, "backwardsCursor": None}
                chunk = page[idx : idx + chunk_size]
                if chunk:
                    await session.notify(
                        "thread/search/partial",
                        {"requestId": req_id, "data": chunk},
                    )
                if idx + chunk_size < len(page):
                    await asyncio.sleep(0)
            return {"data": page, "nextCursor": next_cursor, "backwardsCursor": backwards_cursor}
        finally:
            if streams is not None and stream_key is not None and streams.get(stream_key) is cancel_event:
                streams.pop(stream_key, None)

    async def handle_thread_search_stream_cancel(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        """Cancel an in-flight thread/search/stream cooperatively (Codex 49173)."""
        raw_id = params.get("requestId")
        if isinstance(raw_id, bool) or not isinstance(raw_id, (str, int)) or (isinstance(raw_id, str) and not raw_id.strip()):
            raise JsonRpcError(INVALID_PARAMS, "requestId is required")
        streams = getattr(self, "_active_search_streams", None)
        if streams is not None:
            cancel_event = streams.get(str(raw_id))
            if cancel_event is not None:
                cancel_event.set()
        return {}

    async def handle_thread_items_read(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        # v2/thread.rs:1919–1933,1986–1992 returns the same ThreadItemEntry
        # as thread/items/list, with the full output and recorded times.
        rows, _ = await self._item_history("thread/items/read", params)
        requested = set(params["itemIds"])
        return {"data": [row for row in rows if row["turnId"] == params["turnId"] and row["item"]["id"] in requested]}

    async def handle_thread_timeline_list(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        """List the most recent page of persisted ordinary and voice history."""
        from backend.app_server import service as _svc
        from backend.app_server.thread_items import has_paginated_history, page_limit
        from backend.app_server.thread_timeline import timeline_page
        from backend.conversations.models import CONVERSATION_ID_PATTERN

        tid = _svc._ensure_valid_relation_thread_id_format(_non_empty_str(params.get("threadId"), "threadId"), label="thread id")
        limit = page_limit(params.get("limit"))
        record = (await to_thread_cancel_safe(self.repository.get_conversation, tid)
                  if CONVERSATION_ID_PATTERN.fullmatch(tid) else None)
        if record is not None and getattr(record, "archived", False):
            raise JsonRpcError(INVALID_REQUEST, f"thread {tid} is archived")
        active = self._active_turn_ids_for(tid)
        if not has_paginated_history(record, active):
            raise JsonRpcError(METHOD_NOT_FOUND, "thread/timeline/list is not supported yet")
        return timeline_page(record, active_turn_ids=active, cursor=params.get("cursor"), limit=limit)

    async def handle_thread_read_state_update(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        """Update durable read/unread state for a thread using ConversationRepository."""
        from backend.app_server import service as _svc

        tid = _non_empty_str(params.get("threadId"), "threadId")
        raw_expected = params.get("expectedRevision")
        if not isinstance(raw_expected, str) or not raw_expected.strip():
            raise JsonRpcError(INVALID_PARAMS, "expectedRevision must be a non-empty string")
        expected_revision = raw_expected.strip()

        raw_op = params.get("operation")
        if isinstance(raw_op, Mapping):
            op_type = str(raw_op.get("type") or "").strip()
        elif isinstance(raw_op, str):
            op_type = raw_op.strip()
        else:
            op_type = ""
        if op_type in {"markRead", "mark_read", "read"}:
            has_unread = False
        elif op_type in {"markUnread", "mark_unread", "unread"}:
            has_unread = True
        else:
            raise JsonRpcError(INVALID_PARAMS, "operation must be markRead or markUnread")

        summary = await to_thread_cancel_safe(self.repository.get_conversation_summary, tid)
        if summary is None:
            raise JsonRpcError(INVALID_PARAMS, f"Thread not found: {tid}")
        if not _svc._is_thread_read_state_eligible(summary):
            raise JsonRpcError(INVALID_REQUEST, "thread read state unavailable")

        try:
            updated = await to_thread_cancel_safe(
                lambda: self.repository.set_conversation_read_state(tid, has_unread, expected_revision=expected_revision)
            )
        except ReadStateConflict as exc:
            raise JsonRpcError(
                INVALID_REQUEST,
                "read state changed",
                data={
                    "reason": "readStateConflict",
                    "readState": {
                        "firstUnread": exc.read_state.get("firstUnread"),
                        "revision": exc.read_state.get("revision"),
                    },
                },
            ) from exc
        if updated is None:
            raise JsonRpcError(INVALID_PARAMS, f"Thread not found: {tid}")

        raw_rs = updated.read_state or initial_read_state(tid, updated.has_unread_turn)
        api_rs = {
            "firstUnread": raw_rs.get("firstUnread"),
            "revision": raw_rs.get("revision"),
        }
        await self._broadcast_notification(
            "thread/readState/changed",
            {"threadId": tid, "readState": api_rs},
            trigger_session=_session,
        )
        return {"readState": api_rs}

    @staticmethod
    def _normalize_queue_input(params: Mapping[str, Any]) -> tuple[list[dict[str, Any]], str]:
        raw_input = params.get("input")
        raw_text = params.get("text")
        if isinstance(raw_input, list) and len(raw_input) > 0:
            parts = copy.deepcopy(raw_input)
            text_val = raw_text.strip() if isinstance(raw_text, str) else ""
            if not text_val:
                text_val = " ".join(
                    str(p.get("text") or "").strip() for p in parts if isinstance(p, Mapping) and isinstance(p.get("text"), str)
                ).strip()
            return parts, text_val
        if isinstance(raw_text, str) and raw_text.strip():
            text_val = raw_text.strip()
            return [{"type": "text", "text": text_val}], text_val
        raise JsonRpcError(INVALID_PARAMS, "input must be a non-empty array")

    def _queue_state_path(self) -> Path:
        return self._app_server_state_dir() / "thread_queues.json"

    def _shared_ws_queue_root(self) -> Path | None:
        base_dir = getattr(self.repository, "_base_dir", None)
        if base_dir is None:
            return None
        return Path(base_dir).parent / "user-message-queue" / "conversations"

    def _queue_io_guard(self) -> threading.RLock:
        lock = getattr(self, "_queue_io_lock", None)
        if lock is None:
            lock = threading.RLock()
            self._queue_io_lock = lock
        return lock

    def _get_shared_ws_queue(self) -> Any | None:
        """Return a single long-lived DurableUserMessageQueue per root (closed in shutdown)."""
        root = self._shared_ws_queue_root()
        if root is None:
            return None
        resolved_root = root.resolve()
        with self._queue_io_guard():
            cache: dict[Path, Any] | None = getattr(self, "_shared_ws_queues", None)
            if cache is None:
                cache = {}
                self._shared_ws_queues = cache
            existing = cache.get(resolved_root)
            if existing is not None and not getattr(existing, "_closed", False):
                return existing
            try:
                from backend.ws.durable_user_queue import DurableUserMessageQueue

                dq = DurableUserMessageQueue(session_id="shared", root_dir=resolved_root, shared_inputs=True)
                cache[resolved_root] = dq
                return dq
            except Exception:
                return None

    def _close_shared_ws_queues(self) -> None:
        with self._queue_io_guard():
            cache: dict[Path, Any] = getattr(self, "_shared_ws_queues", None) or {}
            for dq in list(cache.values()):
                try:
                    dq.close()
                except Exception:
                    pass
            cache.clear()

    def _load_persisted_queues(self) -> dict[str, list[dict[str, Any]]]:
        import json
        from backend.atomic_io import file_mutation_locks

        path = self._queue_state_path()
        if not path.is_file():
            return {}
        try:
            with file_mutation_locks([path]):
                if not path.is_file():
                    return {}
                raw = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {}
        if not isinstance(raw, Mapping):
            return {}
        loaded: dict[str, list[dict[str, Any]]] = {}
        for tid, items in raw.items():
            if isinstance(tid, str) and tid.strip() and isinstance(items, list):
                cleaned = [copy.deepcopy(dict(item)) for item in items if isinstance(item, Mapping)]
                if cleaned:
                    loaded[tid] = cleaned
        return loaded

    def _save_persisted_queues(self) -> None:
        import json
        from backend.atomic_io import atomic_write_text, file_mutation_locks

        with self._queue_io_guard():
            path = self._queue_state_path()
            payload = {
                tid: copy.deepcopy(items)
                for tid, items in self._queued_messages.items()
                if isinstance(tid, str) and tid.strip() and items
            }
            with file_mutation_locks([path]):
                path.parent.mkdir(parents=True, exist_ok=True)
                atomic_write_text(path, json.dumps(payload, ensure_ascii=False, indent=2))

    async def _save_persisted_queues_async(self) -> None:
        await to_thread_cancel_safe(self._save_persisted_queues)

    def _sync_thread_queue_to_shared_durable(self, tid: str) -> None:
        """Mirror AppServer queue items for `tid` into the WS shared DurableUserMessageQueue."""
        with self._queue_io_guard():
            dq = self._get_shared_ws_queue()
            if dq is None:
                return
            try:
                from backend.agent.message import UserCommand

                app_items = list(self._queued_messages.get(tid, ()))
                desired_commands: list[UserCommand] = []
                for item in app_items:
                    qid = str(item.get("id") or "")
                    client_msg_id = str(item.get("clientUserMessageId") or "").strip() or qid
                    text_val = str(item.get("text") or "").strip()
                    if not text_val and isinstance(item.get("input"), list):
                        text_val = " ".join(
                            str(p.get("text") or "").strip()
                            for p in item["input"]
                            if isinstance(p, Mapping) and isinstance(p.get("text"), str)
                        ).strip()
                    cmd_data: dict[str, Any] = {
                        "conversation_id": tid,
                        "content": text_val,
                        "user_message_id": client_msg_id,
                        "assistant_message_id": str(item.get("wsAssistantMessageId") or f"ast_{qid}"),
                        "app_server_queue_id": qid,
                        "app_server_input": copy.deepcopy(item.get("input") or [{"type": "text", "text": text_val}]),
                        "delivery_mode": str(item.get("deliveryMode") or "queueOnly"),
                        "created_at_ms": int(item.get("createdAtMs") or 0),
                    }
                    if item.get("responsesapiClientMetadata") is not None:
                        cmd_data["responsesapi_client_metadata"] = copy.deepcopy(item["responsesapiClientMetadata"])
                    desired_commands.append(UserCommand(type="user_message", data=cmd_data))

                loaded_queues, loaded_inflight = dq.load()
                if getattr(dq, "last_load_error", None) is not None:
                    return
                updated_queues: dict[str, list[UserCommand]] = {
                    cid: list(cmds) for cid, cmds in loaded_queues.items() if cid != tid
                }
                if desired_commands:
                    updated_queues[tid] = desired_commands
                # Preserve any active WS inflight commands across AppServer queue writes.
                dq.save(updated_queues, dict(loaded_inflight))
            except Exception:
                pass

    async def _sync_thread_queue_to_shared_durable_async(self, tid: str) -> None:
        await to_thread_cancel_safe(self._sync_thread_queue_to_shared_durable, tid)

    def _merge_shared_durable_queue_for_thread(self, tid: str) -> list[dict[str, Any]]:
        """Reconcile `_queued_messages[tid]` authoritatively against the shared durable WS queue.

        Adds WS-enqueued entries AND removes entries consumed/cancelled via WS so
        cross-channel drains never duplicate-execute or resurrect zombie messages.
        """
        with self._queue_io_guard():
            dq = self._get_shared_ws_queue()
            if dq is None:
                return self._queued_messages.get(tid, [])
            if not dq.path.is_file():
                return self._queued_messages.get(tid, [])
            try:
                ws_pending = dq.pending_user_messages(tid)
                if getattr(dq, "last_load_error", None) is not None:
                    return self._queued_messages.get(tid, [])
            except Exception:
                return self._queued_messages.get(tid, [])

            prior_queue = list(self._queued_messages.get(tid, ()))
            prior_by_qid = {str(item.get("id") or ""): item for item in prior_queue if item.get("id")}
            prior_by_client_id = {
                str(item.get("clientUserMessageId") or ""): item
                for item in prior_queue
                if item.get("clientUserMessageId")
            }

            reconciled: list[dict[str, Any]] = []
            seen_ids: set[str] = set()
            seen_client_ids: set[str] = set()
            for cmd in ws_pending:
                data = getattr(cmd, "data", None) or {}
                if not isinstance(data, Mapping):
                    continue
                app_qid = str(data.get("app_server_queue_id") or "").strip()
                user_msg_id = str(data.get("user_message_id") or "").strip()
                existing = (
                    prior_by_qid.get(app_qid)
                    if app_qid and app_qid in prior_by_qid
                    else (prior_by_client_id.get(user_msg_id) if user_msg_id and user_msg_id in prior_by_client_id else None)
                )
                if existing is not None:
                    qid = str(existing.get("id") or app_qid or f"q_{uuid.uuid4().hex[:12]}")
                    client_id = str(existing.get("clientUserMessageId") or user_msg_id or f"msg_{uuid.uuid4().hex[:12]}")
                    if qid in seen_ids or (client_id and client_id in seen_client_ids):
                        continue
                    reconciled.append(copy.deepcopy(existing))
                    seen_ids.add(qid)
                    if client_id:
                        seen_client_ids.add(client_id)
                    continue
                content = str(data.get("content") or "").strip()
                raw_input = data.get("app_server_input")
                parts = (
                    copy.deepcopy(raw_input)
                    if isinstance(raw_input, list) and raw_input
                    else ([{"type": "text", "text": content}] if content else [])
                )
                if not parts:
                    continue
                qid = app_qid or f"q_{uuid.uuid4().hex[:12]}"
                client_id = user_msg_id or f"msg_{uuid.uuid4().hex[:12]}"
                if qid in seen_ids or (client_id and client_id in seen_client_ids):
                    continue
                raw_meta = data.get("responsesapi_client_metadata")
                entry = {
                    "id": qid,
                    "threadId": tid,
                    "clientUserMessageId": client_id,
                    "text": content,
                    "input": parts,
                    "responsesapiClientMetadata": (
                        {str(k): str(v) for k, v in raw_meta.items()}
                        if isinstance(raw_meta, Mapping) and raw_meta
                        else None
                    ),
                    "deliveryMode": str(data.get("delivery_mode") or "triggerTurn"),
                    "createdAtMs": int(data.get("created_at_ms") or int(time.time() * 1000)),
                    "wsAssistantMessageId": str(data.get("assistant_message_id") or ""),
                }
                reconciled.append(entry)
                seen_ids.add(qid)
                seen_client_ids.add(client_id)

            changed = reconciled != prior_queue
            if reconciled:
                self._queued_messages[tid] = reconciled
            else:
                self._queued_messages.pop(tid, None)
            if changed:
                self._save_persisted_queues()
            return self._queued_messages.get(tid, [])

    async def _merge_shared_durable_queue_for_thread_async(self, tid: str) -> list[dict[str, Any]]:
        return await to_thread_cancel_safe(self._merge_shared_durable_queue_for_thread, tid)

    @staticmethod
    def _build_turn_start_params_from_queue_entry(tid: str, entry: Mapping[str, Any]) -> dict[str, Any]:
        params: dict[str, Any] = {
            "threadId": tid,
            "input": copy.deepcopy(entry["input"]),
        }
        client_msg_id = str(entry.get("clientUserMessageId") or "").strip()
        if client_msg_id:
            params["clientUserMessageId"] = client_msg_id
        metadata = entry.get("responsesapiClientMetadata")
        if isinstance(metadata, Mapping) and len(metadata) > 0:
            params["responsesapiClientMetadata"] = {str(k): str(v) for k, v in metadata.items()}
        return params

    async def _notify_queue_changed(self, session: JsonRpcSession | None, tid: str) -> None:
        await self._broadcast_notification("thread/queue/changed", {"threadId": tid}, trigger_session=session)

    @staticmethod
    def _validate_queue_user_input_image_urls(raw_input: Any) -> None:
        from .turn_bridge import validate_user_input_image_urls

        try:
            validate_user_input_image_urls(raw_input)
        except ValueError as exc:
            raise JsonRpcError(INVALID_REQUEST, str(exc)) from exc

    async def handle_thread_queue_add(self, params: dict[str, Any], session: JsonRpcSession) -> dict[str, Any]:
        """Add a queued follow-up submission matching common.rs thread/queue/add."""
        from .thread_items import required_string

        client_msg_id = required_string(params, "clientUserMessageId")
        # codex-rs thread_queue_processor.rs:81: validate remote image URLs before require_thread.
        self._validate_queue_user_input_image_urls(params.get("input"))
        tid = await self._require_existing_thread(params, persisted_for="queued submissions")
        queue_record = await to_thread_cancel_safe(self.repository.get_conversation, tid)
        if queue_record is not None:
            # codex-rs thread_queue_processor.rs:82-83, 298-315.
            self._ensure_queue_direct_input_allowed(tid, queue_record)
        await self._merge_shared_durable_queue_for_thread_async(tid)
        parts, text_val = self._normalize_queue_input(params)
        metadata = params.get("responsesapiClientMetadata")
        if metadata is not None and not isinstance(metadata, Mapping):
            raise JsonRpcError(INVALID_PARAMS, "responsesapiClientMetadata must be an object")

        non_empty_meta = (
            {str(k): str(v) for k, v in metadata.items()}
            if isinstance(metadata, Mapping) and len(metadata) > 0
            else None
        )
        entry = {
            "id": f"q_{uuid.uuid4().hex[:12]}",
            "threadId": tid,
            "clientUserMessageId": client_msg_id,
            "text": text_val,
            "input": parts,
            "responsesapiClientMetadata": non_empty_meta,
            "deliveryMode": "queueOnly",
            "createdAtMs": int(time.time() * 1000),
        }
        queue = self._queued_messages.setdefault(tid, [])
        queue.append(entry)
        await self._save_persisted_queues_async()
        await self._sync_thread_queue_to_shared_durable_async(tid)
        await self._notify_queue_changed(session, tid)
        return {"queuedSubmission": copy.deepcopy(entry)}

    async def handle_thread_queue_update(self, params: dict[str, Any], session: JsonRpcSession) -> dict[str, Any]:
        """Update an existing queued submission in place, preserving metadata when omitted or empty."""
        # codex-rs thread_queue_processor.rs:139: validate remote image URLs before require_thread.
        self._validate_queue_user_input_image_urls(params.get("input"))
        tid = await self._require_existing_thread(params, persisted_for="queued submissions")
        queue_record = await to_thread_cancel_safe(self.repository.get_conversation, tid)
        if queue_record is not None:
            # codex-rs thread_queue_processor.rs:140-141, 298-315.
            self._ensure_queue_direct_input_allowed(tid, queue_record)
        await self._merge_shared_durable_queue_for_thread_async(tid)
        qid = _non_empty_str(params.get("queuedSubmissionId"), "queuedSubmissionId")
        parts, text_val = self._normalize_queue_input(params)
        metadata = params.get("responsesapiClientMetadata")
        if metadata is not None and not isinstance(metadata, Mapping):
            raise JsonRpcError(INVALID_PARAMS, "responsesapiClientMetadata must be an object")

        queue = self._queued_messages.get(tid, [])
        target = next((item for item in queue if item.get("id") == qid), None)
        if target is None:
            # codex-rs thread_queue_processor.rs:150-154.
            raise JsonRpcError(INVALID_REQUEST, f"queued submission not found: {qid}")
        target["input"] = parts
        target["text"] = text_val
        if isinstance(metadata, Mapping) and len(metadata) > 0:
            target["responsesapiClientMetadata"] = {str(k): str(v) for k, v in metadata.items()}
        await self._save_persisted_queues_async()
        await self._sync_thread_queue_to_shared_durable_async(tid)
        await self._notify_queue_changed(session, tid)
        return {"queuedSubmission": copy.deepcopy(target)}

    async def handle_thread_queue_delete(self, params: dict[str, Any], session: JsonRpcSession) -> dict[str, Any]:
        """Delete a queued submission by queuedSubmissionId."""
        tid = await self._require_existing_thread(params, persisted_for="queued submissions")
        await self._merge_shared_durable_queue_for_thread_async(tid)
        qid = _non_empty_str(params.get("queuedSubmissionId"), "queuedSubmissionId")
        queue = self._queued_messages.get(tid, [])
        kept = [item for item in queue if item.get("id") != qid]
        deleted = len(kept) != len(queue)
        if deleted:
            if kept:
                self._queued_messages[tid] = kept
            else:
                self._queued_messages.pop(tid, None)
            await self._save_persisted_queues_async()
            await self._sync_thread_queue_to_shared_durable_async(tid)
            await self._notify_queue_changed(session, tid)
        return {"deleted": deleted}

    async def handle_thread_queue_reorder(self, params: dict[str, Any], session: JsonRpcSession) -> dict[str, Any]:
        """Reorder queued submissions strictly matching existing queued IDs."""
        tid = await self._require_existing_thread(params, persisted_for="queued submissions")
        await self._merge_shared_durable_queue_for_thread_async(tid)
        raw_ids = params.get("queuedSubmissionIds")
        if not isinstance(raw_ids, list) or not all(isinstance(x, str) and x.strip() for x in raw_ids):
            raise JsonRpcError(INVALID_PARAMS, "queuedSubmissionIds must be an array of strings")
        requested_ids = [x.strip() for x in raw_ids]
        queue = self._queued_messages.get(tid, [])
        by_id = {item["id"]: item for item in queue}
        if len(requested_ids) != len(queue) or set(requested_ids) != set(by_id):
            raise JsonRpcError(INVALID_PARAMS, "queuedSubmissionIds must be an exact permutation of queued IDs")
        reordered = [by_id[qid] for qid in requested_ids]
        self._queued_messages[tid] = reordered
        await self._save_persisted_queues_async()
        await self._sync_thread_queue_to_shared_durable_async(tid)
        await self._notify_queue_changed(session, tid)
        return {"threadId": tid, "queuedSubmissionId": reordered[0]["id"] if reordered else None}

    async def handle_thread_queue_start(self, params: dict[str, Any], session: JsonRpcSession) -> dict[str, Any]:
        """Pop the specified (or head) queued submission and start a turn if idle."""
        from backend.agent.conversation_query_guard import conversation_query_guards
        from backend.app_server.service import _THREAD_COORDINATOR

        tid = await self._require_existing_thread(params, persisted_for="queued submissions")
        queue_record = await to_thread_cancel_safe(self.repository.get_conversation, tid)
        if queue_record is not None:
            # codex-rs thread_queue_processor.rs:193-194, 298-315.
            self._ensure_queue_direct_input_allowed(tid, queue_record)
        if tid not in self._loaded_threads:
            raise JsonRpcError(INVALID_REQUEST, "resume the thread before starting a queued message")
        await self._merge_shared_durable_queue_for_thread_async(tid)
        queue = self._queued_messages.get(tid, [])
        raw_qid = params.get("queuedSubmissionId")
        if raw_qid is None:
            if not queue:
                raise JsonRpcError(INVALID_REQUEST, "queue is empty")
            idx = 0
        else:
            qid = _non_empty_str(raw_qid, "queuedSubmissionId")
            idx = next((i for i, item in enumerate(queue) if item.get("id") == qid), -1)
            if idx < 0:
                raise JsonRpcError(INVALID_REQUEST, f"queued submission not found: {qid}")
        # codex-rs thread_queue_processor.rs:212-227: reject draining/non-idle threads
        # before popping so start_or_steer_turn inside handle_turn_start cannot steer
        # an active turn and drop the queued submission.
        self._ensure_not_draining()
        store_id = self._store_id()
        if (
            self._active_turn_for_thread(tid) is not None
            or _THREAD_COORDINATOR.closing_operation(store_id, tid) is not None
            or conversation_query_guards().active_claim(tid) is not None
        ):
            raise JsonRpcError(INVALID_REQUEST, "thread already has an active or pending turn")
        removed = queue.pop(idx)
        if not queue:
            self._queued_messages.pop(tid, None)
        try:
            turn_params = self._build_turn_start_params_from_queue_entry(tid, removed)
            turn_result = await self.handle_turn_start(turn_params, session)
        except Exception:
            restored = self._queued_messages.setdefault(tid, [])
            restored.insert(min(idx, len(restored)), removed)
            raise
        await self._save_persisted_queues_async()
        await self._sync_thread_queue_to_shared_durable_async(tid)
        await self._notify_queue_changed(session, tid)
        return {"turn": turn_result.get("turn", turn_result)}

    async def handle_turn_settings_update(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        """Update in-flight turn model, effort, summary, serviceTier, and approvalsReviewer (Codex turn_processor.rs:252-293)."""
        from backend.app_server.service import _THREAD_COORDINATOR
        from backend.app_server.turn_bridge import validate_turn_settings_fields
        from backend.agent.model_activation import ModelActivationRejected, ModelActivationTargetUnavailable

        tid = await self._require_existing_thread(params)
        direct_record = await to_thread_cancel_safe(self.repository.get_conversation, tid)
        if direct_record is not None:
            # codex-rs turn_processor.rs:257-259.
            self._ensure_direct_input_allowed(tid, direct_record)
        turn_id = _non_empty_str(params.get("turnId"), "turnId")

        try:
            validated = validate_turn_settings_fields(params)
        except ValueError as exc:
            raise JsonRpcError(INVALID_REQUEST, str(exc)) from exc

        # Source step_activation.rs:239-252: session feature admission precedes
        # the outcome for the specifically named active task. Use the existing
        # thread's captured admission config while it owns an active query.
        requires_model_switching = (
            any(key in validated for key in ("model", "effort", "summary"))
            or validated.get("has_service_tier", False)
            or validated.get("has_service_tier_for_turn", False)
            or not ("approvals_reviewer" in validated or params.get("environments") is not None)
        )
        feature_config = next((
            state.admitted.config
            for running in _THREAD_COORDINATOR.active_turns_for(self._store_id(), tid)
            if (rc := getattr(running, "run_context", None)) is not None
            and (state := getattr(rc, "model_activation", None)) is not None
        ), None)
        if feature_config is None:
            record = await to_thread_cancel_safe(self.repository.get_conversation, tid)
            feature_cwd = Path(record.execution_cwd or record.workspace_root or self.default_workspace)
            feature_config = await to_thread_cancel_safe(load_config, cwd=feature_cwd, resolve_credentials=False)
        if requires_model_switching and not feature_config.feature_flags.enabled("step_model_switching"):
            raise JsonRpcError(INVALID_REQUEST, "turn settings updates require the step_model_switching feature")

        active = self._active_turns.get((tid, turn_id))
        if active is None:
            active = next(
                (
                    item
                    for item in _THREAD_COORDINATOR.active_turns_for(self._store_id(), tid)
                    if item.turn_id == turn_id
                ),
                None,
            )
        if (
            active is None
            or active.finalizing
            or active.cancel_event.is_set()
            or (active.task is not None and active.task.done())
        ):
            return {"status": "targetUnavailable"}

        if validated.get("has_service_tier_for_turn"):
            # TurnSettingsUpdateParams accepts only a per-step serviceTier.
            raise JsonRpcError(INVALID_REQUEST,
                "Invalid request: unknown field `serviceTierForTurn`, expected one of `threadId`, `turnId`, "
                "`approvalsReviewer`, `environments`, `model`, `effort`, `summary`, `serviceTier`")

        if validated or requires_model_switching:
            active.pending_settings_updates.append(dict(validated))
            rc = getattr(active, "run_context", None)
            apply_fn = getattr(rc, "apply_pending_turn_settings", None) if rc is not None else None
            if callable(apply_fn):
                try:
                    await apply_fn()
                except ModelActivationTargetUnavailable:
                    return {"status": "targetUnavailable"}
                except ModelActivationRejected as exc:
                    # turn_processor.rs forwards Rejected { reason } verbatim.
                    raise JsonRpcError(INVALID_REQUEST, str(exc)) from exc
                except Exception as exc:
                    raise JsonRpcError(INVALID_REQUEST, f"Failed to apply turn settings update: {exc}") from exc

        return {"status": "applied"}

    def _external_import_histories_path(self) -> Path:
        return self._app_server_state_dir() / "external_import_histories.json"

    def _read_external_import_histories(self) -> list[dict[str, Any]]:
        import json

        path = self._external_import_histories_path()
        if not path.is_file():
            return []
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return []
        return [dict(item) for item in raw if isinstance(item, Mapping)] if isinstance(raw, list) else []

    def _append_external_import_history(self, entry: Mapping[str, Any]) -> None:
        import json
        from backend.atomic_io import atomic_write_text, file_mutation_locks

        path = self._external_import_histories_path()
        path.parent.mkdir(parents=True, exist_ok=True)
        with file_mutation_locks([path]):
            histories = self._read_external_import_histories()
            histories.append(self._normalize_import_history_record(entry))
            atomic_write_text(path, json.dumps(histories, ensure_ascii=False, indent=2))

    async def handle_model_provider_list(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        """List configured model providers and active default provider."""
        from backend.llm.model_runtime import ModelRuntime

        raw_cwd = params.get("cwd")
        cwd = Path(raw_cwd.strip()).expanduser() if isinstance(raw_cwd, str) and raw_cwd.strip() else self.default_workspace
        cfg = await to_thread_cancel_safe(load_config, cwd=cwd, resolve_credentials=False)
        settings = cfg.config_layer_stack.effective_config()
        runtime = await to_thread_cancel_safe(lambda: ModelRuntime(settings_snapshot=settings, cwd=cwd))
        active_provider = get_active_provider_id(settings) or str(getattr(cfg.llm, "provider", "") or "openai")

        providers_out: list[dict[str, Any]] = []
        for prov in runtime.get_providers():
            models = list(getattr(prov, "models", ()) or ())
            providers_out.append(
                {
                    "id": prov.id,
                    "name": str(getattr(prov, "name", "") or prov.id),
                    "modelsCount": len(models),
                    "defaultModel": models[0].id if models else None,
                    "configured": bool(runtime.has_configured_auth(prov.id) or getattr(prov, "base_url", "")),
                    "baseUrl": getattr(prov, "base_url", None) or None,
                }
            )
        return {"data": providers_out, "defaultProviderId": active_provider, "canChangeDefault": True}

    async def handle_model_provider_capabilities_read(
        self, params: dict[str, Any], _session: JsonRpcSession
    ) -> dict[str, Any]:
        """Read provider capabilities (webSearch / imageGeneration) from ModelRuntime."""
        from backend.llm.model_runtime import ModelRuntime

        raw_cwd = params.get("cwd")
        cwd = Path(raw_cwd.strip()).expanduser() if isinstance(raw_cwd, str) and raw_cwd.strip() else self.default_workspace
        cfg = await to_thread_cancel_safe(load_config, cwd=cwd, resolve_credentials=False)
        settings = cfg.config_layer_stack.effective_config()
        runtime = await to_thread_cancel_safe(lambda: ModelRuntime(settings_snapshot=settings, cwd=cwd))
        pid = str(params.get("providerId") or params.get("modelProvider") or "").strip() or (
            get_active_provider_id(settings) or str(getattr(cfg.llm, "provider", "") or "openai")
        )
        if runtime.get_provider(pid) is None and pid not in {"openai", "anthropic", "custom", "gcp"}:
            raise JsonRpcError(INVALID_PARAMS, f"Unknown model provider: {pid}")
        payload = runtime.provider_payload(pid) if runtime.get_provider(pid) is not None else {}
        modalities = payload.get("input_modalities") or []
        return {
            "providerId": pid,
            "imageGeneration": any("image" in str(m).lower() for m in modalities),
            "webSearch": bool(payload.get("supports_hosted_web_search") or payload.get("supports_search_tool")),
        }

    async def handle_model_provider_config_write(
        self, params: dict[str, Any], _session: JsonRpcSession
    ) -> dict[str, Any]:
        """Persist whitelisted model provider settings via _apply_config_writes safety checks."""
        from backend.llm.model_runtime import ModelRuntime

        raw_cwd = params.get("cwd")
        cwd = Path(raw_cwd.strip()).expanduser().resolve() if isinstance(raw_cwd, str) and raw_cwd.strip() else self.default_workspace
        raw_settings = params.get("settings")
        if not isinstance(raw_settings, Mapping) or not raw_settings:
            raise JsonRpcError(INVALID_PARAMS, "settings must be a non-empty object")

        cfg = await to_thread_cancel_safe(load_config, cwd=cwd, resolve_credentials=False)
        settings_map = cfg.config_layer_stack.effective_config()
        runtime = await to_thread_cancel_safe(lambda: ModelRuntime(settings_snapshot=settings_map, cwd=cwd))
        pid = str(params.get("providerId") or raw_settings.get("providerId") or "").strip() or (
            get_active_provider_id(settings_map) or str(getattr(cfg.llm, "provider", "") or "openai")
        )
        if runtime.get_provider(pid) is None and pid not in {"openai", "anthropic", "custom", "gcp"}:
            raise JsonRpcError(INVALID_PARAMS, f"Unknown model provider: {pid}")

        allowed_fields = {
            "model": "model",
            "baseUrl": "base_url",
            "base_url": "base_url",
            "reasoningEffort": "reasoning_effort",
            "reasoning_effort": "reasoning_effort",
        }
        edits: list[dict[str, Any]] = []
        prefix = f"llm.{pid}" if pid in {"openai", "anthropic", "custom", "gcp"} else f"llm.providers.{pid}"
        for key, target_key in allowed_fields.items():
            if key in raw_settings and raw_settings[key] is not None:
                val = raw_settings[key]
                if not isinstance(val, str):
                    raise JsonRpcError(INVALID_PARAMS, f"settings.{key} must be a string")
                edits.append({"keyPath": f"{prefix}.{target_key}", "value": val.strip(), "mergeStrategy": "upsert"})
        if raw_settings.get("setDefault") is True:
            edits.append({"keyPath": "llm.provider", "value": pid, "mergeStrategy": "upsert"})
        if not edits:
            raise JsonRpcError(INVALID_PARAMS, "No supported provider settings fields provided")

        write_res = await self._apply_config_writes(
            edits,
            file_path=params.get("filePath"),
            expected_version=params.get("expectedVersion"),
            reload_user_config=bool(params.get("reloadUserConfig", True)),
            cwd=cwd,
        )
        refreshed = await to_thread_cancel_safe(load_config, cwd=cwd, resolve_credentials=False)
        refreshed_rt = await to_thread_cancel_safe(
            lambda: ModelRuntime(settings_snapshot=refreshed.config_layer_stack.effective_config(), cwd=cwd)
        )
        prov = refreshed_rt.get_provider(pid)
        models = list(getattr(prov, "models", ()) or ()) if prov is not None else []
        return {
            "provider": {
                "id": pid,
                "name": str(getattr(prov, "name", "") or pid) if prov is not None else pid,
                "modelsCount": len(models),
                "defaultModel": models[0].id if models else None,
                "configured": bool(
                    (prov is not None and (refreshed_rt.has_configured_auth(pid) or getattr(prov, "base_url", "")))
                ),
                "baseUrl": getattr(prov, "base_url", None) if prov is not None else None,
            },
            "filePath": write_res["filePath"],
            "version": write_res["version"],
        }

    def _external_import_service(self) -> Any:
        from backend.services.external_agent_import import ExternalAgentImportService

        cached = getattr(self, "_external_import_svc", None)
        if cached is None:
            cached = ExternalAgentImportService(
                repository=self.repository,
                state_dir=self._app_server_state_dir() / "external_agent_import",
            )
            self._external_import_svc = cached
        return cached

    @staticmethod
    def _project_connector_candidate(
        raw: Mapping[str, Any],
        *,
        imported_only: bool = False,
    ) -> dict[str, Any]:
        name = str(raw.get("name") or raw.get("id") or "").strip()
        raw_count = raw.get("sessionCount", raw.get("session_count", 0))
        try:
            session_count = max(0, int(raw_count))
        except (TypeError, ValueError):
            session_count = 0
        raw_source = str(raw.get("source") or "").strip()
        lowered = raw_source.lower().replace("-", "_")
        if imported_only or lowered in {"remote_mcp_servers_config", "remotemcpserversconfig", "mcp", ""}:
            source = "remoteMcpServersConfig"
        elif lowered in {"session_tool_use", "sessiontooluse"}:
            source = "sessionToolUse"
        else:
            source = "remoteMcpServersConfig"
        return {
            "name": name,
            "sessionCount": session_count,
            "source": source,
        }

    @classmethod
    def _project_detected_migration_items(
        cls,
        raw_items: list[Mapping[str, Any]],
    ) -> list[dict[str, Any]]:
        order_index = {
            "CONFIG": 0,
            "SKILLS": 1,
            "AGENTS_MD": 2,
            "PLUGINS": 3,
            "MCP_SERVER_CONFIG": 4,
            "SUBAGENTS": 5,
            "HOOKS": 6,
            "COMMANDS": 7,
            "SESSIONS": 8,
            "MEMORY": 9,
        }
        grouped: dict[tuple[str, str | None], dict[str, Any]] = {}
        for row in raw_items:
            if not isinstance(row, Mapping):
                continue
            raw_type = str(row.get("item_type") or row.get("itemType") or "").strip().lower()
            if raw_type == "projects":
                continue
            codex_type = cls._codex_import_item_type(raw_type)
            raw_cwd = str(row.get("workspace_root") or row.get("cwd") or "").strip()
            norm_cwd = str(Path(raw_cwd).expanduser().resolve()) if raw_cwd else None
            key = (codex_type, norm_cwd)
            bucket = grouped.get(key)
            if bucket is None:
                bucket = {
                    "itemType": codex_type,
                    "cwd": norm_cwd,
                    "titles": [],
                    "plugins_by_market": {},
                    "skills": [],
                    "sessions": [],
                    "mcpServers": [],
                    "hooks": [],
                    "subagents": [],
                    "commands": [],
                    "memory": [],
                }
                grouped[key] = bucket
            title = str(row.get("title") or row.get("description") or "").strip()
            source_path = str(row.get("source_path") or row.get("source") or "").strip()
            provider_id = str(row.get("provider_id") or row.get("providerId") or "external").strip() or "external"
            if title:
                bucket["titles"].append(title)
            if codex_type == "PLUGINS":
                if "@" in title:
                    plugin_name, market = title.split("@", 1)
                    market = market.strip() or provider_id
                    plugin_name = plugin_name.strip() or title
                else:
                    market = provider_id
                    plugin_name = title or Path(source_path).name or "plugin"
                bucket["plugins_by_market"].setdefault(market, [])
                if plugin_name not in bucket["plugins_by_market"][market]:
                    bucket["plugins_by_market"][market].append(plugin_name)
            elif codex_type == "SKILLS":
                name = title or Path(source_path).name
                if name:
                    bucket["skills"].append({"name": name})
            elif codex_type == "SESSIONS":
                if source_path:
                    session_cwd = norm_cwd or str(Path(source_path).parent)
                    bucket["sessions"].append({
                        "path": source_path,
                        "cwd": session_cwd,
                        "title": title or None,
                    })
            elif codex_type == "MCP_SERVER_CONFIG":
                name = title or Path(source_path).stem
                if name:
                    bucket["mcpServers"].append({"name": name})
            elif codex_type == "HOOKS":
                name = title or Path(source_path).name
                if name:
                    bucket["hooks"].append({"name": name})
            elif codex_type == "SUBAGENTS":
                name = title or Path(source_path).stem
                if name:
                    bucket["subagents"].append({"name": name})
            elif codex_type == "COMMANDS":
                name = title or Path(source_path).stem
                if name:
                    bucket["commands"].append({"name": name})
            elif codex_type == "MEMORY":
                label = title or source_path
                if label:
                    bucket["memory"].append(label)

        projected: list[dict[str, Any]] = []
        for (_, _), bucket in sorted(
            grouped.items(),
            key=lambda kv: (order_index.get(kv[0][0], 99), kv[0][1] or ""),
        ):
            codex_type = bucket["itemType"]
            plugins_list = [
                {"marketplaceName": market, "pluginNames": names}
                for market, names in bucket["plugins_by_market"].items()
            ]
            has_details = codex_type not in {"AGENTS_MD", "CONFIG"}
            details: dict[str, Any] | None = None
            if has_details:
                details = {
                    "plugins": plugins_list,
                    "skills": bucket["skills"],
                    "sessions": bucket["sessions"],
                    "mcpServers": bucket["mcpServers"],
                    "hooks": bucket["hooks"],
                    "subagents": bucket["subagents"],
                    "commands": bucket["commands"],
                }
                if bucket["memory"]:
                    details["memory"] = bucket["memory"]
            titles = bucket["titles"]
            if len(titles) == 1:
                description = titles[0]
            elif len(titles) > 1:
                description = f"Migrate {len(titles)} {codex_type.lower().replace('_', ' ')} items"
            else:
                description = f"Migrate {codex_type.lower().replace('_', ' ')}"
            projected.append({
                "itemType": codex_type,
                "description": description,
                "cwd": bucket["cwd"],
                "details": details,
            })
        return projected

    async def handle_external_agent_config_detect(
        self, params: dict[str, Any], _session: JsonRpcSession
    ) -> dict[str, Any]:
        """Detect external agent configs (Claude/Cursor/Codex) using ExternalAgentImportService."""
        raw_cwds = params.get("cwds")
        default_include_home = raw_cwds is None
        include_home = params.get("includeHome", default_include_home)
        if not isinstance(include_home, bool):
            raise JsonRpcError(INVALID_PARAMS, "includeHome must be a boolean")
        workspace_roots: list[str] | None = None
        if raw_cwds is not None:
            if not isinstance(raw_cwds, list) or not all(isinstance(x, str) and x.strip() for x in raw_cwds):
                raise JsonRpcError(INVALID_PARAMS, "cwds must be an array of paths")
            workspace_roots = [str(Path(x.strip()).expanduser().resolve()) for x in raw_cwds]
        max_age = params.get("maxSessionAgeDays")
        if max_age is None:
            max_age = 30
        max_sessions = params.get("maxSessions")
        if max_sessions is None:
            max_sessions = 50
        if isinstance(max_age, bool) or not isinstance(max_age, int) or max_age < 1:
            raise JsonRpcError(INVALID_PARAMS, "maxSessionAgeDays must be a positive integer")
        if isinstance(max_sessions, bool) or not isinstance(max_sessions, int) or max_sessions < 1:
            raise JsonRpcError(INVALID_PARAMS, "maxSessions must be a positive integer")
        raw_migration_source = str(params.get("migrationSource") or "").strip().lower()
        separate_synced_skills = raw_migration_source == "claude-code-local-skills"
        provider_ids = self._resolve_import_provider_ids(params.get("migrationSource"))
        if provider_ids is None:
            source = params.get("source")
            if isinstance(source, str) and source.strip():
                if source.strip().lower() == "claude-code-local-skills":
                    separate_synced_skills = True
                provider_ids = self._resolve_import_provider_ids(source) or [source.strip()]

        svc = self._external_import_service()
        detected = await to_thread_cancel_safe(
            lambda: svc.detect(
                workspace_roots=workspace_roots,
                provider_ids=provider_ids,
                include_home=include_home,
                max_session_age_days=max_age,
                max_sessions=max_sessions,
                separate_synced_skills=separate_synced_skills,
            )
        )
        raw_items = list(detected.get("items") or [])
        raw_connectors = list(detected.get("connectors") or [])
        return {
            "items": self._project_detected_migration_items(raw_items),
            "connectors": [
                self._project_connector_candidate(c, imported_only=False)
                for c in raw_connectors
                if isinstance(c, Mapping)
            ],
        }

    @staticmethod
    def _map_migration_item_type(raw_type: Any) -> str | None:
        raw = str(raw_type or "").strip()
        upper = raw.upper()
        mapping = {
            "AGENTS_MD": "instructions",
            "INSTRUCTIONS": "instructions",
            "CONFIG": "settings",
            "SETTINGS": "settings",
            "MCP_SERVER_CONFIG": "mcp",
            "MCP": "mcp",
            "SKILLS": "skills",
            "COMMANDS": "commands",
            "PLUGINS": "plugins",
            "SESSIONS": "sessions",
            "MEMORY": "memory",
            "PROJECTS": "projects",
            "AGENTS": "agents",
            "SUBAGENTS": "agents",
            "HOOKS": "hooks",
        }
        if upper in mapping:
            return mapping[upper]
        lowered = raw.lower()
        return lowered if lowered in set(mapping.values()) else None

    @staticmethod
    def _summarize_import_results(
        results: list[Mapping[str, Any]],
        *,
        fallback_type_map: dict[str, str] | None = None,
    ) -> list[dict[str, Any]]:
        buckets: dict[str, dict[str, Any]] = {}
        for row in results:
            if not isinstance(row, Mapping):
                continue
            raw_type = str(row.get("item_type") or row.get("itemType") or "config").strip()
            out_type = (fallback_type_map or {}).get(raw_type, raw_type)
            bucket = buckets.setdefault(
                out_type,
                {"itemType": out_type, "importedCount": 0, "skippedCount": 0, "failedCount": 0},
            )
            status = str(row.get("status") or "").strip().lower()
            if status == "success":
                bucket["importedCount"] += 1
            elif status == "error":
                bucket["failedCount"] += 1
            else:
                bucket["skippedCount"] += 1
        return list(buckets.values())

    @staticmethod
    def _resolve_import_provider_ids(raw_migration_source: Any) -> list[str] | None:
        raw = str(raw_migration_source or "").strip().lower()
        mapping = {
            "claude": "claude",
            "claude-code": "claude",
            "claude_code": "claude",
            "claude-code-local-skills": "claude",
            "claude-cowork": "claude_cowork",
            "claude_cowork": "claude_cowork",
            "claudecowork": "claude_cowork",
            "cursor": "cursor",
        }
        mapped = mapping.get(raw)
        return [mapped] if mapped else None

    @staticmethod
    def _codex_import_item_type(raw_type: Any) -> str:
        raw = str(raw_type or "").strip()
        upper = raw.upper()
        known_enums = {
            "AGENTS_MD",
            "CONFIG",
            "SKILLS",
            "PLUGINS",
            "MCP_SERVER_CONFIG",
            "SUBAGENTS",
            "HOOKS",
            "COMMANDS",
            "MEMORY",
            "SESSIONS",
        }
        if upper in known_enums:
            return upper
        to_codex = {
            "instructions": "AGENTS_MD",
            "settings": "CONFIG",
            "skills": "SKILLS",
            "plugins": "PLUGINS",
            "mcp": "MCP_SERVER_CONFIG",
            "agents": "SUBAGENTS",
            "hooks": "HOOKS",
            "commands": "COMMANDS",
            "memory": "MEMORY",
            "sessions": "SESSIONS",
        }
        return to_codex.get(raw.lower(), "CONFIG")

    @staticmethod
    def _normalize_import_result_rows(results: list[Mapping[str, Any]]) -> list[dict[str, Any]]:
        normalized: list[dict[str, Any]] = []
        for row in results:
            if not isinstance(row, Mapping):
                continue
            item = copy.deepcopy(dict(row))
            code = str(item.get("code") or "").strip().lower()
            error_type = str(item.get("error_type") or item.get("errorType") or "").strip().lower()
            message = str(item.get("message") or item.get("reason") or "").strip()
            if code == "already_present" or error_type == "already_present" or "destination already exists" in message.lower():
                item["status"] = "skipped"
                if message and not item.get("reason"):
                    item["reason"] = message
            normalized.append(item)
        return normalized

    @classmethod
    def _normalize_import_success_entry(
        cls,
        raw: Mapping[str, Any],
        *,
        fallback_item_type: str | None = None,
    ) -> dict[str, Any]:
        item_type = cls._codex_import_item_type(
            raw.get("itemType") or raw.get("item_type") or fallback_item_type or "CONFIG"
        )
        cwd_raw = raw.get("cwd") if raw.get("cwd") is not None else raw.get("workspace_root")
        cwd_val = str(cwd_raw).strip() if isinstance(cwd_raw, str) and cwd_raw.strip() else None
        src_raw = raw.get("source") if raw.get("source") is not None else raw.get("source_path")
        src_val = str(src_raw).strip() if isinstance(src_raw, str) and src_raw.strip() else None
        tgt_raw = raw.get("target") if raw.get("target") is not None else raw.get("target_path")
        tgt_val = str(tgt_raw).strip() if isinstance(tgt_raw, str) and tgt_raw.strip() else None
        raw_title = raw.get("title")
        title_val = str(raw_title) if isinstance(raw_title, str) and raw_title and item_type == "SESSIONS" else None
        return {
            "itemType": item_type,
            "cwd": cwd_val,
            "source": src_val,
            "target": tgt_val,
            "title": title_val,
        }

    @classmethod
    def _normalize_import_failure_entry(
        cls,
        raw: Mapping[str, Any],
        *,
        fallback_item_type: str | None = None,
    ) -> dict[str, Any]:
        item_type = cls._codex_import_item_type(
            raw.get("itemType") or raw.get("item_type") or fallback_item_type or "CONFIG"
        )
        raw_err_type = raw.get("errorType") if "errorType" in raw else raw.get("error_type", raw.get("code"))
        err_type = str(raw_err_type).strip() if isinstance(raw_err_type, str) and raw_err_type.strip() else None
        raw_sub = raw.get("subErrorType") if "subErrorType" in raw else raw.get("sub_error_type")
        sub_err = str(raw_sub).strip() if isinstance(raw_sub, str) and raw_sub.strip() else None
        stage = str(raw.get("failureStage") or raw.get("failure_stage") or "import").strip() or "import"
        message = str(raw.get("message") or raw.get("reason") or "Import item failed").strip() or "Import item failed"
        cwd_raw = raw.get("cwd") if raw.get("cwd") is not None else raw.get("workspace_root")
        cwd_val = str(cwd_raw).strip() if isinstance(cwd_raw, str) and cwd_raw.strip() else None
        src_raw = raw.get("source") if raw.get("source") is not None else raw.get("source_path")
        src_val = str(src_raw).strip() if isinstance(src_raw, str) and src_raw.strip() else None
        return {
            "itemType": item_type,
            "errorType": err_type,
            "subErrorType": sub_err,
            "failureStage": stage,
            "message": message,
            "cwd": cwd_val,
            "source": src_val,
        }

    @classmethod
    def _normalize_import_history_record(cls, raw: Mapping[str, Any]) -> dict[str, Any]:
        import_id = str(raw.get("importId") or raw.get("import_id") or raw.get("id") or "").strip() or f"imp_{uuid.uuid4().hex[:12]}"
        raw_provider = raw.get("providerId") if "providerId" in raw else raw.get("provider_id")
        provider_id = str(raw_provider).strip() if isinstance(raw_provider, str) and raw_provider.strip() else None
        raw_ts = raw.get("completedAtMs")
        if raw_ts is None:
            raw_ts = raw.get("completed_at_ms")
        if raw_ts is None:
            raw_ts = raw.get("recordedAtMs")
        try:
            completed_at_ms = int(raw_ts) if raw_ts is not None and not isinstance(raw_ts, bool) else 0
        except (TypeError, ValueError):
            completed_at_ms = 0

        successes: list[dict[str, Any]] = []
        failures: list[dict[str, Any]] = []
        if isinstance(raw.get("successes"), list) or isinstance(raw.get("failures"), list):
            for entry in raw.get("successes") or []:
                if isinstance(entry, Mapping):
                    successes.append(cls._normalize_import_success_entry(entry))
            for entry in raw.get("failures") or []:
                if isinstance(entry, Mapping):
                    failures.append(cls._normalize_import_failure_entry(entry))
        elif isinstance(raw.get("results"), list):
            for type_res in cls._build_import_notification_type_results(list(raw["results"])):
                successes.extend(type_res["successes"])
                failures.extend(type_res["failures"])
        elif isinstance(raw.get("itemTypeResults"), list):
            for group in raw["itemTypeResults"]:
                if not isinstance(group, Mapping):
                    continue
                gtype = cls._codex_import_item_type(group.get("itemType") or group.get("item_type"))
                for entry in group.get("successes") or []:
                    if isinstance(entry, Mapping):
                        successes.append(cls._normalize_import_success_entry(entry, fallback_item_type=gtype))
                for entry in group.get("failures") or []:
                    if isinstance(entry, Mapping):
                        failures.append(cls._normalize_import_failure_entry(entry, fallback_item_type=gtype))

        return {
            "importId": import_id,
            "providerId": provider_id,
            "completedAtMs": completed_at_ms,
            "successes": successes,
            "failures": failures,
        }

    @classmethod
    def _build_import_notification_type_results(
        cls,
        results: list[Mapping[str, Any]],
    ) -> list[dict[str, Any]]:
        grouped: dict[str, dict[str, Any]] = {}
        order_index = {
            "CONFIG": 0,
            "SKILLS": 1,
            "AGENTS_MD": 2,
            "PLUGINS": 3,
            "MCP_SERVER_CONFIG": 4,
            "SUBAGENTS": 5,
            "HOOKS": 6,
            "COMMANDS": 7,
            "SESSIONS": 8,
            "MEMORY": 9,
        }
        for row in results:
            if not isinstance(row, Mapping):
                continue
            item_type = cls._codex_import_item_type(row.get("item_type") or row.get("itemType"))
            bucket = grouped.setdefault(
                item_type,
                {"itemType": item_type, "successes": [], "failures": []},
            )
            status = str(row.get("status") or "").strip().lower()
            if status == "success":
                bucket["successes"].append(
                    cls._normalize_import_success_entry(row, fallback_item_type=item_type)
                )
            else:
                bucket["failures"].append(
                    cls._normalize_import_failure_entry(
                        {
                            **dict(row),
                            "errorType": row.get("error_type") or row.get("errorType") or row.get("code") or "skipped",
                            "message": row.get("message") or row.get("reason") or "Import item skipped",
                        },
                        fallback_item_type=item_type,
                    )
                )
        return sorted(grouped.values(), key=lambda entry: order_index.get(entry["itemType"], 99))

    @classmethod
    def _schedule_import_notifications(
        cls,
        session: JsonRpcSession,
        *,
        import_id: str,
        results: list[Mapping[str, Any]],
    ) -> None:
        type_results = cls._build_import_notification_type_results(results)

        async def _emit() -> None:
            for item_result in type_results:
                await session.notify(
                    "externalAgentConfig/import/progress",
                    {"importId": import_id, "itemTypeResults": [item_result]},
                )
            await session.notify(
                "externalAgentConfig/import/completed",
                {"importId": import_id, "itemTypeResults": type_results},
            )

        if hasattr(session, "after_response"):
            session.after_response(_emit)
        else:
            asyncio.create_task(_emit())

    def _spawn_background_import(
        self,
        session: JsonRpcSession,
        coro_factory: Any,
    ) -> None:
        def _launch() -> None:
            task = asyncio.create_task(coro_factory())
            tasks_set = getattr(self, "_import_tasks", None)
            if isinstance(tasks_set, set):
                tasks_set.add(task)
                task.add_done_callback(tasks_set.discard)

        if hasattr(session, "after_response"):
            session.after_response(_launch)
        else:
            _launch()

    async def handle_external_agent_config_import(
        self, params: dict[str, Any], session: JsonRpcSession
    ) -> dict[str, Any]:
        """Execute external agent config migration asynchronously with streaming progress and guaranteed completion."""
        import time

        detection_id = str(params.get("detectionId") or "").strip()
        raw_item_ids = params.get("itemIds")
        migration_items = params.get("migrationItems")
        svc = self._external_import_service()
        raw_provider_id = params.get("providerId")
        provider_id = (
            str(raw_provider_id).strip() or None
            if raw_provider_id is not None
            else None
        )

        if detection_id and isinstance(raw_item_ids, list) and raw_item_ids:
            selected_ids = [str(x) for x in raw_item_ids]
            import_id = f"imp_{uuid.uuid4().hex[:12]}"
            default_ws = str(self.default_workspace)

            async def _run_legacy_import() -> None:
                all_type_results: list[dict[str, Any]] = []
                all_successes: list[dict[str, Any]] = []
                all_failures: list[dict[str, Any]] = []
                try:
                    res = await svc.import_items(
                        detection_id,
                        selected_ids,
                        workspace_root=default_ws,
                    )
                    results = self._normalize_import_result_rows(
                        list(res.get("results") or []) if isinstance(res, Mapping) else []
                    )
                    all_type_results = self._build_import_notification_type_results(results)
                    for type_res in all_type_results:
                        all_successes.extend(type_res["successes"])
                        all_failures.extend(type_res["failures"])
                        await session.notify(
                            "externalAgentConfig/import/progress",
                            {"importId": import_id, "itemTypeResults": [type_res]},
                        )
                except Exception as exc:
                    failure = {
                        "itemType": "CONFIG",
                        "errorType": "import_failed",
                        "subErrorType": None,
                        "failureStage": "import",
                        "message": str(exc) or "External agent import failed",
                        "cwd": default_ws,
                        "source": None,
                    }
                    type_res = {"itemType": "CONFIG", "successes": [], "failures": [failure]}
                    all_type_results.append(type_res)
                    all_failures.append(failure)
                    await session.notify(
                        "externalAgentConfig/import/progress",
                        {"importId": import_id, "itemTypeResults": [type_res]},
                    )
                finally:
                    try:
                        await to_thread_cancel_safe(
                            self._append_external_import_history,
                            {
                                "importId": import_id,
                                "providerId": provider_id,
                                "completedAtMs": int(time.time() * 1000),
                                "successes": all_successes,
                                "failures": all_failures,
                            },
                        )
                    except Exception:
                        pass
                    await session.notify(
                        "externalAgentConfig/import/completed",
                        {"importId": import_id, "itemTypeResults": all_type_results},
                    )

            self._spawn_background_import(session, _run_legacy_import)
            return {"importId": import_id}

        if not isinstance(migration_items, list):
            raise JsonRpcError(INVALID_PARAMS, "migrationItems or (detectionId + itemIds) is required")

        requested_specs: list[tuple[str | None, str, str, Mapping[str, Any] | None]] = []
        cwds: list[str] = []
        include_home = False
        for item in migration_items:
            if not isinstance(item, Mapping):
                raise JsonRpcError(INVALID_PARAMS, "Each migrationItems entry must be an object")
            raw_label = str(item.get("itemType") or "").strip()
            mapped_type = self._map_migration_item_type(raw_label)
            if mapped_type is None:
                raise JsonRpcError(INVALID_PARAMS, f"Unsupported migration itemType: {raw_label!r}")
            raw_cwd = item.get("cwd")
            if raw_cwd is not None and not isinstance(raw_cwd, str):
                raise JsonRpcError(INVALID_PARAMS, "migrationItems[].cwd must be a string or null")
            norm_cwd = (
                str(Path(raw_cwd.strip()).expanduser().resolve())
                if isinstance(raw_cwd, str) and raw_cwd.strip()
                else None
            )
            if norm_cwd is not None and norm_cwd not in cwds:
                cwds.append(norm_cwd)
            if norm_cwd is None:
                include_home = True
            raw_details = item.get("details")
            details = copy.deepcopy(dict(raw_details)) if isinstance(raw_details, Mapping) else None
            requested_specs.append((norm_cwd, mapped_type, self._codex_import_item_type(raw_label), details))

        provider_ids = self._resolve_import_provider_ids(params.get("migrationSource"))
        import_id = f"imp_{uuid.uuid4().hex[:12]}"
        target_ws = cwds[0] if len(cwds) == 1 else str(self.default_workspace)

        def _matches_details(candidate: Mapping[str, Any], codex_type: str, details: Mapping[str, Any] | None) -> bool:
            if not details:
                return True
            title = str(candidate.get("title") or "").strip()
            source_path = str(candidate.get("source_path") or "").strip()
            if codex_type == "SKILLS" and isinstance(details.get("skills"), list) and details["skills"]:
                wanted = {str(x.get("name") or "").strip() for x in details["skills"] if isinstance(x, Mapping)}
                return title in wanted or Path(source_path).name in wanted
            if codex_type == "MCP_SERVER_CONFIG" and isinstance(details.get("mcpServers"), list) and details["mcpServers"]:
                wanted = {str(x.get("name") or "").strip() for x in details["mcpServers"] if isinstance(x, Mapping)}
                return title in wanted
            if codex_type == "HOOKS" and isinstance(details.get("hooks"), list) and details["hooks"]:
                wanted = {str(x.get("name") or "").strip() for x in details["hooks"] if isinstance(x, Mapping)}
                return title in wanted or Path(source_path).name in wanted
            if codex_type == "SUBAGENTS" and isinstance(details.get("subagents"), list) and details["subagents"]:
                wanted = {str(x.get("name") or "").strip() for x in details["subagents"] if isinstance(x, Mapping)}
                return title in wanted or Path(source_path).stem in wanted
            if codex_type == "COMMANDS" and isinstance(details.get("commands"), list) and details["commands"]:
                wanted = {str(x.get("name") or "").strip() for x in details["commands"] if isinstance(x, Mapping)}
                return title in wanted or Path(source_path).stem in wanted
            if codex_type == "SESSIONS" and isinstance(details.get("sessions"), list) and details["sessions"]:
                wanted_paths = {
                    str(Path(str(x.get("path") or "")).expanduser().resolve())
                    for x in details["sessions"]
                    if isinstance(x, Mapping) and str(x.get("path") or "").strip()
                }
                if wanted_paths and source_path:
                    return str(Path(source_path).expanduser().resolve()) in wanted_paths
            if codex_type == "MEMORY" and isinstance(details.get("memory"), list) and details["memory"]:
                wanted = {str(x).strip() for x in details["memory"] if isinstance(x, str) and x.strip()}
                return title in wanted or source_path in wanted
            return True

        async def _run_migration_import() -> None:
            all_type_results: list[dict[str, Any]] = []
            all_successes: list[dict[str, Any]] = []
            all_failures: list[dict[str, Any]] = []
            order_index = {
                "CONFIG": 0,
                "SKILLS": 1,
                "AGENTS_MD": 2,
                "PLUGINS": 3,
                "MCP_SERVER_CONFIG": 4,
                "SUBAGENTS": 5,
                "HOOKS": 6,
                "COMMANDS": 7,
                "SESSIONS": 8,
                "MEMORY": 9,
            }
            try:
                if requested_specs:
                    detected = await to_thread_cancel_safe(
                        lambda: svc.detect(
                            workspace_roots=cwds or None,
                            provider_ids=provider_ids,
                            include_home=include_home,
                        )
                    )
                    ids_by_type: dict[str, list[str]] = {}
                    seen_ids: set[str] = set()
                    for candidate in detected.get("items") or []:
                        if not isinstance(candidate, Mapping):
                            continue
                        cand_type = str(candidate.get("item_type") or "")
                        cand_cwd_raw = str(candidate.get("workspace_root") or "").strip()
                        cand_cwd = str(Path(cand_cwd_raw).resolve()) if cand_cwd_raw else None
                        for req_cwd, req_type, codex_type, req_details in requested_specs:
                            if (
                                cand_type == req_type
                                and (req_cwd is None or cand_cwd == req_cwd)
                                and _matches_details(candidate, codex_type, req_details)
                            ):
                                cid = str(candidate.get("id") or "")
                                if cid and cid not in seen_ids:
                                    seen_ids.add(cid)
                                    ids_by_type.setdefault(codex_type, []).append(cid)
                                break

                    det_id = str(detected.get("detection_id") or "")
                    for codex_type in sorted(ids_by_type, key=lambda t: order_index.get(t, 99)):
                        group_ids = ids_by_type[codex_type]
                        try:
                            res = await svc.import_items(
                                det_id,
                                group_ids,
                                workspace_root=target_ws,
                            )
                            rows = self._normalize_import_result_rows(
                                list(res.get("results") or []) if isinstance(res, Mapping) else []
                            )
                            built = self._build_import_notification_type_results(rows)
                            if not built:
                                built = [{"itemType": codex_type, "successes": [], "failures": []}]
                            for type_res in built:
                                all_type_results.append(type_res)
                                all_successes.extend(type_res["successes"])
                                all_failures.extend(type_res["failures"])
                                await session.notify(
                                    "externalAgentConfig/import/progress",
                                    {"importId": import_id, "itemTypeResults": [type_res]},
                                )
                        except Exception as exc:
                            failure = {
                                "itemType": codex_type,
                                "errorType": "import_failed",
                                "subErrorType": None,
                                "failureStage": "import",
                                "message": str(exc) or f"Failed importing {codex_type}",
                                "cwd": target_ws,
                                "source": None,
                            }
                            type_res = {"itemType": codex_type, "successes": [], "failures": [failure]}
                            all_type_results.append(type_res)
                            all_failures.append(failure)
                            await session.notify(
                                "externalAgentConfig/import/progress",
                                {"importId": import_id, "itemTypeResults": [type_res]},
                            )
            except Exception as exc:
                failure = {
                    "itemType": "CONFIG",
                    "errorType": "import_failed",
                    "subErrorType": None,
                    "failureStage": "detect",
                    "message": str(exc) or "External agent import detection failed",
                    "cwd": target_ws,
                    "source": None,
                }
                type_res = {"itemType": "CONFIG", "successes": [], "failures": [failure]}
                all_type_results.append(type_res)
                all_failures.append(failure)
                await session.notify(
                    "externalAgentConfig/import/progress",
                    {"importId": import_id, "itemTypeResults": [type_res]},
                )
            finally:
                try:
                    await to_thread_cancel_safe(
                        self._append_external_import_history,
                        {
                            "importId": import_id,
                            "providerId": provider_id,
                            "completedAtMs": int(time.time() * 1000),
                            "successes": all_successes,
                            "failures": all_failures,
                        },
                    )
                except Exception:
                    pass
                await session.notify(
                    "externalAgentConfig/import/completed",
                    {"importId": import_id, "itemTypeResults": all_type_results},
                )

        self._spawn_background_import(session, _run_migration_import)
        return {"importId": import_id}

    async def handle_external_agent_config_import_read_histories(
        self, _params: dict[str, Any], _session: JsonRpcSession
    ) -> dict[str, Any]:
        """Read external agent import histories and imported connector candidates."""
        svc = self._external_import_service()
        state = await to_thread_cancel_safe(svc.state)
        raw_histories = await to_thread_cancel_safe(self._read_external_import_histories)
        histories = [self._normalize_import_history_record(item) for item in raw_histories]
        raw_connectors = list(state.get("connectors") or []) if isinstance(state, Mapping) else []
        connectors = [
            self._project_connector_candidate(c, imported_only=True)
            for c in raw_connectors
            if isinstance(c, Mapping)
        ]
        return {
            "data": histories,
            "connectors": connectors,
        }

    async def handle_external_agent_config_import_record_history(
        self, params: dict[str, Any], _session: JsonRpcSession
    ) -> dict[str, Any]:
        """Validate and persist a completed external agent import history record."""
        import time

        provider_id = _non_empty_str(params.get("providerId"), "providerId")
        raw_results = params.get("itemTypeResults")
        if not isinstance(raw_results, list):
            raise JsonRpcError(INVALID_PARAMS, "itemTypeResults must be an array")

        successes: list[dict[str, Any]] = []
        failures: list[dict[str, Any]] = []
        for idx, group in enumerate(raw_results):
            if not isinstance(group, Mapping):
                raise JsonRpcError(INVALID_PARAMS, f"itemTypeResults[{idx}] must be an object")
            raw_type = str(group.get("itemType") or "").strip()
            if self._map_migration_item_type(raw_type) is None:
                raise JsonRpcError(INVALID_PARAMS, f"Unsupported itemTypeResults[{idx}].itemType: {raw_type!r}")
            codex_type = self._codex_import_item_type(raw_type)
            raw_successes = group.get("successes")
            raw_failures = group.get("failures")
            if raw_successes is not None and not isinstance(raw_successes, list):
                raise JsonRpcError(INVALID_PARAMS, f"itemTypeResults[{idx}].successes must be an array")
            if raw_failures is not None and not isinstance(raw_failures, list):
                raise JsonRpcError(INVALID_PARAMS, f"itemTypeResults[{idx}].failures must be an array")
            for s_idx, item in enumerate(raw_successes or []):
                if not isinstance(item, Mapping):
                    raise JsonRpcError(INVALID_PARAMS, f"itemTypeResults[{idx}].successes[{s_idx}] must be an object")
                successes.append(self._normalize_import_success_entry(item, fallback_item_type=codex_type))
            for f_idx, item in enumerate(raw_failures or []):
                if not isinstance(item, Mapping):
                    raise JsonRpcError(INVALID_PARAMS, f"itemTypeResults[{idx}].failures[{f_idx}] must be an object")
                if not isinstance(item.get("failureStage", ""), str) or not isinstance(item.get("message", ""), str):
                    raise JsonRpcError(INVALID_PARAMS, f"itemTypeResults[{idx}].failures[{f_idx}] has invalid failureStage/message")
                failures.append(self._normalize_import_failure_entry(item, fallback_item_type=codex_type))

        import_id = f"imp_{uuid.uuid4().hex[:12]}"
        entry = {
            "importId": import_id,
            "providerId": provider_id,
            "completedAtMs": int(time.time() * 1000),
            "successes": successes,
            "failures": failures,
        }
        await to_thread_cancel_safe(self._append_external_import_history, entry)
        return {"importId": import_id}

    async def handle_plugin_search(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        """Search installed plugins and marketplace catalogs with cursor/limit pagination."""
        from backend.config import load_config_layer_stack
        from backend.plugins.manager import MarketplaceRegistry, PluginManager

        search_term = str(params.get("searchTerm") or "").strip().lower()
        scope = str(params.get("scope") or "all").strip().lower()
        if scope not in {"all", "installed", "marketplace"}:
            raise JsonRpcError(INVALID_PARAMS, f"Unsupported plugin search scope: {scope}")
        start = _parse_offset_cursor(params.get("cursor"))
        limit = _parse_page_limit(params.get("limit"), default=16, maximum=1000, clamp_zero=True)
        if not search_term:
            return {"data": [], "nextCursor": None}

        def _collect() -> list[dict[str, Any]]:
            results: list[dict[str, Any]] = []
            seen: set[str] = set()
            if scope in {"all", "installed"}:
                snap = PluginManager(workspace_root=self.default_workspace).snapshot(force_refresh=False)
                enabled_set = set(snap.enabled_plugins)
                for p in snap.plugins:
                    pid = str(p.get("id") or p.get("name") or "")
                    hay = f"{pid} {p.get('name', '')} {p.get('description', '')}".lower()
                    if search_term and search_term not in hay:
                        continue
                    if pid and pid not in seen:
                        seen.add(pid)
                        results.append(
                            {
                                "id": pid,
                                "name": str(p.get("name") or pid),
                                "description": str(p.get("description") or ""),
                                "installed": True,
                                "enabled": pid in enabled_set,
                                "source": str(p.get("source") or "local"),
                            }
                        )
            if scope in {"all", "marketplace"}:
                stack = load_config_layer_stack(cwd=self.default_workspace)
                markets = MarketplaceRegistry(
                    config_stack=stack,
                    workspace_root=self.default_workspace,
                    include_bundled=True,
                ).list()
                for m in markets:
                    mname = str(m.get("name") or m.get("id") or "")
                    for p in m.get("plugins") or []:
                        if not isinstance(p, Mapping):
                            continue
                        pid = str(p.get("id") or f"{p.get('name', '')}@{mname}")
                        hay = f"{pid} {p.get('name', '')} {p.get('description', '')} {mname}".lower()
                        if search_term and search_term not in hay:
                            continue
                        if pid and pid not in seen:
                            seen.add(pid)
                            results.append(
                                {
                                    "id": pid,
                                    "name": str(p.get("name") or pid),
                                    "description": str(p.get("description") or ""),
                                    "installed": bool(p.get("installed", False)),
                                    "marketplace": mname,
                                }
                            )
            return results

        all_items = await to_thread_cancel_safe(_collect)
        page, next_cursor = _paginate_slice(all_items, start=start, limit=limit)
        return {"data": page, "nextCursor": next_cursor}

    async def handle_plugin_reconcile(self, _params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        """Reconcile materialized local plugins and marketplace descriptors safely."""
        from backend.config import load_config_layer_stack
        from backend.plugins.manager import MarketplaceRegistry, PluginManager

        def _reconcile() -> tuple[dict[str, Any], dict[str, Any]]:
            pm = PluginManager(workspace_root=self.default_workspace).reconcile()
            stack = load_config_layer_stack(cwd=self.default_workspace)
            mk = MarketplaceRegistry(
                config_stack=stack,
                workspace_root=self.default_workspace,
                include_bundled=True,
            ).reconcile()
            return pm, mk

        pm_res, mk_res = await to_thread_cancel_safe(_reconcile)
        self._invalidate_skills_cache()
        if callable(self._on_plugin_changed):
            try:
                maybe_coro = self._on_plugin_changed()
                if __import__("inspect").isawaitable(maybe_coro):
                    await maybe_coro
            except Exception:
                pass
        failed_ids = [str(err.get("id") or "") for err in (pm_res.get("errors") or []) if isinstance(err, Mapping)]
        if isinstance(mk_res, Mapping) and isinstance(mk_res.get("failed"), list):
            failed_ids.extend(str(x) for x in mk_res["failed"])
        if hasattr(self, "_refresh_and_broadcast_app_list"):
            try:
                await self._refresh_and_broadcast_app_list({"cwd": str(self.default_workspace)}, trigger_session=_session)
            except Exception:
                pass
        return {
            "changedPlugins": list(mk_res.get("changed", [])) if isinstance(mk_res, Mapping) else [],
            "failedRemotePluginIds": failed_ids,
            "failedMaterializationRemotePluginIds": [],
        }

    async def handle_account_bedrock_discover(
        self, params: dict[str, Any], _session: JsonRpcSession
    ) -> dict[str, Any]:
        """Discover local AWS profiles and Bedrock env credentials (`v2/bedrock.rs::BedrockDiscoverResponse`)."""
        from backend.services.bedrock_service import discover_bedrock_for_account

        try:
            raw = await to_thread_cancel_safe(discover_bedrock_for_account)
        except ValueError as exc:
            raise JsonRpcError(INVALID_REQUEST, str(exc)) from exc
        except Exception as exc:
            raise JsonRpcError(INTERNAL_ERROR, f"failed to discover AWS profiles: {exc}") from exc
        profiles = [
            {
                "name": str(item.get("name") or ""),
                "region": str(item["region"]) if item.get("region") else None,
            }
            for item in (raw.get("profiles") or ())
            if isinstance(item, Mapping) and str(item.get("name") or "").strip()
        ]
        env_creds = [
            {
                "type": (
                    "bedrockApiKey"
                    if str(item.get("type") or "") in {"bedrockApiKey", "bedrock_api_key", "apiKey"}
                    else "accessKeys"
                ),
                "region": str(item["region"]) if item.get("region") else None,
            }
            for item in (raw.get("environmentCredentials") or raw.get("environment_credentials") or ())
            if isinstance(item, Mapping)
        ]
        return {
            "profiles": profiles,
            "environmentCredentials": env_creds,
        }

    async def handle_account_bedrock_setup(
        self, params: dict[str, Any], _session: JsonRpcSession
    ) -> dict[str, Any]:
        """Validate and persist Amazon Bedrock provider setup (`v2/bedrock.rs::BedrockSetupParams`)."""
        from backend.services.bedrock_service import BedrockSetupRequest, setup_bedrock

        setup_type = _non_empty_str(params.get("type"), "type")
        if setup_type not in {"profile", "environment", "amazonBedrock", "amazonBedrockAccessKeys"}:
            raise JsonRpcError(
                INVALID_PARAMS,
                f"Unsupported Bedrock setup type: {setup_type!r}",
            )
        region = _non_empty_str(params.get("region"), "region")
        raw_profile = params.get("profile")
        if setup_type == "profile":
            # bedrock_setup.rs:106-108 returns invalid_request when a provided profile string trims to empty.
            if not isinstance(raw_profile, str):
                raise JsonRpcError(INVALID_PARAMS, "profile must be a non-empty string")
            profile_val = raw_profile.strip()
            if not profile_val:
                raise JsonRpcError(INVALID_REQUEST, "AWS profile name must not be empty.")
        else:
            profile_val = str(raw_profile).strip() if isinstance(raw_profile, str) and raw_profile.strip() else None

        endpoint = str(params.get("endpoint") or "mantle").strip() or "mantle"
        if endpoint not in {"mantle", "runtime"}:
            raise JsonRpcError(INVALID_PARAMS, f"Unsupported Bedrock endpoint: {endpoint!r}")

        req = BedrockSetupRequest(
            type=setup_type,  # type: ignore[arg-type]
            region=region,
            profile=profile_val,
            endpoint=endpoint,  # type: ignore[arg-type]
            apiKey=str(params.get("apiKey") or ""),
            accessKeyId=str(params.get("accessKeyId") or ""),
            secretAccessKey=str(params.get("secretAccessKey") or ""),
            sessionToken=(
                str(params["sessionToken"])
                if isinstance(params.get("sessionToken"), str)
                else None
            ),
            confirm_sensitive_change=True,
        )
        try:
            await setup_bedrock(req)
        except ValueError as exc:
            raise JsonRpcError(INVALID_REQUEST, str(exc)) from exc
        except Exception as exc:
            raise JsonRpcError(INTERNAL_ERROR, f"Amazon Bedrock setup failed: {exc}") from exc
        return {}

    async def handle_account_bedrock_check_gov_cloud_requirements(
        self, _params: dict[str, Any], _session: JsonRpcSession
    ) -> dict[str, Any]:
        """Advisory check for active Bedrock GovCloud managed requirements (`v2/bedrock.rs`)."""
        from backend.services.bedrock_service import bedrock_gov_cloud_check

        try:
            result = await to_thread_cancel_safe(bedrock_gov_cloud_check)
        except Exception as exc:
            # bedrock_gov_cloud.rs:23,45,64 returns internal_error for config, hostname, and region failures.
            raise JsonRpcError(INTERNAL_ERROR, str(exc)) from exc
        return {
            "isGovCloud": bool(result.get("isGovCloud", False)),
            "shouldWarn": bool(result.get("shouldWarn", False)),
        }

    async def handle_account_gcp_setup(
        self, params: dict[str, Any], _session: JsonRpcSession
    ) -> dict[str, Any]:
        """Validate and persist Google Cloud Vertex AI provider setup (`v2/gcp.rs::GcpSetupParams`)."""
        from backend.llm.gcp import GcpSetupError, setup_gcp_provider

        project_id = _non_empty_str(params.get("projectId"), "projectId")
        raw_location = params.get("location")
        if raw_location is not None and not isinstance(raw_location, str):
            raise JsonRpcError(INVALID_PARAMS, "location must be a string or null")
        raw_cred_file = params.get("credentialFile")
        if raw_cred_file is not None and not isinstance(raw_cred_file, str):
            raise JsonRpcError(INVALID_PARAMS, "credentialFile must be a string or null")
        verify_auth = bool(params.get("verifyAuthCommand", False))
        try:
            await setup_gcp_provider(
                project_id=project_id,
                location=raw_location,
                credential_file=raw_cred_file,
                cwd=self.default_workspace,
                verify_auth_command=verify_auth,
            )
            runtime = getattr(self, "model_runtime", None)
            if runtime is not None and callable(getattr(runtime, "refresh", None)):
                from backend.config import load_config

                fresh_cfg = await to_thread_cancel_safe(
                    lambda: load_config(cwd=self.default_workspace, resolve_credentials=False)
                )
                snapshot = (
                    fresh_cfg.config_layer_stack.effective_config()
                    if fresh_cfg.config_layer_stack is not None
                    else None
                )
                runtime.refresh(settings_snapshot=snapshot)
        except GcpSetupError as exc:
            err_data = {"reason": exc.reason} if exc.reason else None
            raise JsonRpcError(INVALID_REQUEST, str(exc), data=err_data) from exc
        except ValueError as exc:
            raise JsonRpcError(INVALID_REQUEST, str(exc)) from exc
        except Exception as exc:
            raise JsonRpcError(INTERNAL_ERROR, f"Google Cloud setup failed: {exc}") from exc
        return {}

    async def handle_environment_status(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        """Return observed readiness status from the shared EnvironmentManager (`environment_processor.rs`)."""
        eid = _non_empty_str(params.get("environmentId"), "environmentId")
        mgr = self.environment_manager()
        raw_status = await mgr.status(eid)
        status = str(raw_status.get("status") or "unknown")
        if status not in {"ready", "pending", "disconnected", "unknown"}:
            status = "unknown"
        err = raw_status.get("error")
        return {
            "status": status,
            "error": str(err) if err is not None else None,
        }

    async def handle_environment_info(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        """Return real shell, PathUri cwd, and capabilities from the shared EnvironmentManager."""
        from backend.environments import ExecutorError

        eid = _non_empty_str(params.get("environmentId"), "environmentId")
        mgr = self.environment_manager()
        environment = mgr.get_environment(eid)
        if environment is None:
            raise JsonRpcError(INVALID_REQUEST, f"unknown environment id `{eid}`")
        try:
            info = await environment.info()
        except (ExecutorError, OSError, TimeoutError, RuntimeError) as exc:
            raise JsonRpcError(
                INTERNAL_ERROR,
                f"failed to get info for environment `{eid}`: {exc}",
            ) from exc
        raw_shell = info.get("shell") if isinstance(info, Mapping) else None
        if isinstance(raw_shell, Mapping):
            shell_path = str(raw_shell.get("path") or "")
            shell_name = str(raw_shell.get("name") or (Path(shell_path).name if shell_path else ""))
        else:
            shell_path = ""
            shell_name = ""
        raw_cwd = str(info.get("cwd") or "") if isinstance(info, Mapping) else ""
        if raw_cwd and not raw_cwd.startswith("file://") and eid == "local":
            try:
                raw_cwd = Path(raw_cwd).expanduser().resolve().as_uri()
            except Exception:
                pass
        response: dict[str, Any] = {
            "shell": {"name": shell_name, "path": shell_path},
            "cwd": raw_cwd,
        }
        if isinstance(info, Mapping) and isinstance(info.get("capabilities"), Mapping):
            response["capabilities"] = copy.deepcopy(dict(info["capabilities"]))
        return response

    async def handle_environment_add(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        """Validate and upsert a remote execution environment into the shared EnvironmentManager."""
        from backend.environments import ExecutorError

        eid = _non_empty_str(params.get("environmentId"), "environmentId")
        raw_url = _non_empty_str(params.get("execServerUrl"), "execServerUrl")
        if any(ord(ch) < 32 or ch.isspace() for ch in raw_url):
            raise JsonRpcError(INVALID_REQUEST, "execServerUrl contains invalid control or whitespace characters")

        connect_timeout_ms = params.get("connectTimeoutMs")
        if connect_timeout_ms is not None and (
            isinstance(connect_timeout_ms, bool) or not isinstance(connect_timeout_ms, int) or connect_timeout_ms < 1
        ):
            raise JsonRpcError(INVALID_PARAMS, "connectTimeoutMs must be a positive integer")

        auth_token = params.get("authBearerToken")
        if auth_token is not None and not isinstance(auth_token, str):
            raise JsonRpcError(INVALID_PARAMS, "authBearerToken must be a string")

        ws_request_id = params.get("websocketRequestId")
        if ws_request_id is not None and not isinstance(ws_request_id, str):
            raise JsonRpcError(INVALID_PARAMS, "websocketRequestId must be a string")

        http_headers: dict[str, str] = {}
        raw_headers = params.get("httpHeaders")
        if raw_headers is not None:
            if not isinstance(raw_headers, Mapping) or any(
                not isinstance(k, str) or not isinstance(v, str) for k, v in raw_headers.items()
            ):
                raise JsonRpcError(INVALID_PARAMS, "httpHeaders must be a string map")
            http_headers.update(raw_headers)
        if isinstance(ws_request_id, str) and ws_request_id:
            http_headers["X-Request-ID"] = ws_request_id

        skills_spec: dict[str, Any] = {}
        raw_skills = params.get("skills")
        if raw_skills is not None:
            if not isinstance(raw_skills, Mapping):
                raise JsonRpcError(INVALID_PARAMS, "skills must be an object")
            raw_required = raw_skills.get("required")
            if raw_required is not None:
                if not isinstance(raw_required, list) or any(not isinstance(s, str) for s in raw_required):
                    raise JsonRpcError(INVALID_PARAMS, "skills.required must be an array of strings")
                skills_spec["required"] = list(raw_required)

        spec_payload: dict[str, Any] = {
            "id": eid,
            "url": raw_url,
        }
        if auth_token is not None:
            spec_payload["auth_bearer_token"] = auth_token
        if http_headers:
            spec_payload["http_headers"] = http_headers
        if connect_timeout_ms is not None:
            spec_payload["connect_timeout_sec"] = connect_timeout_ms / 1000.0
        if skills_spec:
            spec_payload["skills"] = skills_spec

        mgr = self.environment_manager()
        try:
            mgr.upsert(spec_payload)
        except (ExecutorError, ValueError) as exc:
            raise JsonRpcError(INVALID_REQUEST, str(exc)) from exc
        return {}

    async def handle_windows_sandbox_readiness(
        self, _params: dict[str, Any], _session: JsonRpcSession
    ) -> dict[str, Any]:
        """Report Windows sandbox readiness aligned with Codex ``WindowsSandboxReadiness``.

        Codex protocol enum (`codex-rs/app-server-protocol/src/protocol/v2/windows_sandbox.rs`):
        `"ready" | "notConfigured" | "updateRequired"`.
        """
        import sys

        if sys.platform != "win32":
            return {"status": "notConfigured"}

        from backend.api.routes_health import _build_sandbox_status_payload
        from backend.sandbox.windows_native import discover_runtime

        payload = await asyncio.to_thread(_build_sandbox_status_payload)
        available = bool(payload.get("available"))
        setup_required = bool(payload.get("setup_required"))
        native_available = bool(payload.get("native_available"))
        network_provisioning = payload.get("network_provisioning")
        network_needs_setup = (
            isinstance(network_provisioning, Mapping)
            and network_provisioning.get("required") is True
            and not bool(network_provisioning.get("ready"))
        )
        if available and not setup_required and not network_needs_setup:
            return {"status": "ready"}
        if native_available or network_needs_setup:
            return {"status": "updateRequired"}
        _runtime, reason = await asyncio.to_thread(discover_runtime)
        reason_lower = str(reason or "").lower()
        if any(
            marker in reason_lower
            for marker in (
                "incompatible windows sandbox runtime version",
                "owner or version",
                "interrupted",
                "different accounts",
                "legacy native sandbox home",
            )
        ):
            return {"status": "updateRequired"}
        return {"status": "notConfigured"}

    def _uses_default_project_store(self) -> bool:
        from backend.config import DATA_ROOT

        default_conv_root = (DATA_ROOT / "conversations").expanduser().resolve()
        repo_root = Path(self.repository.storage_root).expanduser().resolve()
        return repo_root == default_conv_root

    def _project_store(self) -> Any:
        from backend.workspace.recent_projects import RecentProjectStore

        if self._project_store_cache is None:
            if self._uses_default_project_store():
                # Share the workspace single source of truth (`DATA_ROOT/recent_projects.json`).
                self._project_store_cache = RecentProjectStore()
            else:
                # Isolated test/custom ConversationRepository keeps its own isolated project store.
                self._project_store_cache = RecentProjectStore(
                    store_path=self._app_server_state_dir() / "projects.json"
                )
        return self._project_store_cache

    def _project_meta_path(self) -> Path:
        from backend.workspace.recent_projects import DEFAULT_STORE_PATH

        store = self._project_store()
        store_path = getattr(store, "_store_path", None)
        if isinstance(store_path, Path):
            resolved_store = store_path.expanduser().resolve()
            if resolved_store == DEFAULT_STORE_PATH.expanduser().resolve():
                return resolved_store.parent / "app_server_project_meta.json"
            return resolved_store.parent / "project_meta.json"
        return self._app_server_state_dir() / "project_meta.json"

    def _load_project_meta(self) -> dict[str, Any]:
        import json

        path = self._project_meta_path()
        if not path.is_file():
            return {"byId": {}, "byIdem": {}, "order": []}
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {"byId": {}, "byIdem": {}, "order": []}
        if not isinstance(raw, Mapping):
            return {"byId": {}, "byIdem": {}, "order": []}
        return {
            "byId": dict(raw.get("byId") or {}),
            "byIdem": dict(raw.get("byIdem") or {}),
            "order": list(raw.get("order") or []),
        }

    def _save_project_meta(self, meta: Mapping[str, Any]) -> None:
        import json

        path = self._project_meta_path()
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(dict(meta), ensure_ascii=False, indent=2), encoding="utf-8")
        tmp.replace(path)

    @staticmethod
    def _prune_project_meta(meta: dict[str, Any], projects: list[Any]) -> bool:
        """Drop stale project_meta entries whose paths were deleted from RecentProjectStore."""
        live_paths = {str(getattr(proj, "path", "") or "") for proj in projects}
        by_id = meta.get("byId")
        if not isinstance(by_id, dict):
            return False
        stale_ids = {
            pid
            for pid, rec in list(by_id.items())
            if not isinstance(rec, Mapping) or str(rec.get("path") or "") not in live_paths
        }
        if not stale_ids:
            return False
        for pid in stale_ids:
            by_id.pop(pid, None)
        meta["order"] = [pid for pid in meta.get("order", []) if pid not in stale_ids]
        meta["byIdem"] = {
            k: v for k, v in (meta.get("byIdem") or {}).items() if v not in stale_ids
        }
        return True

    @staticmethod
    def _normalize_project_roots(raw_roots: Any) -> list[str]:
        if not isinstance(raw_roots, list) or not raw_roots:
            raise JsonRpcError(INVALID_PARAMS, "roots must be a non-empty array")
        resolved: list[str] = []
        for entry in raw_roots:
            if isinstance(entry, str):
                raw_path = entry
            elif isinstance(entry, Mapping):
                raw_path = entry.get("path")
            else:
                raw_path = None
            if not isinstance(raw_path, str) or not raw_path.strip():
                raise JsonRpcError(INVALID_PARAMS, "each root must contain a non-empty path")
            resolved.append(str(Path(raw_path.strip()).expanduser().resolve()))
        return list(dict.fromkeys(resolved))

    def _ensure_project_meta_entry(
        self, proj: Any, meta: dict[str, Any], *, pid_override: str | None = None
    ) -> tuple[str, dict[str, Any], bool]:
        by_id = meta["byId"]
        for existing_id, rec in by_id.items():
            if isinstance(rec, Mapping) and rec.get("path") == proj.path:
                return existing_id, dict(rec), False
        pid = pid_override or f"proj_{uuid.uuid4().hex[:12]}"
        rec = {"id": pid, "path": proj.path, "metadata": {}}
        by_id[pid] = rec
        if pid not in meta["order"]:
            meta["order"].append(pid)
        return pid, rec, True

    @staticmethod
    def _serialize_project(pid: str, proj: Any, meta_rec: Mapping[str, Any]) -> dict[str, Any]:
        return {
            "id": pid,
            "name": proj.name,
            "path": proj.path,
            "roots": [{"path": root} for root in proj.workspace_roots],
            "metadata": copy.deepcopy(dict(meta_rec.get("metadata") or {})),
            "lastOpenedMs": int(float(getattr(proj, "last_opened", 0.0) or 0.0) * 1000),
        }

    def _find_project_by_id(self, project_id: str) -> tuple[str, Any, dict[str, Any], dict[str, Any]]:
        store = self._project_store()
        meta = self._load_project_meta()
        projects = store.list()
        pruned = self._prune_project_meta(meta, projects)
        rec = meta["byId"].get(project_id)
        target_path = rec.get("path") if isinstance(rec, Mapping) else None
        for proj in projects:
            if (target_path and proj.path == target_path) or proj.path == project_id:
                pid, ensured, changed = self._ensure_project_meta_entry(proj, meta)
                if pruned or changed:
                    self._save_project_meta(meta)
                return pid, proj, ensured, meta
        if pruned:
            self._save_project_meta(meta)
        raise JsonRpcError(INVALID_PARAMS, f"Project not found: {project_id}")

    async def handle_project_list(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        """List workspace projects backed by RecentProjectStore."""
        start = _parse_offset_cursor(params.get("cursor"))
        # codex-rs projects.rs:94-98 uses THREAD_LIST_DEFAULT_LIMIT (25),
        # THREAD_LIST_MAX_LIMIT (100), and `.clamp(1, THREAD_LIST_MAX_LIMIT)`.
        limit = _parse_page_limit(params.get("limit"), default=25, maximum=100, clamp_zero=True)
        raw_sort_key = params.get("sortKey")
        if raw_sort_key is not None and not isinstance(raw_sort_key, str):
            raise JsonRpcError(INVALID_PARAMS, "sortKey must be a string")
        sort_key = raw_sort_key.strip() if isinstance(raw_sort_key, str) else ""
        raw_sort_dir = params.get("sortDirection")
        if not sort_key and raw_sort_dir is not None:
            raise JsonRpcError(INVALID_PARAMS, "sortDirection requires sortKey")
        if raw_sort_dir is None:
            sort_dir = "desc" if sort_key in {"recencyAt", "lastOpened", "updatedAt"} else "asc"
        elif isinstance(raw_sort_dir, str) and raw_sort_dir.strip().lower() in {"asc", "desc"}:
            sort_dir = raw_sort_dir.strip().lower()
        else:
            raise JsonRpcError(INVALID_PARAMS, "sortDirection must be asc or desc")

        def _list() -> list[dict[str, Any]]:
            store = self._project_store()
            meta = self._load_project_meta()
            projects = store.list()
            items: list[dict[str, Any]] = []
            dirty = self._prune_project_meta(meta, projects)
            for proj in projects:
                pid, rec, changed = self._ensure_project_meta_entry(proj, meta)
                dirty = dirty or changed
                items.append(self._serialize_project(pid, proj, rec))
            if dirty:
                self._save_project_meta(meta)
            order_index = {pid: idx for idx, pid in enumerate(meta["order"])}
            if sort_key == "name":
                items.sort(key=lambda item: item["name"].lower(), reverse=(sort_dir == "desc"))
            elif sort_key in {"recencyAt", "lastOpened", "updatedAt"}:
                items.sort(key=lambda item: item["lastOpenedMs"], reverse=(sort_dir == "desc"))
            else:
                items.sort(key=lambda item: order_index.get(item["id"], 10**9), reverse=(sort_dir == "desc"))
            return items

        all_items = await to_thread_cancel_safe(_list)
        page, next_cursor = _paginate_slice(all_items, start=start, limit=limit)
        return {"data": page, "nextCursor": next_cursor}

    async def handle_project_read(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        """Read one project by projectId."""
        pid_arg = _non_empty_str(params.get("projectId"), "projectId")
        pid, proj, rec, _ = await to_thread_cancel_safe(self._find_project_by_id, pid_arg)
        return {"project": self._serialize_project(pid, proj, rec)}

    def _create_or_import_project_sync(
        self, params: Mapping[str, Any], *, bind_threads: bool
    ) -> tuple[dict[str, Any], bool, list[str]]:
        name = _non_empty_str(params.get("name"), "name")
        roots = self._normalize_project_roots(params.get("roots"))
        raw_meta = params.get("metadata")
        if raw_meta is not None and not isinstance(raw_meta, Mapping):
            raise JsonRpcError(INVALID_PARAMS, "metadata must be an object")
        idem = str(params.get("idempotencyKey") or "").strip()

        store = self._project_store()
        meta = self._load_project_meta()
        if idem and idem in meta["byIdem"]:
            existing_id = meta["byIdem"][idem]
            rec = meta["byId"].get(existing_id)
            if isinstance(rec, Mapping):
                proj = store.project_for_root(str(rec.get("path") or ""))
                if proj is not None:
                    return self._serialize_project(existing_id, proj, rec), False, []

        try:
            proj = store.create(name, roots)
        except ValueError as exc:
            raise JsonRpcError(INVALID_PARAMS, str(exc)) from exc

        pid, rec, _ = self._ensure_project_meta_entry(proj, meta)
        if isinstance(raw_meta, Mapping):
            rec["metadata"] = {str(k): copy.deepcopy(v) for k, v in raw_meta.items()}
            meta["byId"][pid] = rec
        if idem:
            meta["byIdem"][idem] = pid
        self._save_project_meta(meta)

        bound_thread_ids: list[str] = []
        if bind_threads and isinstance(params.get("threads"), list):
            for raw_tid in params["threads"]:
                if isinstance(raw_tid, str) and raw_tid.strip():
                    clean_tid = raw_tid.strip()
                    self.repository.set_conversation_project(clean_tid, proj.path)
                    bound_thread_ids.append(clean_tid)
        return self._serialize_project(pid, proj, rec), True, bound_thread_ids

    async def handle_project_create(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        """Create a project idempotently using RecentProjectStore."""
        project, created, _ = await to_thread_cancel_safe(
            self._create_or_import_project_sync, params, bind_threads=False
        )
        if created:
            await self._broadcast_notification(
                "project/changed",
                {"projectId": str(project.get("id") or ""), "changeType": "created"},
                trigger_session=_session,
            )
        return {"project": project}

    async def handle_project_import(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        """Import a project and optionally assign listed threads to it."""
        project, created, bound_threads = await to_thread_cancel_safe(
            self._create_or_import_project_sync, params, bind_threads=True
        )
        pid = str(project.get("id") or "")
        if created:
            await self._broadcast_notification(
                "project/changed",
                {"projectId": pid, "changeType": "created"},
                trigger_session=_session,
            )
        for tid in bound_threads:
            await self._broadcast_notification(
                "thread/project/updated",
                {"threadId": tid, "projectId": pid or None},
                trigger_session=_session,
            )
        return {"project": project}

    async def handle_project_update(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        """Update project name, roots, or metadata."""
        pid_arg = _non_empty_str(params.get("projectId"), "projectId")

        def _update() -> dict[str, Any]:
            pid, proj, rec, meta = self._find_project_by_id(pid_arg)
            updates: dict[str, Any] = {}
            if "name" in params and params["name"] is not None:
                updates["name"] = _non_empty_str(params["name"], "name")
            if "roots" in params and params["roots"] is not None:
                updates["source_folders"] = self._normalize_project_roots(params["roots"])
            updated_proj = self._project_store().update(proj.path, updates) if updates else proj
            if "metadata" in params:
                raw_meta = params.get("metadata")
                if raw_meta is not None and not isinstance(raw_meta, Mapping):
                    raise JsonRpcError(INVALID_PARAMS, "metadata must be an object")
                rec["metadata"] = {str(k): copy.deepcopy(v) for k, v in raw_meta.items()} if raw_meta else {}
            rec["path"] = updated_proj.path
            meta["byId"][pid] = rec
            self._save_project_meta(meta)
            return self._serialize_project(pid, updated_proj, rec)

        project = await to_thread_cancel_safe(_update)
        await self._broadcast_notification(
            "project/changed",
            {"projectId": str(project.get("id") or pid_arg), "changeType": "updated"},
            trigger_session=_session,
        )
        return {"project": project}

    async def handle_project_delete(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        """Delete a project and clear its conversation project memberships."""
        pid_arg = _non_empty_str(params.get("projectId"), "projectId")

        def _delete() -> tuple[str, list[str]]:
            pid, proj, _, meta = self._find_project_by_id(pid_arg)
            self._project_store().remove(proj.path)
            meta["byId"].pop(pid, None)
            meta["order"] = [item for item in meta["order"] if item != pid]
            meta["byIdem"] = {k: v for k, v in meta["byIdem"].items() if v != pid}
            self._save_project_meta(meta)
            unbound_threads = self.repository.remove_project_memberships(proj.path, tuple(proj.workspace_roots))
            return pid, list(unbound_threads or ())

        deleted_pid, unbound_threads = await to_thread_cancel_safe(_delete)
        await self._broadcast_notification(
            "project/changed",
            {"projectId": deleted_pid, "changeType": "deleted"},
            trigger_session=_session,
        )
        for tid in unbound_threads:
            await self._broadcast_notification(
                "thread/project/updated",
                {"threadId": tid, "projectId": None},
                trigger_session=_session,
            )
        return {}

    async def handle_project_move(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        """Reorder a project before beforeProjectId (or append to end when None)."""
        pid_arg = _non_empty_str(params.get("projectId"), "projectId")
        raw_before = params.get("beforeProjectId")
        before_arg = str(raw_before).strip() if isinstance(raw_before, str) and raw_before.strip() else None

        def _move() -> str:
            pid, proj, _, meta = self._find_project_by_id(pid_arg)
            before_pid = None
            before_path = None
            if before_arg is not None:
                before_pid, before_proj, _, _ = self._find_project_by_id(before_arg)
                before_path = before_proj.path
            order = [item for item in meta["order"] if item != pid]
            for store_proj in self._project_store().list():
                spid, _, _ = self._ensure_project_meta_entry(store_proj, meta)
                if spid != pid and spid not in order:
                    order.append(spid)
            if before_pid is not None and before_pid in order:
                order.insert(order.index(before_pid), pid)
            else:
                order.append(pid)
            meta["order"] = order
            self._save_project_meta(meta)
            visible_paths = [
                str(meta["byId"][item]["path"])
                for item in order
                if item in meta["byId"] and isinstance(meta["byId"][item], Mapping)
            ]
            self.repository.reorder_sidebar_projects(proj.path, before_path, visible_paths, visible_paths)
            return pid

        pid = await to_thread_cancel_safe(_move)
        await self._broadcast_notification(
            "project/changed",
            {"projectId": pid, "changeType": "updated"},
            trigger_session=_session,
        )
        return {"projectId": pid}

    @staticmethod
    def _validate_thread_section_appearance(raw: Any) -> dict[str, str | None] | None:
        if raw is None:
            return None
        if not isinstance(raw, Mapping):
            raise JsonRpcError(INVALID_PARAMS, "appearance must be an object or null")
        allowed_fields = {"icon", "color"}
        unknown_fields = [str(k) for k in raw.keys() if str(k) not in allowed_fields]
        if unknown_fields:
            raise JsonRpcError(
                INVALID_PARAMS,
                f"section appearance contains unsupported field(s): {', '.join(sorted(unknown_fields))}",
            )
        normalized: dict[str, str | None] = {}
        for field_name in ("icon", "color"):
            val = raw.get(field_name)
            if val is None:
                normalized[field_name] = None
            elif not isinstance(val, str):
                raise JsonRpcError(INVALID_PARAMS, f"section appearance {field_name} must be a string or null")
            elif len(val.encode("utf-8")) > 64:
                raise JsonRpcError(
                    INVALID_PARAMS,
                    f"section appearance {field_name} must not exceed 64 bytes",
                )
            else:
                normalized[field_name] = val
        return normalized

    @staticmethod
    def _serialize_thread_section(raw: Mapping[str, Any]) -> dict[str, Any]:
        app = raw.get("appearance")
        serialized_app: dict[str, str | None] | None = None
        if isinstance(app, Mapping):
            serialized_app = {
                "icon": str(app["icon"]) if isinstance(app.get("icon"), str) else None,
                "color": str(app["color"]) if isinstance(app.get("color"), str) else None,
            }
        return {
            "id": str(raw.get("id") or ""),
            "name": str(raw.get("name") or ""),
            "appearance": serialized_app,
        }

    async def handle_thread_section_list(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        """List persisted sidebar thread sections including built-in Pinned section."""
        from backend.conversations.thread_sections import (
            BUILTIN_PINNED_SECTION_ID,
            BUILTIN_PINNED_SECTION_NAME,
        )

        start = _parse_offset_cursor(params.get("cursor"))
        # codex-rs thread_sections.rs:36-40 uses THREAD_LIST_DEFAULT_LIMIT (25),
        # THREAD_LIST_MAX_LIMIT (100), and `.clamp(1, THREAD_LIST_MAX_LIMIT)`.
        limit = _parse_page_limit(params.get("limit"), default=25, maximum=100, clamp_zero=True)

        def _load() -> list[dict[str, Any]]:
            custom = [
                self._serialize_thread_section(item)
                for item in self.repository.thread_sections.list()
                if isinstance(item, Mapping)
            ]
            builtin_pinned = {
                "id": BUILTIN_PINNED_SECTION_ID,
                "name": BUILTIN_PINNED_SECTION_NAME,
                "appearance": None,
            }
            return [builtin_pinned, *custom]

        sections = await to_thread_cancel_safe(_load)
        page, next_cursor = _paginate_slice(sections, start=start, limit=limit)
        return {"data": page, "nextCursor": next_cursor}

    async def handle_thread_section_create(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        """Create a new thread section via ThreadSectionStore."""
        raw_name = params.get("name")
        if not isinstance(raw_name, str) or not raw_name.strip():
            raise JsonRpcError(INVALID_PARAMS, "section name must not be empty")
        name = raw_name.strip()
        appearance = self._validate_thread_section_appearance(params.get("appearance"))
        try:
            section = await to_thread_cancel_safe(
                lambda: self.repository.thread_sections.create(
                    name,
                    appearance=appearance,
                )
            )
        except ValueError as exc:
            raise JsonRpcError(INVALID_PARAMS, str(exc)) from exc
        return {"section": self._serialize_thread_section(section)}

    async def handle_thread_section_update(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        """Update an existing thread section via ThreadSectionStore."""
        from backend.conversations.thread_sections import is_builtin_pinned_section_id

        raw_name = params.get("name")
        if not isinstance(raw_name, str) or not raw_name.strip():
            raise JsonRpcError(INVALID_PARAMS, "section name must not be empty")
        name = raw_name.strip()
        raw_sid = params.get("sectionId")
        if not isinstance(raw_sid, str) or not raw_sid.strip():
            raise JsonRpcError(INVALID_PARAMS, "sectionId must not be empty")
        section_id = raw_sid.strip()
        if is_builtin_pinned_section_id(section_id):
            raise JsonRpcError(INVALID_PARAMS, "the built-in pinned section cannot be renamed")
        updates: dict[str, Any] = {}
        if "appearance" in params:
            updates["appearance"] = self._validate_thread_section_appearance(params.get("appearance"))
        try:
            section = await to_thread_cancel_safe(
                lambda: self.repository.thread_sections.update(section_id, name, **updates)
            )
        except (ValueError, KeyError) as exc:
            if str(exc) == "Section not found":
                raise JsonRpcError(INVALID_PARAMS, f"thread section not found: {section_id}") from exc
            raise JsonRpcError(INVALID_PARAMS, str(exc)) from exc
        return {"section": self._serialize_thread_section(section)}

    async def handle_thread_section_delete(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        """Delete a thread section via ThreadSectionStore."""
        from backend.conversations.thread_sections import is_builtin_pinned_section_id

        raw_sid = params.get("sectionId")
        if not isinstance(raw_sid, str) or not raw_sid.strip():
            raise JsonRpcError(INVALID_PARAMS, "sectionId must not be empty")
        section_id = raw_sid.strip()
        if is_builtin_pinned_section_id(section_id):
            raise JsonRpcError(INVALID_PARAMS, "the built-in pinned section cannot be deleted")
        try:
            await to_thread_cancel_safe(self.repository.thread_sections.delete, section_id)
        except (ValueError, KeyError) as exc:
            if str(exc) == "Section not found":
                raise JsonRpcError(INVALID_PARAMS, f"thread section not found: {section_id}") from exc
            raise JsonRpcError(INVALID_PARAMS, str(exc)) from exc
        return {}

    async def handle_thread_section_move(self, params: dict[str, Any], session: JsonRpcSession) -> dict[str, Any]:
        """Move a thread into/between thread sections via ThreadSectionStore."""
        tid = await self._require_existing_thread(params, persisted_for="section moves")
        if "sectionId" not in params:
            raise JsonRpcError(INVALID_PARAMS, "sectionId is required")
        raw_sid = params["sectionId"]
        if raw_sid is None:
            section_id = None
        elif isinstance(raw_sid, str) and raw_sid.strip():
            section_id = raw_sid.strip()
        elif isinstance(raw_sid, str):
            # codex-rs thread_processor.rs:807-812: invalid_request (-32600).
            raise JsonRpcError(INVALID_REQUEST, "sectionId must not be empty")
        else:
            raise JsonRpcError(INVALID_PARAMS, "sectionId must be a non-empty string or null")
        raw_before = params.get("beforeThreadId")
        if raw_before is not None and not isinstance(raw_before, str):
            raise JsonRpcError(INVALID_PARAMS, "beforeThreadId must be a non-empty string")
        # codex-rs thread_processor.rs:813-817: invalid_request (-32600).
        if section_id is None and raw_before is not None:
            raise JsonRpcError(INVALID_REQUEST, "beforeThreadId requires a non-null sectionId")
        if raw_before is not None and not raw_before.strip():
            raise JsonRpcError(INVALID_PARAMS, "beforeThreadId must be a non-empty string")
        before_key = f"thread:{raw_before.strip()}" if isinstance(raw_before, str) and raw_before.strip() else None
        try:
            await to_thread_cancel_safe(
                lambda: self.repository.thread_sections.move_thread(
                    tid,
                    section_id,
                    before_item_key=before_key,
                    append=True,
                )
            )
        except (ValueError, KeyError) as exc:
            raise JsonRpcError(INVALID_PARAMS, str(exc)) from exc
        if hasattr(self, "_broadcast_notification"):
            await self._broadcast_notification(
                "thread/section/changed",
                {"threadId": tid, "sectionId": section_id},
                trigger_session=session,
            )
        return {}

    _MAX_THREAD_ATTACHMENT_TYPE_BYTES = 256
    _MAX_THREAD_ATTACHMENT_IDENTITY_KEY_BYTES = 256
    _MAX_THREAD_ATTACHMENT_PAYLOAD_BYTES = 64 * 1024
    _MAX_THREAD_ATTACHMENT_LIST_PAGE_SIZE = 100
    _MAX_THREAD_ATTACHMENTS_PER_THREAD = 100

    @classmethod
    def _validate_thread_attachment_identity(
        cls,
        attachment_type: str,
        identity_key: str,
    ) -> None:
        if len(attachment_type.encode("utf-8")) > cls._MAX_THREAD_ATTACHMENT_TYPE_BYTES:
            raise JsonRpcError(
                INVALID_PARAMS,
                f"attachmentType must not exceed {cls._MAX_THREAD_ATTACHMENT_TYPE_BYTES} bytes",
            )
        if len(identity_key.encode("utf-8")) > cls._MAX_THREAD_ATTACHMENT_IDENTITY_KEY_BYTES:
            raise JsonRpcError(
                INVALID_PARAMS,
                f"identityKey must not exceed {cls._MAX_THREAD_ATTACHMENT_IDENTITY_KEY_BYTES} bytes",
            )

    @classmethod
    def _validate_thread_attachment_payload(cls, payload: Any) -> None:
        import json

        try:
            encoded = json.dumps(
                payload,
                ensure_ascii=False,
                separators=(",", ":"),
                allow_nan=False,
            ).encode("utf-8")
        except (TypeError, ValueError) as exc:
            raise JsonRpcError(INVALID_PARAMS, f"invalid attachment payload: {exc}") from exc
        if len(encoded) > cls._MAX_THREAD_ATTACHMENT_PAYLOAD_BYTES:
            raise JsonRpcError(
                INVALID_PARAMS,
                f"attachment payload must not exceed {cls._MAX_THREAD_ATTACHMENT_PAYLOAD_BYTES} bytes",
            )

    @staticmethod
    def _format_api_thread_attachment(
        raw: Mapping[str, Any],
        *,
        thread_id: str,
        requested_identity_key: str | None = None,
    ) -> dict[str, Any]:
        import time

        att_type = str(raw.get("attachmentType") or raw.get("attachment_type") or "")
        payload = copy.deepcopy(raw.get("payload"))
        raw_key = str(raw.get("identityKey") or raw.get("identity_key") or "")
        if (
            att_type == "worktree"
            and isinstance(payload, Mapping)
            and isinstance(payload.get("root"), str)
            and payload.get("root")
        ):
            id_key = str(payload["root"])
        else:
            id_key = requested_identity_key or raw_key
        created_raw = raw.get("createdAt")
        if created_raw is None:
            created_raw = raw.get("created_at")
        if created_raw is None:
            ms = raw.get("updatedAtMs")
            created_s = int(ms // 1000) if isinstance(ms, (int, float)) else int(time.time())
        else:
            created_s = int(created_raw)
        return {
            "id": str(raw.get("id") or new_uuid7()),
            "threadId": str(raw.get("threadId") or thread_id),
            "attachmentType": att_type,
            "identityKey": id_key,
            "payload": payload,
            "createdAt": created_s,
        }

    async def handle_thread_attachment_list(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        """List attachments persisted on a thread's unified attachment ledger."""
        from backend.conversations.thread_resources import merged_thread_attachments

        tid = await self._require_existing_thread(params)
        start = _parse_offset_cursor(params.get("cursor"))
        limit = _parse_page_limit(
            params.get("limit"),
            default=50,
            maximum=self._MAX_THREAD_ATTACHMENT_LIST_PAGE_SIZE,
        )
        if self.repository.is_live_ephemeral(tid):
            return {"data": [], "nextCursor": None}
        record = await to_thread_cancel_safe(self.repository.get_conversation, tid)
        items = [
            self._format_api_thread_attachment(item, thread_id=tid)
            for item in merged_thread_attachments(record, thread_id=tid)
        ]
        page, next_cursor = _paginate_slice(items, start=start, limit=limit)
        return {"data": page, "nextCursor": next_cursor}

    async def handle_thread_attachment_add(self, params: dict[str, Any], session: JsonRpcSession) -> dict[str, Any]:
        """Idempotently attach a typed keyed item onto a thread's unified `thread_resources` store."""
        from backend.conversations.thread_resources import merged_thread_attachments, worktree_identity

        tid = await self._require_existing_thread(params)
        attachment_type = _non_empty_str(params.get("attachmentType"), "attachmentType")
        identity_key = _non_empty_str(params.get("identityKey"), "identityKey")
        self._validate_thread_attachment_identity(attachment_type, identity_key)
        if "payload" not in params:
            raise JsonRpcError(INVALID_PARAMS, "payload is required")
        payload = copy.deepcopy(params.get("payload"))
        self._validate_thread_attachment_payload(payload)
        if self.repository.is_live_ephemeral(tid):
            raise JsonRpcError(INVALID_PARAMS, f"thread not found: {tid}")

        def _insert_if_absent() -> tuple[str, dict[str, Any]]:
            storage_key = worktree_identity(identity_key) if attachment_type == "worktree" else identity_key
            rec = self.repository.get_conversation(tid)
            existing = merged_thread_attachments(rec, thread_id=tid)
            for item in existing:
                if (
                    isinstance(item, Mapping)
                    and item.get("attachmentType") == attachment_type
                    and (
                        item.get("identityKey") == identity_key
                        or (
                            attachment_type == "worktree"
                            and worktree_identity(str(item.get("identityKey") or "")) == storage_key
                        )
                    )
                ):
                    return "existing", self._format_api_thread_attachment(item, thread_id=tid)

            if len(existing) >= self._MAX_THREAD_ATTACHMENTS_PER_THREAD:
                raise ValueError(
                    f"thread attachment identity count exceeds {self._MAX_THREAD_ATTACHMENTS_PER_THREAD}"
                )
            result = self.repository.thread_resources.add(tid, attachment_type, storage_key, payload)
            outcome = str(result.get("outcome") or "created")
            raw_att = result.get("attachment") or {}
            formatted = self._format_api_thread_attachment(
                raw_att,
                thread_id=tid,
                requested_identity_key=identity_key,
            )
            return outcome, formatted

        try:
            outcome, attachment = await to_thread_cancel_safe(_insert_if_absent)
        except ValueError as exc:
            raise JsonRpcError(INVALID_PARAMS, str(exc)) from exc
        if outcome == "created" and hasattr(self, "_broadcast_notification"):
            await self._broadcast_notification(
                "thread/attachment/updated",
                {
                    "threadId": tid,
                    "attachmentType": attachment_type,
                    "identityKey": identity_key,
                    "attachmentId": str(attachment["id"]),
                    "operation": "created",
                },
                trigger_session=session,
            )
        return {"outcome": outcome, "attachment": attachment}

    async def handle_thread_attachment_remove(self, params: dict[str, Any], session: JsonRpcSession) -> dict[str, Any]:
        """Remove a typed keyed attachment from a thread and notify connected sessions on change."""
        from backend.conversations.thread_resources import worktree_identity

        tid = await self._require_existing_thread(params)
        attachment_type = _non_empty_str(params.get("attachmentType"), "attachmentType")
        identity_key = _non_empty_str(params.get("identityKey"), "identityKey")
        self._validate_thread_attachment_identity(attachment_type, identity_key)
        if self.repository.is_live_ephemeral(tid):
            raise JsonRpcError(INVALID_PARAMS, f"thread not found: {tid}")

        def _remove() -> dict[str, Any] | None:
            removed: dict[str, Any] | None = None
            ref_key = worktree_identity(identity_key) if attachment_type == "worktree" else identity_key
            ref_removed = self.repository.thread_resources.remove(tid, attachment_type, ref_key)
            if ref_removed is None and ref_key != identity_key:
                ref_removed = self.repository.thread_resources.remove(tid, attachment_type, identity_key)
            if isinstance(ref_removed, Mapping):
                removed = dict(ref_removed)

            # Also clear any legacy snapshot duplicate so removed items never reappear.
            rec = self.repository.get_conversation(tid)
            snap = getattr(rec, "context_snapshot", None) if rec is not None else None
            existing = list(snap.get("app_server_attachments") or []) if isinstance(snap, Mapping) else []
            if existing:
                kept: list[dict[str, Any]] = []
                legacy_removed: dict[str, Any] | None = None
                for item in existing:
                    if (
                        isinstance(item, Mapping)
                        and item.get("attachmentType") == attachment_type
                        and item.get("identityKey") in {identity_key, ref_key}
                    ):
                        if legacy_removed is None:
                            legacy_removed = dict(item)
                    else:
                        kept.append(dict(item))
                if legacy_removed is not None:
                    self.repository.patch_context_snapshot(tid, {"app_server_attachments": kept})
                    if removed is None:
                        removed = legacy_removed
            return removed

        try:
            removed = await to_thread_cancel_safe(_remove)
        except ValueError as exc:
            raise JsonRpcError(INVALID_PARAMS, str(exc)) from exc
        if removed is not None and hasattr(self, "_broadcast_notification"):
            await self._broadcast_notification(
                "thread/attachment/updated",
                {
                    "threadId": tid,
                    "attachmentType": attachment_type,
                    "identityKey": identity_key,
                    "attachmentId": str(removed.get("id") or ""),
                    "operation": "deleted",
                },
                trigger_session=session,
            )
        return {}

    async def handle_thread_attachment_owner_list(
        self, params: dict[str, Any], _session: JsonRpcSession
    ) -> dict[str, Any]:
        """List threads owning a matching (attachmentType, identityKey) attachment without full snapshot scans."""
        from backend.conversations.thread_resources import worktree_identity

        attachment_type = _non_empty_str(params.get("attachmentType"), "attachmentType")
        identity_key = _non_empty_str(params.get("identityKey"), "identityKey")
        self._validate_thread_attachment_identity(attachment_type, identity_key)
        archived_filter = params.get("archived")
        if archived_filter is not None and not isinstance(archived_filter, bool):
            raise JsonRpcError(INVALID_PARAMS, "archived must be a boolean")
        start = _parse_offset_cursor(params.get("cursor"))
        limit = _parse_page_limit(
            params.get("limit"),
            default=50,
            maximum=self._MAX_THREAD_ATTACHMENT_LIST_PAGE_SIZE,
        )

        def _scan() -> list[dict[str, Any]]:
            match_keys = {identity_key}
            if attachment_type == "worktree":
                try:
                    match_keys.add(worktree_identity(identity_key))
                except Exception:
                    pass
            owners: list[dict[str, Any]] = []
            for summary in self.repository.list_conversations(include_attached=True):
                if archived_filter is not None and bool(getattr(summary, "archived", False)) is not archived_filter:
                    continue
                refs = getattr(summary, "resource_references", None) or []
                matched = False
                for ref in refs:
                    if not isinstance(ref, Mapping):
                        continue
                    if ref.get("attachment_type") != attachment_type:
                        continue
                    ref_key = str(ref.get("identity_key") or "")
                    payload = ref.get("payload")
                    payload_root = (
                        str(payload.get("root") or "")
                        if attachment_type == "worktree" and isinstance(payload, Mapping)
                        else ""
                    )
                    if ref_key in match_keys or (payload_root and payload_root in match_keys):
                        matched = True
                        break
                if matched:
                    owners.append(
                        {
                            "threadId": str(summary.id),
                            "archived": bool(getattr(summary, "archived", False)),
                        }
                    )
            owners.sort(key=lambda item: item["threadId"])
            return owners

        all_owners = await to_thread_cancel_safe(_scan)
        page, next_cursor = _paginate_slice(all_owners, start=start, limit=limit)
        return {"data": page, "nextCursor": next_cursor}

    async def handle_rollout_compress(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        """Compress eligible JSONL history files via ConversationRepository.compress_history_file."""
        import time

        raw_tid = params.get("threadId") if isinstance(params, Mapping) else None
        target_tid = str(raw_tid).strip() if isinstance(raw_tid, str) and raw_tid.strip() else None
        raw_cutoff = params.get("cutoffNs") if isinstance(params, Mapping) else None
        if raw_cutoff is not None:
            if isinstance(raw_cutoff, bool) or not isinstance(raw_cutoff, int) or raw_cutoff < 0:
                raise JsonRpcError(INVALID_PARAMS, "cutoffNs must be a non-negative integer")
            cutoff_ns = raw_cutoff
        else:
            cutoff_ns = time.time_ns() + 1

        def _compress_all() -> int:
            compressed = 0
            if target_tid is not None:
                conv_ids = [target_tid]
            else:
                conv_ids = [str(s.id) for s in self.repository.list_conversations()]
            for cid in conv_ids:
                for path in self.repository.history_paths(cid):
                    if path.suffix in {".gz", ".zst"} or not path.is_file():
                        continue
                    try:
                        if self.repository.compress_history_file(path, cutoff_ns=cutoff_ns):
                            compressed += 1
                    except Exception:
                        continue
            return compressed

        compressed_count = await to_thread_cancel_safe(_compress_all)
        return {"compressedCount": compressed_count}

    async def handle_thread_inject_items(self, params: dict[str, Any], session: JsonRpcSession) -> dict[str, Any]:
        """Inject validated Responses API ResponseItem[] into model history & rollout (turn_processor.rs:1030-1059)."""
        from backend.app_server.service import _THREAD_COORDINATOR
        from backend.app_server.turn_bridge import (
            build_restored_context_builder,
            response_item_to_llm_message_and_v2,
            validate_injected_response_item,
            validate_response_item_image_urls,
        )

        tid = await self._require_existing_thread(params)
        direct_record = await to_thread_cancel_safe(self.repository.get_conversation, tid)
        if direct_record is not None:
            # codex-rs turn_processor.rs:1035-1037.
            self._ensure_direct_input_allowed(tid, direct_record)
        raw_items = params.get("items")
        if not isinstance(raw_items, list) or not raw_items:
            raise JsonRpcError(INVALID_REQUEST, "items must not be empty")

        validated_items: list[dict[str, Any]] = []
        try:
            for raw in raw_items:
                validated_items.append(validate_injected_response_item(raw))
            validate_response_item_image_urls(validated_items)
        except ValueError as exc:
            raise JsonRpcError(INVALID_REQUEST, str(exc)) from exc

        turn_id = str(params.get("turnId") or f"turn-inject-{uuid.uuid4().hex[:8]}").strip()
        now_ms = int(time.time() * 1000)

        active = next(
            (
                item
                for (k_tid, _), item in list(self._active_turns.items())
                if k_tid == tid and not item.finalizing and not item.cancel_event.is_set()
            ),
            None,
        )
        if active is None:
            active = next(
                (
                    item
                    for item in _THREAD_COORDINATOR.active_turns_for(self._store_id(), tid)
                    if not item.finalizing and not item.cancel_event.is_set()
                ),
                None,
            )

        def _load_thread_and_config() -> tuple[Any, Path, Any]:
            record = self.repository.get_conversation(tid)
            if record is None:
                raise ValueError(f"Thread not found: {tid}")
            cwd = Path(record.execution_cwd or record.workspace_root or self.default_workspace)
            cfg = load_config(cwd=cwd, resolve_credentials=False)
            return record, cwd, cfg

        try:
            initial_record, initial_cwd, initial_cfg = await to_thread_cancel_safe(_load_thread_and_config)
        except ValueError as exc:
            raise JsonRpcError(INVALID_REQUEST, str(exc)) from exc

        active_cfg = None
        if active is not None:
            active_rc = getattr(active, "run_context", None)
            active_me = getattr(active_rc, "model_execution", None) if active_rc is not None else None
            active_cfg = getattr(active_me, "config", None)
            if active_cfg is None and active.context_builder is not None:
                active_cfg = getattr(active.context_builder, "_context_window_source_config", None)
        effective_cfg = active_cfg or initial_cfg
        retain_client_dev = bool(
            getattr(effective_cfg, "retain_client_developer_messages", False)
            or (
                getattr(effective_cfg, "feature_flags", None) is not None
                and effective_cfg.feature_flags.enabled("retain_client_developer_messages", False)
            )
        )
        converted = [
            response_item_to_llm_message_and_v2(
                item,
                retain_client_developer_messages=retain_client_dev,
            )
            for item in validated_items
        ]

        if active is not None and active.context_builder is not None:
            for llm_msg, _v2_item in converted:
                active.context_builder._history_store.append(
                    copy.deepcopy(llm_msg),
                    raw_content=str(llm_msg.content or ""),
                )

        def _persist_into_model_history() -> list[dict[str, Any]]:
            record = self.repository.get_conversation(tid)
            if record is None:
                raise ValueError(f"Thread not found: {tid}")
            cwd = Path(record.execution_cwd or record.workspace_root or self.default_workspace)
            cfg = initial_cfg if cwd == initial_cwd else load_config(cwd=cwd, resolve_credentials=False)
            builder = build_restored_context_builder(record, llm=None, workspace_root=cwd, config=cfg)
            for llm_msg, _v2_item in converted:
                builder._history_store.append(
                    copy.deepcopy(llm_msg),
                    raw_content=str(llm_msg.content or ""),
                )
            exported = builder.export_snapshot()
            old_snap = getattr(record, "context_snapshot", None)
            if isinstance(old_snap, Mapping):
                for snap_key, snap_val in old_snap.items():
                    if str(snap_key).startswith("app_server_") and snap_key not in exported:
                        exported[snap_key] = copy.deepcopy(snap_val)
            self.repository.save_context_snapshot(tid, exported)

            emitted_v2: list[dict[str, Any]] = []
            for llm_msg, v2_item in converted:
                if v2_item is None:
                    continue
                emitted_v2.append(v2_item)
                transcript_msg: dict[str, Any] = {
                    "id": str(v2_item["id"]),
                    "role": llm_msg.role,
                    "content": str(llm_msg.content or ""),
                    "turn_id": turn_id,
                    "client_authored": bool(llm_msg.client_authored),
                    "created_at_ms": now_ms,
                }
                if llm_msg.role == "assistant":
                    transcript_msg["terminal_status"] = "completed"
                if v2_item.get("type") == "functionCallOutput":
                    transcript_msg["blocks"] = [{"type": "thread_item", "item": copy.deepcopy(v2_item)}]
                self.repository.append_transcript_message(tid, transcript_msg)
            return emitted_v2

        try:
            v2_items = await to_thread_cancel_safe(_persist_into_model_history)
        except ValueError as exc:
            raise JsonRpcError(INVALID_REQUEST, str(exc)) from exc

        for v2_item in v2_items:
            await session.notify("item/started", {"threadId": tid, "turnId": turn_id, "item": v2_item})
            await session.notify("item/completed", {
                "threadId": tid, "turnId": turn_id, "item": v2_item, "contentTokenCount": None,
            })
        return {}

    async def handle_thread_guardian_review(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        """Execute a real, cancellable Guardian review on the final recorded tool call (codex_thread.rs:1000-1015)."""
        from contextlib import AsyncExitStack
        from dataclasses import replace as dataclass_replace
        import hashlib
        import json
        import shlex

        from backend.agent.conversation_query_guard import conversation_query_guards
        from backend.agent.guardian.action import GuardianAction
        from backend.agent.guardian.host import GuardianHostState
        from backend.agent.guardian.runtime import GuardianRuntime
        from backend.agent.guardian.service import GuardianReviewService
        from backend.agent.model_execution import ModelExecutionSnapshot
        from backend.agent.run_context import RunContext
        from backend.app_server.service import _THREAD_COORDINATOR
        from backend.app_server.turn_bridge import (
            build_restored_context_builder,
            build_thread_permission_context,
        )
        from backend.artifact.store import ArtifactStore
        from backend.llm.model_registry import create_session_llm
        from backend.permissions.checker import PermissionChecker
        from backend.permissions.context import ToolExecutionContext
        from backend.sandbox.policy import sandbox_policy_for_permission_context
        from backend.tools.apply_patch_parser import patch_target_paths

        tid = await self._require_existing_thread(params)
        record = await to_thread_cancel_safe(self.repository.get_conversation, tid)
        if record is None:
            raise JsonRpcError(INVALID_PARAMS, f"Thread not found: {tid}")
        # codex-rs turn_processor.rs:190-192.
        self._ensure_direct_input_allowed(tid, record)
        store_id = self._store_id()
        has_active = (
            any(k_tid == tid for (k_tid, _) in list(self._active_turns.keys()))
            or bool(_THREAD_COORDINATOR.active_turns_for(store_id, tid))
            or conversation_query_guards().active_claim(tid) is not None
        )
        if has_active:
            raise JsonRpcError(INVALID_REQUEST, "thread has an active turn")

        cwd = Path(record.execution_cwd or record.workspace_root or self.default_workspace)
        cfg = await to_thread_cancel_safe(load_config, cwd=cwd)
        selection = dict(getattr(record, "model_selection", None) or {})
        llm_updates: dict[str, Any] = {}
        if selection.get("model"):
            llm_updates["model"] = str(selection["model"])
        if selection.get("provider"):
            llm_updates["provider"] = str(selection["provider"])
        if selection.get("reasoning_effort"):
            llm_updates["reasoning_effort"] = str(selection["reasoning_effort"])
        if llm_updates:
            cfg = dataclass_replace(cfg, llm=dataclass_replace(cfg.llm, **llm_updates))

        builder = build_restored_context_builder(record, llm=None, workspace_root=cwd, config=cfg)

        # Extract ordered raw items from model history (Codex recorded_tool_call.rs:46-88).
        raw_history_items: list[dict[str, Any]] = []
        for msg in builder._history:
            p_items = getattr(msg, "provider_items", None)
            if isinstance(p_items, list) and p_items:
                for p_item in p_items:
                    if isinstance(p_item, Mapping):
                        raw_history_items.append(copy.deepcopy(dict(p_item)))
                continue
            t_calls = getattr(msg, "tool_calls", None)
            if isinstance(t_calls, list) and t_calls:
                for tc in t_calls:
                    if isinstance(tc, Mapping):
                        tc_name = str(tc.get("name") or "").strip()
                        tc_id = str(tc.get("id") or "").strip()
                        tc_args = tc.get("arguments")
                    else:
                        tc_name = str(getattr(tc, "name", "") or "").strip()
                        tc_id = str(getattr(tc, "id", "") or "").strip()
                        tc_args = getattr(tc, "arguments", None)
                    if tc_name == "apply_patch" and isinstance(tc_args, Mapping) and isinstance(tc_args.get("patch"), str):
                        raw_history_items.append({
                            "type": "custom_tool_call",
                            "call_id": tc_id,
                            "name": "apply_patch",
                            "input": tc_args["patch"],
                            "status": "completed",
                        })
                    elif tc_name or tc_id:
                        raw_history_items.append({
                            "type": "function_call",
                            "call_id": tc_id,
                            "name": tc_name,
                            "arguments": json.dumps(tc_args or {}, ensure_ascii=False) if isinstance(tc_args, Mapping) else str(tc_args or "{}"),
                            "status": "completed",
                        })
                continue
            raw_history_items.append({
                "type": "message",
                "role": msg.role,
                "content": str(msg.content or ""),
            })

        if not raw_history_items:
            raise JsonRpcError(
                INVALID_REQUEST,
                "expected a completed plaintext exec_command, apply_patch, request_permissions, or MCP call with a nonempty call ID",
            )

        last_item = raw_history_items[-1]
        last_type = str(last_item.get("type") or "").strip()
        call_id = str(last_item.get("call_id") or last_item.get("callId") or "").strip()
        tool_name = str(last_item.get("name") or "").strip()
        item_status = last_item.get("status")
        encrypted = last_item.get("encrypted_function_args")
        is_mcp_tool = tool_name.startswith("mcp__")
        supported_fn = (
            last_type == "function_call"
            and not encrypted
            and bool(call_id)
            and item_status in {None, "", "completed"}
            and (tool_name in {"exec_command", "run_command", "request_permissions", "apply_patch", "write_file", "edit_file"} or is_mcp_tool)
        )
        supported_custom = (
            last_type == "custom_tool_call"
            and bool(call_id)
            and item_status in {None, "", "completed"}
            and tool_name == "apply_patch"
        )
        if not (supported_fn or supported_custom):
            raise JsonRpcError(
                INVALID_REQUEST,
                "expected a completed plaintext exec_command, apply_patch, request_permissions, or MCP call with a nonempty call ID",
            )

        # Reject replaying earlier request_permissions (recorded_tool_call.rs:80-88).
        for earlier in raw_history_items[:-1]:
            if (
                earlier.get("type") == "function_call"
                and str(earlier.get("name") or "").strip() == "request_permissions"
            ):
                raise JsonRpcError(
                    INVALID_REQUEST,
                    "direct review does not support replaying request_permissions",
                )

        def _parse_json_args(raw: Any) -> dict[str, Any]:
            if isinstance(raw, Mapping):
                return copy.deepcopy(dict(raw))
            if isinstance(raw, str) and raw.strip():
                try:
                    loaded = json.loads(raw)
                    if isinstance(loaded, dict):
                        return loaded
                except Exception as exc:
                    raise JsonRpcError(INVALID_REQUEST, f"Invalid tool arguments JSON: {exc}") from exc
            return {}

        permission_checker = PermissionChecker(cfg.permissions, cwd)
        permission_context = build_thread_permission_context(
            record,
            None,
            permission_checker=permission_checker,
            cwd=cwd,
            thread_id=tid,
        )

        # Build canonical GuardianAction payload without executing the tool or granting permissions.
        review_turn_id = f"guardian_review_{uuid.uuid4().hex[:12]}"
        if tool_name == "request_permissions":
            if permission_context.approval_policy == "never":
                return {"callId": call_id, "assessment": None}
            if isinstance(permission_context.approval_policy, Mapping):
                if permission_context.approval_policy.get("request_permissions") is False:
                    return {"callId": call_id, "assessment": None}
            args = _parse_json_args(last_item.get("arguments"))
            action_payload: dict[str, Any] = {
                "tool": "request_permissions",
                "turn_id": review_turn_id,
                "permissions": args.get("permissions") if isinstance(args.get("permissions"), Mapping) else {},
            }
            if args.get("reason") is not None:
                action_payload["reason"] = str(args["reason"])
        elif tool_name in {"exec_command", "run_command"}:
            args = _parse_json_args(last_item.get("arguments"))
            raw_cmd = args.get("cmd") if "cmd" in args else args.get("command")
            if isinstance(raw_cmd, list):
                argv = [str(part) for part in raw_cmd]
            elif isinstance(raw_cmd, str) and raw_cmd.strip():
                argv = shlex.split(raw_cmd)
            else:
                raise JsonRpcError(INVALID_REQUEST, "exec_command requires a non-empty command")
            cmd_cwd = str(args.get("workdir") or args.get("cwd") or cwd)
            action_payload = {
                "tool": "exec_command",
                "command": argv,
                "cwd": cmd_cwd,
                "sandbox_permissions": str(args.get("sandbox_permissions") or "use_default"),
                "tty": bool(args.get("tty", False)),
            }
            if args.get("justification") is not None:
                action_payload["justification"] = str(args["justification"])
        elif tool_name == "apply_patch":
            patch_text = str(last_item.get("input") or "")
            if not patch_text:
                args = _parse_json_args(last_item.get("arguments"))
                patch_text = str(args.get("patch") or args.get("input") or "")
            if not patch_text.strip():
                raise JsonRpcError(INVALID_REQUEST, "apply_patch requires non-empty patch content")
            files = [
                str(Path(p) if Path(p).is_absolute() else cwd / p)
                for p in patch_target_paths(patch_text)
            ]
            action_payload = {
                "tool": "apply_patch",
                "cwd": str(cwd),
                "files": files,
                "patch": patch_text,
            }
        elif tool_name in {"write_file", "edit_file"}:
            args = _parse_json_args(last_item.get("arguments"))
            raw_target = str(args.get("file_path") or args.get("path") or "").strip()
            target_path = Path(raw_target).expanduser() if raw_target else cwd
            resolved_target = str(target_path if target_path.is_absolute() else cwd / target_path)
            patch_body = (
                f"*** Write File: {raw_target}\n{args.get('content', '')}"
                if tool_name == "write_file"
                else f"*** Edit File: {raw_target}\n-{args.get('old_string', '')}\n+{args.get('new_string', '')}"
            )
            action_payload = {
                "tool": "apply_patch",
                "cwd": str(cwd),
                "files": [resolved_target],
                "patch": patch_body,
            }
        else:
            # MCP tool call (mcp__<server>__<tool>)
            args = _parse_json_args(last_item.get("arguments"))
            parts = tool_name.split("__", 2)
            server_name = parts[1] if len(parts) >= 3 else "mcp"
            leaf_name = parts[2] if len(parts) >= 3 else tool_name
            action_payload = {
                "tool": "mcp_tool_call",
                "server": server_name,
                "tool_name": leaf_name,
                "arguments": args,
            }

        canonical_digest = hashlib.sha256(
            json.dumps(action_payload, sort_keys=True, separators=(",", ":")).encode("utf-8")
        ).hexdigest()
        policy_identity = f"direct_review:{tool_name}"
        action = GuardianAction.freeze(
            action_payload,
            call_id=call_id,
            turn_id=review_turn_id,
            request_digest=canonical_digest,
            policy_identity=policy_identity,
            environment_id=None,
        )

        cancel_event = asyncio.Event()
        async with AsyncExitStack() as scope:
            artifacts = ArtifactStore()
            scope.callback(artifacts.shutdown)
            owned_adapter = None
            adapter = self.llm_factory(cfg) if callable(self.llm_factory) else None
            if adapter is None:
                adapter = await to_thread_cancel_safe(
                    create_session_llm,
                    cfg,
                    provider_override=cfg.llm.provider,
                    model_override=cfg.llm.model,
                    model_runtime=getattr(self, "model_runtime", None),
                )
                owned_adapter = adapter
                if callable(getattr(owned_adapter, "aclose", None)):
                    scope.push_async_callback(owned_adapter.aclose)

            model_exec = ModelExecutionSnapshot.capture(cfg, adapter)
            if model_exec.model_runtime is None and getattr(self, "model_runtime", None) is not None:
                model_exec = dataclass_replace(
                    model_exec,
                    model_runtime=self.model_runtime,
                    model_info=model_exec.model_info or self.model_runtime.get_model(model_exec.provider, model_exec.model),
                )

            host_state = GuardianHostState(tid)
            host_state.bind(builder)

            def _runtime_factory(**kw: Any) -> GuardianRuntime:
                if callable(self.llm_factory):
                    return GuardianRuntime(**kw, llm_factory=lambda c, **_unused: self.llm_factory(c))
                return GuardianRuntime(**kw)

            review_service = GuardianReviewService(
                host_state.snapshot,
                runtime_factory=_runtime_factory,
                review_ledger_source=lambda: host_state.evidence.review_ledger,
            )
            scope.push_async_callback(review_service.aclose)

            sandbox_policy = sandbox_policy_for_permission_context(
                cwd,
                permission_context,
                config_stack=cfg.config_layer_stack,
            )
            review_run_ctx = RunContext(
                cancel_event=cancel_event,
                model_execution=model_exec,
                active_model_execution=model_exec,
                conversation_repository=self.repository,
            )
            tool_ctx = ToolExecutionContext(
                permission=permission_context,
                workspace_root=cwd,
                conversation_id=tid,
                turn_id=review_turn_id,
                tool_call_id=call_id,
                authorization_digest=canonical_digest,
                authorization_policy_identity=policy_identity,
                environment_id=None,
                sandbox_policy=sandbox_policy,
                artifact_store=artifacts,
                llm=adapter,
                model_execution=model_exec,
                run_context=review_run_ctx,
                cancel_event=cancel_event,
                metadata={"conversation_id": tid, "turn_id": review_turn_id},
            )
            try:
                receipt = await review_service.decide(
                    action,
                    tool_ctx,
                    required=True,
                    strict_auto_review=True,
                    require_synchronous_review=True,
                )
            except asyncio.CancelledError:
                cancel_event.set()
                raise

        if receipt is None:
            return {"callId": call_id, "assessment": None}
        if receipt.assessment is not None:
            return {
                "callId": call_id,
                "assessment": {
                    "outcome": receipt.assessment.outcome,
                    "riskLevel": receipt.assessment.risk_level,
                    "userAuthorization": receipt.assessment.user_authorization,
                    "rationale": receipt.assessment.rationale,
                },
            }
        if receipt.status == "approved":
            return {"callId": call_id, "assessment": None}
        if receipt.status == "aborted":
            raise JsonRpcError(INVALID_REQUEST, receipt.rationale or "guardian review cancelled")
        raise JsonRpcError(INTERNAL_ERROR, receipt.rationale or "guardian review failed")

    async def handle_thread_approve_guardian_denied_action(
        self, params: dict[str, Any], _session: JsonRpcSession
    ) -> dict[str, Any]:
        """Record explicit user override approval for an owned guardian-denied action."""
        from backend.agent.context import ContextBuilder, clone_context_builder
        from backend.agent.guardian.manual_approval import (
            ManualApprovalReceipt,
            parse_manual_approval_command,
            require_owned_denial,
        )
        from backend.conversations.repository import ConversationWriteConflict

        tid = await self._require_existing_thread(params)
        raw_event = params.get("event")
        if not isinstance(raw_event, Mapping) or not raw_event:
            raise JsonRpcError(INVALID_PARAMS, "event must be a non-empty object")
        normalized_event = dict(raw_event)
        for camel, snake in (
            ("reviewId", "id"),
            ("turnId", "turn_id"),
            ("targetItemId", "target_item_id"),
            ("startedAtMs", "started_at_ms"),
            ("completedAtMs", "completed_at_ms"),
            ("decisionSource", "decision_source"),
            ("riskLevel", "risk_level"),
            ("userAuthorization", "user_authorization"),
        ):
            if camel in normalized_event and snake not in normalized_event:
                normalized_event[snake] = normalized_event[camel]
        if isinstance(normalized_event.get("review"), Mapping):
            rev = normalized_event["review"]
            if "status" not in normalized_event and rev.get("status") is not None:
                normalized_event["status"] = str(rev["status"]).strip().lower()
        if isinstance(normalized_event.get("action"), Mapping):
            normalized_event["action"] = _normalize_guardian_action_to_core(normalized_event["action"])
        try:
            _, event = parse_manual_approval_command({"threadId": tid, "event": normalized_event})
        except ValueError as exc:
            raise JsonRpcError(INVALID_PARAMS, str(exc)) from exc
        direct_record = await to_thread_cancel_safe(self.repository.get_conversation, tid)
        if direct_record is None:
            raise JsonRpcError(INVALID_PARAMS, f"Thread not found: {tid}")
        # codex-rs thread_processor.rs:2739-2740.
        self._ensure_direct_input_allowed(tid, direct_record)

        def _commit_manual_approval() -> ManualApprovalReceipt:
            current = self.repository.get_conversation(tid)
            if current is None:
                raise LookupError(f"Thread not found: {tid}")
            persisted_builder = ContextBuilder(
                conversation_id=tid,
                workspace_root=current.execution_cwd or current.worktree_path or current.workspace_root or None,
            )
            persisted_builder.load_snapshot(dict(current.context_snapshot or {}))
            persisted_evidence = persisted_builder.guardian_evidence
            review_id = str(event.get("id") or "")
            if review_id not in persisted_evidence.review_ledger:
                raise LookupError(f"Guardian denial not found in review ledger: {review_id}")
            record = persisted_evidence.review_ledger[review_id]
            require_owned_denial(event, record, tid)
            if record["assessment"]["status"] != "denied":
                raise ValueError("Only a denied automatic review can be manually approved")
            if record["history_reset_version"] != persisted_evidence.history_reset_version:
                raise ValueError("This declined action belongs to history that has been replaced")
            receipt = ManualApprovalReceipt.from_denial(record)
            if not record.get("manually_approved", False):
                candidate = clone_context_builder(persisted_builder)
                candidate.append_guardian_approval(receipt)
                candidate.guardian_evidence.review_ledger[receipt.review_id]["manually_approved"] = True
                saved_snapshot = candidate.export_snapshot()
                existing_snap = current.context_snapshot if isinstance(current.context_snapshot, Mapping) else {}
                for k, v in existing_snap.items():
                    if str(k).startswith("app_server_") and k not in saved_snapshot:
                        saved_snapshot[k] = copy.deepcopy(v)
                committed = self.repository.commit_turn_projection(
                    tid,
                    assistant_message=None,
                    context_snapshot=saved_snapshot,
                    expected_revision=current.revision,
                )
                if committed is None:
                    raise LookupError(f"Thread disappeared before approval was saved: {tid}")
            return receipt

        try:
            receipt = await to_thread_cancel_safe(_commit_manual_approval)
        except (KeyError, ValueError, LookupError) as exc:
            raise JsonRpcError(INVALID_PARAMS, str(exc)) from exc
        except ConversationWriteConflict as exc:
            raise JsonRpcError(INTERNAL_ERROR, str(exc)) from exc

        rt = self._thread_runtimes.get((self._store_id(), tid))
        warm_host = getattr(rt, "guardian_host", None) if rt is not None else None
        if warm_host is not None and receipt.review_id in warm_host.evidence.review_ledger:
            try:
                if getattr(warm_host, "builder", None) is not None:
                    warm_host.commit_manual_approval(receipt)
                else:
                    warm_host.evidence.review_ledger[receipt.review_id]["manually_approved"] = True
            except Exception:
                pass
        return {}

    async def handle_mcp_server_event_stream_start(
        self, params: dict[str, Any], session: JsonRpcSession
    ) -> dict[str, Any]:
        """Start a managed MCP event stream via McpEventStreamManager (Codex parity)."""
        import time
        from backend.app_server.protocol import overloaded_error
        from backend.mcp.event_stream import (
            ACTIVATION_TIMEOUT_SECONDS,
            MAX_EVENT_STREAMS_PER_CONNECTION,
            McpEventStreamOpener,
            create_client_event_stream_opener,
        )

        tid = await self._require_existing_thread(params)
        server = _non_empty_str(params.get("server"), "server")
        name = _non_empty_str(params.get("name"), "name")
        raw_sub = params.get("subscriptionId")
        sub_id = (
            str(raw_sub).strip()
            if isinstance(raw_sub, str) and raw_sub.strip()
            else f"mcpsub_{uuid.uuid4().hex[:12]}"
        )
        manager = self._mcp_event_stream_manager
        if manager.has_subscription(sub_id) or sub_id in self._mcp_event_streams:
            raise JsonRpcError(
                INVALID_REQUEST,
                f"MCP event subscription '{sub_id}' already exists",
            )
        owner_tag = id(session)
        if manager.active_count_for_owner(owner_tag) >= MAX_EVENT_STREAMS_PER_CONNECTION:
            raise overloaded_error(
                f"MCP event subscription limit of {MAX_EVENT_STREAMS_PER_CONNECTION} reached"
            )
        args = params.get("arguments")
        meta = params.get("_meta") if "_meta" in params else params.get("meta")
        if meta is not None and not isinstance(meta, Mapping):
            raise JsonRpcError(INVALID_PARAMS, "_meta must be an object")
        request_meta = copy.deepcopy(dict(meta)) if isinstance(meta, Mapping) else None

        opener: McpEventStreamOpener | None = None
        custom_opener_factory = getattr(self, "_mcp_event_stream_opener_factory", None)
        if callable(custom_opener_factory):
            opener = custom_opener_factory(server, tid, sub_id)
        if opener is None:
            client = (
                self.mcp_manager.get_client(server)
                if self.mcp_manager is not None and hasattr(self.mcp_manager, "get_client")
                else None
            )
            if client is None:
                raise JsonRpcError(INVALID_PARAMS, f"MCP server is not connected: {server}")
            opener = create_client_event_stream_opener(client, server_name=server)

        self._subscribe_thread(tid, session)
        self._ensure_mcp_event_stream_dispatcher()
        self._mcp_event_streams[sub_id] = {
            "subscriptionId": sub_id,
            "threadId": tid,
            "server": server,
            "name": name,
            "arguments": copy.deepcopy(args),
            "_meta": request_meta,
            "startedAtMs": int(time.time() * 1000),
            "_session": session,
            "_active": False,
        }
        timeout = float(
            getattr(self, "_mcp_event_stream_activation_timeout", ACTIVATION_TIMEOUT_SECONDS)
        )
        try:
            stream_attempt_id = await manager.start(
                tid,
                sub_id,
                opener,
                name,
                args,
                request_meta,
                activation_timeout=timeout,
                server_name=server,
                owner_tag=owner_tag,
            )
            if sub_id in self._mcp_event_streams:
                self._mcp_event_streams[sub_id]["streamAttemptId"] = stream_attempt_id
                self._mcp_event_streams[sub_id]["_active"] = True
        except TimeoutError as exc:
            self._mcp_event_streams.pop(sub_id, None)
            await manager.cancel(tid, sub_id)
            raise JsonRpcError(INTERNAL_ERROR, "MCP event stream startup timed out") from exc
        except Exception as exc:
            self._mcp_event_streams.pop(sub_id, None)
            await manager.cancel(tid, sub_id)
            raise JsonRpcError(
                INTERNAL_ERROR,
                f"failed to start MCP event stream for '{server}': {exc}",
            ) from exc
        return {}

    async def handle_mcp_server_event_stream_stop(
        self, params: dict[str, Any], _session: JsonRpcSession
    ) -> dict[str, Any]:
        """Stop an active MCP server event stream subscription immediately."""
        sub_id = _non_empty_str(params.get("subscriptionId"), "subscriptionId")
        self._mcp_event_streams.pop(sub_id, None)
        await self._mcp_event_stream_manager.cancel_by_subscription_id(sub_id)
        return {}

    async def handle_thread_prediction_request(
        self, params: dict[str, Any], _session: JsonRpcSession
    ) -> dict[str, Any]:
        """Look up or return structured unavailability for cached turn predictions."""
        tid = await self._require_existing_thread(params)
        source_turn_id = _non_empty_str(params.get("sourceTurnId"), "sourceTurnId")
        record = await to_thread_cancel_safe(self.repository.get_conversation, tid)
        snap = getattr(record, "context_snapshot", None) if record is not None else None
        cached = (
            snap.get("thread_predictions", {}).get(source_turn_id)
            if isinstance(snap, Mapping) and isinstance(snap.get("thread_predictions"), Mapping)
            else None
        )
        result = (
            copy.deepcopy(dict(cached))
            if isinstance(cached, Mapping)
            else {"status": "unavailable", "text": None}
        )
        return {"threadId": tid, "sourceTurnId": source_turn_id, "result": result}

    async def handle_thread_sample(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        """Execute one inherited ephemeral side-sample reusing backend.agent.thread_sample (thread_sample.rs parity)."""
        from contextlib import AsyncExitStack
        from dataclasses import replace as dataclass_replace
        from tempfile import TemporaryDirectory

        from backend.agent.conversation_query_guard import conversation_query_guards
        from backend.agent.loop_session import AgentLoopSessionContext
        from backend.agent.model_execution import ModelExecutionSnapshot
        from backend.agent.query_engine import AgentSession, QuerySubmission
        from backend.agent.run_context import RunContext
        from backend.agent.runtime import AgentRuntime
        from backend.agent.state import AgentState
        from backend.agent.thread_sample import (
            SAMPLE_TIMEOUT,
            SampleCapture,
            SampleError,
            SampleParams,
            sample_turn,
        )
        from backend.agent.turn_input import user_input_origin_from_trigger
        from backend.app_server.service import _THREAD_COORDINATOR
        from backend.app_server.turn_bridge import (
            build_restored_context_builder,
            build_thread_permission_context,
        )
        from backend.artifact.store import ArtifactStore
        from backend.llm.model_metadata import source_guardian_model_metadata
        from backend.llm.model_registry import create_session_llm
        from backend.llm.model_selection import apply_model_thinking_level, config_with_model_budget
        from backend.permissions.checker import PermissionChecker
        from backend.services.tool_registry_factory import build_tool_registry

        try:
            sample_params = SampleParams.from_wire(params)
        except SampleError as exc:
            raise JsonRpcError(INVALID_REQUEST if exc.code == "invalid_request" else INTERNAL_ERROR, str(exc)) from exc

        tid = sample_params.thread_id
        record = await to_thread_cancel_safe(self.repository.get_conversation, tid)
        if record is None or getattr(record, "archived", False):
            raise JsonRpcError(INVALID_REQUEST, "sample source must be an existing, unarchived thread")
        if bool(getattr(record, "ephemeral", False)):
            raise JsonRpcError(INVALID_REQUEST, "sample source must be a persistent root thread")
        conv_type = str(getattr(record, "conversation_type", "main") or "main").strip().lower()
        thread_source = str(getattr(record, "thread_source", "") or "").strip().lower()
        if conv_type != "main" or thread_source == "subagent":
            raise JsonRpcError(INVALID_REQUEST, "sample source must be a persistent root thread")

        store_id = self._store_id()
        is_busy = (
            any(k_tid == tid for (k_tid, _) in list(self._active_turns.keys()))
            or bool(_THREAD_COORDINATOR.active_turns_for(store_id, tid))
            or conversation_query_guards().active_claim(tid) is not None
        )
        if is_busy:
            raise JsonRpcError(INVALID_REQUEST, "sample source must be idle")
        await self._ensure_api_turn_allowed(tid, _session)

        transcript = list(getattr(record, "transcript", []) or [])
        last_turn_row = next(
            (row for row in reversed(transcript) if isinstance(row, Mapping) and row.get("role") in {"assistant", "user"}),
            None,
        )
        last_terminal = (
            str(last_turn_row.get("terminal_status") or last_turn_row.get("turn_status") or "").strip().lower()
            if isinstance(last_turn_row, Mapping)
            else ""
        )
        last_turn_id = (
            str(last_turn_row.get("turn_id") or last_turn_row.get("id") or "").strip()
            if isinstance(last_turn_row, Mapping)
            else ""
        )
        if (
            not isinstance(last_turn_row, Mapping)
            or last_turn_row.get("role") != "assistant"
            or last_turn_id != sample_params.expected_turn_id
            or last_terminal not in {"completed", "failed", "cancelled", "interrupted", "partial"}
        ):
            raise JsonRpcError(INVALID_REQUEST, "sample source turn must be the latest finished turn")

        def _history_fingerprint(rec: Any) -> tuple[Any, Any]:
            snap = getattr(rec, "context_snapshot", None)
            history = copy.deepcopy(snap.get("history")) if isinstance(snap, Mapping) else None
            return getattr(rec, "content_revision", None), history

        before_fingerprint = _history_fingerprint(record)

        rpc_req_id = current_request_id()
        raw_req_id = rpc_req_id if rpc_req_id is not None else params.get("requestId")
        if raw_req_id is None:
            raw_req_id = f"sample_{uuid.uuid4().hex[:12]}"
        if type(raw_req_id) not in {str, int}:
            raise JsonRpcError(INVALID_REQUEST, "sample requestId must be a string or integer")
        if type(raw_req_id) is int and not -(2 ** 63) <= raw_req_id < 2 ** 63:
            raise JsonRpcError(INVALID_REQUEST, "sample integer requestId must fit a signed 64-bit integer")
        req_key = f"{type(raw_req_id).__name__}:{raw_req_id}"
        cancel_map = getattr(self, "_sample_cancels", None)
        if cancel_map is None:
            cancel_map = {}
            self._sample_cancels = cancel_map
        if req_key in cancel_map or req_key in self._sample_tasks:
            raise JsonRpcError(INVALID_REQUEST, "sample requestId is already in use")

        cwd = Path(record.execution_cwd or record.workspace_root or self.default_workspace)
        cfg = await to_thread_cancel_safe(load_config, cwd=cwd)
        selection = dict(getattr(record, "model_selection", None) or {})
        provider = str(selection.get("provider") or cfg.llm.provider)
        model = str(selection.get("model") or cfg.llm.model)
        model_runtime = getattr(self, "model_runtime", None)
        definition = model_runtime.get_model(provider, model) if model_runtime is not None else None
        model_info = definition.extra if definition is not None else source_guardian_model_metadata(model)
        effort = selection.get("reasoning_effort", cfg.llm.reasoning_effort)
        if sample_params.effort is not None:
            effort = "off" if sample_params.effort == "none" else sample_params.effort
        cfg = dataclass_replace(
            cfg,
            llm=dataclass_replace(cfg.llm, provider=provider, model=model, reasoning_effort=effort),
        )
        cfg = config_with_model_budget(cfg, model_runtime=model_runtime, provider=provider, model=model)

        cancel_event = asyncio.Event()
        deadline = asyncio.get_running_loop().time() + SAMPLE_TIMEOUT
        sample_id = f"sample-{uuid.uuid4().hex}"
        interrupt_on_cancel = bool(params.get("interruptOnCancel", True))

        async def _execute_sample() -> dict[str, Any]:
            capture = SampleCapture()
            run = RunContext(
                session_source="thread_sample",
                response_capture=capture,
                cancel_event=asyncio.Event(),
                responses_session_id=sample_id,
                cost_session_id=sample_id,
                mcp_owner_session_id=sample_id,
                mcp_manager=None if sample_params.disable_mcp else getattr(self, "mcp_manager", None),
                requires_explicit_workspace=True,
            )
            async with AsyncExitStack() as scope:
                temp_dir = scope.enter_context(TemporaryDirectory(prefix="minicode-app-sample-"))
                temp_root = Path(temp_dir)
                runtime = await to_thread_cancel_safe(
                    AgentRuntime,
                    metrics_file=temp_root / "metrics.jsonl",
                    swarm_store_dir=temp_root / "swarm",
                    runtime_instance_id=sample_id,
                )
                scope.push_async_callback(runtime.aclose)
                artifacts = ArtifactStore(storage_dir=temp_root / "artifacts")
                scope.push_async_callback(artifacts.aclose)
                adapter = self.llm_factory(cfg) if callable(self.llm_factory) else None
                owned_adapter = False
                if adapter is None:
                    adapter = await to_thread_cancel_safe(
                        create_session_llm,
                        cfg,
                        provider_override=cfg.llm.provider,
                        model_override=cfg.llm.model,
                        model_runtime=model_runtime,
                    )
                    owned_adapter = True
                if owned_adapter and callable(getattr(adapter, "aclose", None)):
                    scope.push_async_callback(adapter.aclose)
                applied_effort = apply_model_thinking_level(adapter, definition, cfg.llm.reasoning_effort)
                run.model_execution = ModelExecutionSnapshot(
                    config=cfg,
                    llm=adapter,
                    provider=cfg.llm.provider,
                    model=cfg.llm.model,
                    thinking_level=applied_effort,
                    model_runtime=model_runtime,
                    model_info=definition,
                )
                run.agent_runtime = runtime

                builder = build_restored_context_builder(
                    record,
                    llm=adapter,
                    workspace_root=cwd,
                    config=cfg,
                )
                builder.auto_compaction_disabled = True
                if sample_params.disable_mcp:
                    run.mcp_servers_disabled = True

                tool_registry = build_tool_registry(
                    artifacts,
                    workspace_root=cwd,
                    config=cfg,
                    llm_provider=adapter,
                    mcp_manager=None if sample_params.disable_mcp else getattr(self, "mcp_manager", None),
                )
                permission_checker = PermissionChecker(cfg.permissions, cwd)
                permission_context = build_thread_permission_context(
                    record,
                    None,
                    permission_checker=permission_checker,
                    cwd=cwd,
                    thread_id=sample_id,
                )
                agent = AgentSession(
                    llm=adapter,
                    tool_registry=tool_registry,
                    artifact_store=artifacts,
                    permission_checker=permission_checker,
                    agent_settings=cfg.agent,
                    token_budget=cfg.token_budget,
                    context_builder=builder,
                    approval_handler=capture.reject_interaction,
                )
                scope.push_async_callback(agent.aclose)
                from backend.mcp.client import sample_interaction_handler

                interaction_token = sample_interaction_handler.set(capture.reject_interaction)
                scope.callback(sample_interaction_handler.reset, interaction_token)
                metadata: dict[str, Any] = {
                    "conversation_id": sample_id,
                    "query_source": "thread_sample",
                    "agent_mode": str(getattr(record, "agent_mode", "build") or "build"),
                    "input_origin": user_input_origin_from_trigger(sample_params.turn_trigger),
                    "interrupt_on_cancel": interrupt_on_cancel,
                    "_source_responses_metadata": {
                        **(sample_params.responsesapi_client_metadata or {}),
                        "thread_source": sample_params.thread_source,
                        **(
                            {"turn_trigger": sample_params.turn_trigger}
                            if sample_params.turn_trigger is not None
                            else {}
                        ),
                    },
                }
                # The account can change during sample setup without changing
                # the source history fingerprint.
                await self._ensure_api_turn_allowed(tid, _session)
                if cancel_event.is_set() or asyncio.get_running_loop().time() >= deadline:
                    raise SampleError("sample canceled" if cancel_event.is_set() else "sample timed out")
                result = await sample_turn(
                    QuerySubmission(
                        user_message=sample_params.prompt,
                        session=agent,
                        state=AgentState(
                            user_message=sample_params.prompt,
                            conversation_id=sample_id,
                            workspace_root=cwd,
                        ),
                        runtime=AgentLoopSessionContext(
                            run_context=run,
                            metadata=metadata,
                            session_id=sample_id,
                            workspace_root=cwd,
                            permission_context=permission_context,
                            cancel_event=run.cancel_event,
                            emit_event=capture.observe,
                        ),
                    ),
                    cancel=cancel_event,
                    deadline=deadline,
                )
            current_rec = await to_thread_cancel_safe(self.repository.get_conversation, tid)
            await self._ensure_api_turn_allowed(tid, _session)
            still_busy = (
                any(k_tid == tid for (k_tid, _) in list(self._active_turns.keys()))
                or bool(_THREAD_COORDINATOR.active_turns_for(store_id, tid))
                or conversation_query_guards().active_claim(tid) is not None
            )
            if current_rec is None or still_busy or _history_fingerprint(current_rec) != before_fingerprint:
                raise SampleError("sample source changed", invalid_request=True)
            return {
                "sourceTurnId": sample_params.expected_turn_id,
                "responseId": result.get("responseId"),
                "text": result.get("text"),
                "inputTokens": result.get("inputTokens"),
                "cachedInputTokens": result.get("cachedInputTokens") or 0,
                "outputTokens": result.get("outputTokens"),
            }

        task = asyncio.create_task(_execute_sample(), name=f"app-thread-sample-{req_key}")
        self._sample_tasks[req_key] = task
        cancel_map[req_key] = cancel_event
        try:
            return await task
        except SampleError as exc:
            raise JsonRpcError(
                INVALID_REQUEST if exc.code == "invalid_request" else INTERNAL_ERROR,
                str(exc),
            ) from exc
        except asyncio.CancelledError:
            cancel_event.set()
            raise
        finally:
            self._sample_tasks.pop(req_key, None)
            cancel_map.pop(req_key, None)

    async def handle_thread_sample_cancel(self, params: dict[str, Any], _session: JsonRpcSession) -> dict[str, Any]:
        """Cancel an in-flight thread/sample task by JSON-RPC requestId and return {}."""
        raw_id = params.get("requestId")
        if type(raw_id) not in {str, int}:
            raise JsonRpcError(INVALID_PARAMS, "requestId must be a string or integer")
        if isinstance(raw_id, str) and not raw_id.strip():
            raise JsonRpcError(INVALID_PARAMS, "requestId is required")
        if type(raw_id) is int and not -(2 ** 63) <= raw_id < 2 ** 63:
            raise JsonRpcError(INVALID_PARAMS, "requestId must fit a signed 64-bit integer")

        exact_key = f"{type(raw_id).__name__}:{raw_id}"
        cancel_map = getattr(self, "_sample_cancels", None) or {}
        ev = cancel_map.get(exact_key)
        if ev is not None:
            ev.set()
        task = self._sample_tasks.get(exact_key)
        if task is not None and not task.done() and ev is None:
            task.cancel()
        return {}

    async def handle_feedback_save(
        self,
        params: dict[str, Any],
        _session: JsonRpcSession,
    ) -> dict[str, Any]:
        """Save a bounded, secret-redacted local diagnostic feedback ZIP archive.

        Aligns 1:1 with Codex `codex-rs/app-server/src/request_processors/feedback_processor.rs`:
        - Validates `savePath` as an absolute host path and rejects existing files (noclobber).
        - Enforces 3-way concurrency cap (OVERLOADED_ERROR_CODE when saturated).
        - Bundles redacted report, 4 MiB ring log buffer, connectivity diagnostics,
          Guardian auto-review failures, Doctor JSON report (+ low-cardinality tags),
          thread subtree rollout (when threadId supplied), and optional extraLogFiles.
        """
        from backend.services.doctor_service import generate_doctor_feedback_report
        from backend.services.feedback_archive import (
            CONNECTIVITY_ATTACHMENT_FILENAME,
            LOGS_ATTACHMENT_FILENAME,
            FeedbackAttachment,
            collect_connectivity_diagnostics,
            compute_feedback_prompt_hash,
            guardian_review_failures,
            save_feedback_archive,
            snapshot_ring_logs,
        )

        if not isinstance(params, Mapping):
            raise JsonRpcError(INVALID_PARAMS, "feedback/save params must be an object")

        raw_save_path = params.get("savePath")
        if not isinstance(raw_save_path, str):
            raise JsonRpcError(INVALID_PARAMS, "savePath must be a string")
        if not raw_save_path.strip():
            raise JsonRpcError(INVALID_REQUEST, "feedback savePath must be an absolute host path")
        save_path = Path(raw_save_path.strip())
        if not save_path.is_absolute():
            raise JsonRpcError(INVALID_REQUEST, "feedback savePath must be an absolute host path")
        if save_path.exists():
            raise JsonRpcError(INVALID_REQUEST, f"feedback savePath already exists: {save_path}")

        raw_thread_id = params.get("threadId")
        if raw_thread_id is not None:
            if not isinstance(raw_thread_id, str):
                raise JsonRpcError(INVALID_PARAMS, "threadId must be a string")
            if not raw_thread_id.strip():
                raise JsonRpcError(INVALID_REQUEST, "invalid thread id: threadId must not be empty")
            thread_id = raw_thread_id.strip()
        else:
            thread_id = None

        raw_include_logs = params.get("includeLogs", True)
        if not isinstance(raw_include_logs, bool):
            raise JsonRpcError(INVALID_PARAMS, "includeLogs must be a boolean")
        include_logs = raw_include_logs

        raw_tags = params.get("tags")
        if raw_tags is not None and not isinstance(raw_tags, Mapping):
            raise JsonRpcError(INVALID_PARAMS, "tags must be an object")

        raw_extra_param = params.get("extraLogFiles")
        if raw_extra_param is not None and not isinstance(raw_extra_param, list):
            raise JsonRpcError(INVALID_PARAMS, "extraLogFiles must be an array")

        max_concurrent = 3
        inflight = int(getattr(self, "_feedback_save_inflight", 0) or 0)
        if inflight >= max_concurrent:
            raise JsonRpcError(
                OVERLOADED_ERROR_CODE,
                "Three feedback uploads are already in progress; try again after one finishes",
            )
        self._feedback_save_inflight = inflight + 1
        try:
            classification = str(params.get("classification") or "other").strip() or "other"
            raw_reason = params.get("reason")
            reason = str(raw_reason).strip() if isinstance(raw_reason, str) and raw_reason.strip() else None
            tags: dict[str, str] = {}
            if isinstance(raw_tags, Mapping):
                for key, val in raw_tags.items():
                    clean_k = str(key or "").strip()
                    if clean_k and val is not None:
                        tags[clean_k] = str(val)
            # codex-rs feedback_processor.rs:412-415 strips reserved client-supplied prompt tags.
            tags.pop("prompt_hash", None)
            tags.pop("prompt_version", None)

            attachments: list[FeedbackAttachment | Path] = []
            workspace_root: Path | None = None
            subtree_thread_ids: list[str] = [thread_id] if thread_id else []

            repo = getattr(self, "repository", None)
            if thread_id and repo is not None:
                try:
                    conv = await to_thread_cancel_safe(repo.get_conversation, thread_id)
                except Exception:
                    conv = None
                if conv is not None:
                    ws_raw = getattr(conv, "workspace_root", None) or getattr(conv, "execution_cwd", None)
                    if isinstance(ws_raw, str) and ws_raw.strip():
                        candidate_ws = Path(ws_raw.strip())
                        if candidate_ws.is_dir():
                            workspace_root = candidate_ws
                    try:
                        all_convs = await to_thread_cancel_safe(repo.list_conversations)
                    except Exception:
                        all_convs = []
                    for child in all_convs or []:
                        child_id = str(getattr(child, "id", "") or "").strip()
                        parent_id = str(getattr(child, "parent_conversation_id", "") or "").strip()
                        if child_id and parent_id == thread_id and child_id not in subtree_thread_ids:
                            subtree_thread_ids.append(child_id)
                    if include_logs:
                        try:
                            import json as _json
                            from backend.secret_redaction import redact_json_secrets as _redact_json

                            rollout_payload = {
                                "id": getattr(conv, "id", thread_id),
                                "title": getattr(conv, "title", ""),
                                "workspace_root": ws_raw,
                                "transcript": getattr(conv, "transcript", []),
                            }
                            rollout_bytes = (
                                _json.dumps(_redact_json(rollout_payload), ensure_ascii=False, indent=2) + "\n"
                            ).encode("utf-8")
                            attachments.append(
                                FeedbackAttachment(
                                    filename=f"rollout-{thread_id}.json",
                                    buffer=rollout_bytes,
                                    content_type="application/json",
                                )
                            )
                        except Exception:
                            pass

            if include_logs:
                ring_bytes = snapshot_ring_logs()
                if ring_bytes:
                    attachments.append(
                        FeedbackAttachment(
                            filename=LOGS_ATTACHMENT_FILENAME,
                            buffer=ring_bytes,
                            content_type="text/plain",
                        )
                    )
                attachments.append(
                    FeedbackAttachment(
                        filename=CONNECTIVITY_ATTACHMENT_FILENAME,
                        buffer=collect_connectivity_diagnostics(),
                        content_type="text/plain",
                    )
                )
                guardian_bundle = await to_thread_cancel_safe(
                    guardian_review_failures,
                    subtree_thread_ids if subtree_thread_ids else None,
                )
                if guardian_bundle.get("attachment") is not None:
                    attachments.append(guardian_bundle["attachment"])
                doctor_bundle = await generate_doctor_feedback_report(workspace_root=workspace_root)
                if doctor_bundle is not None:
                    attachments.append(
                        FeedbackAttachment(
                            filename=doctor_bundle.filename,
                            buffer=doctor_bundle.buffer,
                            content_type=doctor_bundle.content_type,
                        )
                    )
                    for tag_key, tag_val in doctor_bundle.tags.items():
                        tags.setdefault(tag_key, tag_val)

            raw_extra = params.get("extraLogFiles")
            if isinstance(raw_extra, list):
                for entry in raw_extra:
                    if isinstance(entry, str) and entry.strip():
                        extra_path = Path(entry.strip())
                        if not extra_path.is_absolute():
                            raise JsonRpcError(
                                INVALID_REQUEST,
                                f"extraLogFiles entry must be an absolute path: {entry}",
                            )
                        attachments.append(extra_path)

            prompt_hash = compute_feedback_prompt_hash(
                classification=classification,
                reason=reason,
                thread_id=thread_id,
                tags=tags,
            )
            report_payload = {
                "schemaVersion": 1,
                "classification": classification,
                "reason": reason,
                "threadId": thread_id,
                "subtreeThreadIds": subtree_thread_ids,
                "includeLogs": include_logs,
                "tags": tags,
                "promptHash": prompt_hash,
            }
            try:
                saved = await to_thread_cancel_safe(
                    save_feedback_archive,
                    save_path,
                    report_payload,
                    attachments,
                )
            except (ValueError, FileExistsError, FileNotFoundError) as exc:
                raise JsonRpcError(INVALID_REQUEST, str(exc)) from exc
            except OSError as exc:
                raise JsonRpcError(INTERNAL_ERROR, f"failed to save feedback archive: {exc}") from exc

            return {
                "savedPath": str(saved),
                "threadId": thread_id,
                "promptHash": prompt_hash,
            }
        finally:
            self._feedback_save_inflight = max(0, int(getattr(self, "_feedback_save_inflight", 1)) - 1)

    async def _remote_control_request(self, operation: str, params: dict[str, Any] | None, session: JsonRpcSession) -> dict[str, Any]:
        result = await dispatch_remote_control(
            self._remote_control_handle, operation, params or {},
            session.client_info.get("name") if isinstance(session.client_info.get("name"), str) else None,
        )
        if operation in {"enable", "disable"}:
            await self.emit_remote_control_status_changed(
                result["status"], server_name=result["serverName"], installation_id=result["installationId"],
                environment_id=result["environmentId"], trigger_session=session,
            )
        return result

    async def handle_remote_control_status_read(self, params: dict[str, Any] | None, session: JsonRpcSession) -> dict[str, Any]:
        return await self._remote_control_request("status/read", params, session)

    async def handle_remote_control_enable(self, params: dict[str, Any] | None, session: JsonRpcSession) -> dict[str, Any]:
        return await self._remote_control_request("enable", params, session)

    async def handle_remote_control_disable(self, params: dict[str, Any] | None, session: JsonRpcSession) -> dict[str, Any]:
        return await self._remote_control_request("disable", params, session)

    async def handle_remote_control_pairing_start(self, params: dict[str, Any] | None, session: JsonRpcSession) -> dict[str, Any]:
        return await self._remote_control_request("pairing/start", params, session)

    async def handle_remote_control_pairing_status(self, params: dict[str, Any] | None, session: JsonRpcSession) -> dict[str, Any]:
        return await self._remote_control_request("pairing/status", params, session)

    async def handle_remote_control_client_list(self, params: dict[str, Any] | None, session: JsonRpcSession) -> dict[str, Any]:
        return await self._remote_control_request("client/list", params, session)

    async def handle_remote_control_client_revoke(self, params: dict[str, Any] | None, session: JsonRpcSession) -> dict[str, Any]:
        return await self._remote_control_request("client/revoke", params, session)

    async def handle_user_verification_status(self, params: dict[str, Any], session: JsonRpcSession) -> dict[str, Any]:
        return unavailable_response("userVerification/status", params, session.connection_origin)

    async def handle_user_verification_enroll(self, params: dict[str, Any], session: JsonRpcSession) -> dict[str, Any]:
        return unavailable_response("userVerification/enroll", params, session.connection_origin)

    async def handle_user_verification_delete(self, params: dict[str, Any], session: JsonRpcSession) -> dict[str, Any]:
        return unavailable_response("userVerification/delete", params, session.connection_origin)

    async def handle_user_verification_verify(self, params: dict[str, Any], session: JsonRpcSession) -> dict[str, Any]:
        return unavailable_response("userVerification/verify", params, session.connection_origin)

    async def handle_user_verification_cancel(self, params: dict[str, Any], session: JsonRpcSession) -> dict[str, Any]:
        session.cancel_user_verification_request(validate_cancel_params(params))
        return {}

    async def emit_remote_control_status_changed(
        self,
        status: Any,
        *,
        server_name: str,
        installation_id: str,
        environment_id: str | None = None,
        trigger_session: JsonRpcSession | None = None,
    ) -> None:
        await self._broadcast_notification(
            "remoteControl/status/changed",
            {
                "status": copy.deepcopy(status),
                "serverName": str(server_name or ""),
                "installationId": str(installation_id or ""),
                "environmentId": str(environment_id) if environment_id is not None else None,
            },
            trigger_session=trigger_session,
        )
