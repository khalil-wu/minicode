"""MiniCode-style two-phase long-term memory generation coordinator."""

from __future__ import annotations

import asyncio
import contextvars
import json
import logging
import re
import shutil
import stat
import subprocess
import tempfile
import threading
import time
import uuid
from dataclasses import dataclass, replace
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Iterable, Callable

from filelock import Timeout as FileLockTimeout

from backend.atomic_io import atomic_write_text
from backend.async_cleanup import cancel_and_drain
from backend.async_cleanup import to_thread_cancel_safe as _to_thread_cancel_safe
from backend.async_cleanup import to_thread_cancel_safe_settled as _to_thread_cancel_safe_settled
from backend.llm.base import LLMMessage, SideQueryOptions
from backend.ids import new_uuid7
from backend.memory.consolidation_agent import run_memory_consolidation_agent
from backend.memory.file_memory import FileMemory
from backend.memory.job_store import JobClaim, MEMORY_DB_NAME, MemoryJobStore, Stage1Output
from backend.memory.paths import resolve_memory_path
from backend.memory.pollution import pollution_sources_from_transcript
from backend.memory.prompts import (
    STAGE1_SYSTEM_PROMPT,
    STAGE1_SYSTEM_PROMPT_V2,
    PHASE2_WORKSPACE_DIFF_FILE,
    build_consolidation_prompt,
    build_stage1_input,
    valid_v2_summary,
)
from backend.memory.settings import MemorySettings, MemoryVersion, memory_settings_for_workspace
from backend.memory.text_utils import split_evidence_chunks, truncate_middle_bytes
from backend.runtime_env import sanitized_git_env
from backend.secret_redaction import redact_secrets


logger = logging.getLogger(__name__)

MAX_STAGE1_ROLLOUTS = 2
MAX_STAGE1_RUNNING = 8
MAX_ROLLOUT_AGE_DAYS = 10
MIN_ROLLOUT_IDLE_SECONDS = 6 * 60 * 60
STAGE1_LEASE_SECONDS = 60 * 60
STAGE1_RETRY_LIMIT = 3
STAGE1_RETRY_DELAY_SECONDS = 60 * 60
PHASE2_LEASE_SECONDS = 60 * 60
PHASE2_HEARTBEAT_SECONDS = 90
PHASE2_RETRY_LIMIT = 3
PHASE2_RETRY_DELAY_SECONDS = 60 * 60
PHASE2_SUCCESS_COOLDOWN_SECONDS = 6 * 60 * 60
PHASE2_MAX_OUTPUTS = 256
PHASE2_UNUSED_RETENTION_DAYS = 30
PHASE2_DIFF_MAX_BYTES = 4 * 1024 * 1024
DEFAULT_ROLLOUT_TOKEN_LIMIT = 150_000

PHASE1_OUTPUT_SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {
        "raw_memory": {"type": "string"},
        "rollout_summary": {"type": "string"},
        "rollout_slug": {"type": ["string", "null"]},
    },
    "required": ["raw_memory", "rollout_summary", "rollout_slug"],
    "additionalProperties": False,
}
PHASE1_OUTPUT_SCHEMA_V2 = {
    "type": "object", "properties": {"rollout_summary": {"type": "string"}, "rollout_slug": {"type": "string"}},
    "required": ["rollout_summary", "rollout_slug"], "additionalProperties": False,
}

_INJECTED_FRAGMENT_RES = (
    re.compile(r"<skill>.*?</skill>", re.IGNORECASE | re.DOTALL),
    re.compile(r"<available_skills>.*?</available_skills>", re.IGNORECASE | re.DOTALL),
    re.compile(r"<agents_md>.*?</agents_md>", re.IGNORECASE | re.DOTALL),
    re.compile(r"<agent_instructions>.*?</agent_instructions>", re.IGNORECASE | re.DOTALL),
)
_BACKGROUND_TASKS: set[asyncio.Task[Any]] = set()
_RESET_STATE_LOCK = threading.Lock()
_RESET_IN_PROGRESS = False
_SHUTDOWN_DRAIN_IN_PROGRESS = False


def memory_reset_in_progress() -> bool:
    """Return whether memory maintenance is currently behind a destructive reset barrier."""

    with _RESET_STATE_LOCK:
        return _RESET_IN_PROGRESS


def _memory_scheduling_paused() -> bool:
    with _RESET_STATE_LOCK:
        return _RESET_IN_PROGRESS or _SHUTDOWN_DRAIN_IN_PROGRESS


async def begin_memory_reset(*, timeout: float = 5.0) -> set[asyncio.Task[Any]] | None:
    """Stop all registered memory workers before destructive reset I/O.

    ``None`` means another reset/shutdown barrier already owns the lifecycle.
    A non-empty result is fail-closed: callers must not touch files or the
    repository while a cancellation-resistant worker is still alive.
    """

    global _RESET_IN_PROGRESS
    with _RESET_STATE_LOCK:
        if _RESET_IN_PROGRESS or _SHUTDOWN_DRAIN_IN_PROGRESS:
            return None
        _RESET_IN_PROGRESS = True
    try:
        pending = await cancel_and_drain(
            list(_BACKGROUND_TASKS),
            timeout=timeout,
            label="memory maintenance",
        )
    except BaseException:
        end_memory_reset()
        raise
    if pending:
        end_memory_reset()
    return pending


def end_memory_reset() -> None:
    global _RESET_IN_PROGRESS
    with _RESET_STATE_LOCK:
        _RESET_IN_PROGRESS = False


async def drain_memory_background_tasks(*, timeout: float = 5.0) -> set[asyncio.Task[Any]]:
    """Drain memory workers during normal application shutdown without enabling reset suppression."""

    global _SHUTDOWN_DRAIN_IN_PROGRESS
    with _RESET_STATE_LOCK:
        if _RESET_IN_PROGRESS or _SHUTDOWN_DRAIN_IN_PROGRESS:
            return set(_BACKGROUND_TASKS)
        _SHUTDOWN_DRAIN_IN_PROGRESS = True
    try:
        return await cancel_and_drain(
            list(_BACKGROUND_TASKS),
            timeout=timeout,
            label="memory maintenance",
        )
    finally:
        with _RESET_STATE_LOCK:
            _SHUTDOWN_DRAIN_IN_PROGRESS = False


class MemoryGenerationError(RuntimeError):
    pass


@dataclass(frozen=True)
class Phase1Result:
    raw_memory: str
    rollout_summary: str
    rollout_slug: str | None


@dataclass(frozen=True)
class MemoryStartupSource:
    thread_id: str
    sandbox_mode: str | None = None
    subagent_header: str | None = None


@dataclass(frozen=True)
class Phase2WorkspaceState:
    changes: tuple[tuple[str, str], ...]
    artifacts_valid: bool


_STARTUP_TASKS: dict[tuple[str, int, MemoryVersion], asyncio.Task[Any]] = {}


def schedule_memory_startup(
    *,
    repository: Any,
    llm: Any,
    workspace_root: Path | str | None,
    current_conversation_id: str,
    token_budget: int | None = None,
    foreground_tasks: Callable[[], Iterable[asyncio.Task[Any]]] | None = None,
    startup_sandbox_mode: str | None = None,
    startup_subagent_header: str | None = None,
    settings: MemorySettings | None = None,
) -> asyncio.Task[Any] | None:
    """Start maintenance in a clean task context so turn usage is not inherited."""

    if llm is None or not workspace_root or _memory_scheduling_paused():
        return None
    settings = settings or memory_settings_for_workspace(workspace_root)
    if not settings.generate_memories:
        return None
    tasks = []
    for version in settings.generation_versions():
        key = (str(Path(workspace_root).resolve()), id(llm), version)
        existing = _STARTUP_TASKS.get(key)
        if existing is not None and not existing.done():
            tasks.append(existing)
            continue

        async def run_version(version=version):
            if foreground_tasks is not None:
                while active := {task for task in foreground_tasks() if not task.done()}:
                    await asyncio.wait(active)
            coordinator = await _to_thread_cancel_safe(MemoryGenerationCoordinator,
                repository=repository, llm=llm, workspace_root=workspace_root, token_budget=token_budget,
                foreground_tasks=foreground_tasks, settings=replace(settings, version=version))
            await coordinator.run_startup(current_conversation_id=current_conversation_id,
                startup_sandbox_mode=startup_sandbox_mode, startup_subagent_header=startup_subagent_header)

        task = asyncio.create_task(run_version(), name=f"memory-startup:{version}:{current_conversation_id}", context=contextvars.Context())
        _track_background_task(task)
        _STARTUP_TASKS[key] = task
        def finished(done: asyncio.Task[Any], key=key) -> None:
            if _STARTUP_TASKS.get(key) is done:
                _STARTUP_TASKS.pop(key)
        task.add_done_callback(finished)
        tasks.append(task)
    if len(tasks) == 1:
        return tasks[0]
    async def finish_versions():
        results = await asyncio.gather(*tasks, return_exceptions=True)
        errors = [result for result in results if isinstance(result, BaseException)]
        if errors:
            raise BaseExceptionGroup("Memory version workers failed", errors)
    joined = asyncio.create_task(finish_versions(), name=f"memory-startup:{current_conversation_id}", context=contextvars.Context())
    _track_background_task(joined)
    return joined


def evict_thread_memory_outputs(
    workspace_root: Path | str | None,
    conversation_id: str,
) -> bool:
    """Synchronously drop stored Stage 1 outputs and queue forgetting across versions."""
    if not workspace_root or not conversation_id or _memory_scheduling_paused():
        return False
    removed = False
    for version in MemoryVersion:
        root = FileMemory.workspace_memory_dir(workspace_root, version=version)
        if not root.exists():
            continue
        memory = FileMemory(root, version=version, initialize=False)
        store = MemoryJobStore(
            root / MEMORY_DB_NAME,
            reset_lock=memory.reset_lock,
            version=version,
        )
        if store.remove_thread_output(conversation_id):
            removed = True
    return removed


def schedule_memory_forgetting(
    *,
    repository: Any,
    llm: Any,
    workspace_root: Path | str | None,
    conversation_id: str,
    token_budget: int | None = None,
    settings: MemorySettings | None = None,
) -> asyncio.Task[Any] | None:
    if not workspace_root or not conversation_id or _memory_scheduling_paused():
        return None
    caller_settings = settings

    async def forget_versions():
        resolved_settings = (
            caller_settings
            if caller_settings is not None
            else await _to_thread_cancel_safe(memory_settings_for_workspace, workspace_root)
        )
        for version in MemoryVersion:
            root = await _to_thread_cancel_safe(FileMemory.workspace_memory_dir, workspace_root, version=version)
            if not root.exists():
                continue
            memory = FileMemory(root, version=version, initialize=False)
            store = MemoryJobStore(root / MEMORY_DB_NAME, reset_lock=memory.reset_lock, version=version)
            await _to_thread_cancel_safe(store.remove_thread_output, conversation_id)
            if llm is None or not resolved_settings.generate_memories:
                continue
            coordinator = await _to_thread_cancel_safe(MemoryGenerationCoordinator,
                repository=repository, llm=llm, workspace_root=workspace_root, token_budget=token_budget,
                settings=replace(resolved_settings, version=version))
            await coordinator._run_phase2()
    task = asyncio.create_task(
        forget_versions(),
        name=f"memory-forget:{conversation_id}",
        context=contextvars.Context(),
    )
    _track_background_task(task)
    return task


def _track_background_task(task: asyncio.Task[Any]) -> None:
    _BACKGROUND_TASKS.add(task)

    def finished(done: asyncio.Task[Any]) -> None:
        _BACKGROUND_TASKS.discard(done)
        if done.cancelled():
            return
        try:
            error = done.exception()
        except (asyncio.CancelledError, RuntimeError):
            return
        if error is not None:
            logger.warning("Background memory maintenance failed: %s", error)

    task.add_done_callback(finished)


class MemoryGenerationCoordinator:
    def __init__(
        self,
        *,
        repository: Any,
        llm: Any,
        workspace_root: Path | str,
        token_budget: int | None = None,
        now: Any | None = None,
        foreground_tasks: Callable[[], Iterable[asyncio.Task[Any]]] | None = None,
        settings: MemorySettings | None = None,
    ) -> None:
        self.repository = repository
        self.llm = llm
        self.workspace_root = Path(workspace_root).expanduser().resolve()
        self.settings = settings or memory_settings_for_workspace(self.workspace_root)
        self.version = self.settings.version
        self.file_memory = FileMemory.for_workspace(self.workspace_root, version=self.version)
        self.memory_root = self.file_memory.memory_dir
        self.store = MemoryJobStore(
            self.memory_root / MEMORY_DB_NAME,
            reset_lock=self.file_memory.reset_lock,
            version=self.version,
        )
        self.worker_id = uuid.uuid4().hex
        self.token_budget = int(token_budget or 0)
        self._now_fn = now or time.time
        self._foreground_tasks = foreground_tasks

    async def _wait_for_foreground(self) -> None:
        if self._foreground_tasks is None:
            return
        while active := {task for task in self._foreground_tasks() if not task.done()}:
            # asyncio.wait observes completion without propagating a memory
            # cancellation to the foreground tasks it is waiting on.
            await asyncio.wait(active)

    def _now(self) -> int:
        return int(self._now_fn())

    async def run_startup(self, *, current_conversation_id: str,
                          startup_sandbox_mode: str | None = None,
                          startup_subagent_header: str | None = None) -> None:
        """Run MiniCode's prune -> gate -> Phase 1 -> Phase 2 startup order."""

        startup_source = (MemoryStartupSource(current_conversation_id, startup_sandbox_mode, startup_subagent_header)
            if current_conversation_id else None)
        await self._wait_for_foreground()
        now = self._now()
        max_unused_days = max(0, int(getattr(self.settings, "max_unused_days", PHASE2_UNUSED_RETENTION_DAYS)))
        max_rollouts = max(1, int(getattr(self.settings, "max_rollouts_per_startup", MAX_STAGE1_ROLLOUTS)))
        await _to_thread_cancel_safe(
            self.store.prune_unselected_outputs,
            older_than=now - max_unused_days * 86_400,
            limit=512,
        )
        scoped = await _to_thread_cancel_safe(self._scoped_conversations)
        await self._reconcile_ineligible_outputs(scoped)

        candidates: list[tuple[int, Any]] = []
        for conversation in scoped:
            if str(getattr(conversation, "id", "")) == current_conversation_id:
                continue
            try:
                if self._eligible_for_stage1(conversation, now=now):
                    self._source_revision(conversation)
                    candidates.append((self._source_updated_at(conversation), conversation))
            except MemoryGenerationError as exc:
                logger.warning("Memory Phase 1 skipped conversation %s: %s", conversation.id, exc)
        candidates.sort(key=lambda item: item[0], reverse=True)
        remaining = max_rollouts
        cursor = 0
        while remaining > 0 and cursor < len(candidates):
            batch = candidates[cursor:cursor + min(remaining, MAX_STAGE1_RUNNING)]
            cursor += len(batch)
            claimed = await asyncio.gather(
                *(self._run_phase1(conversation, startup_source=startup_source)
                  for _, conversation in batch)
            )
            remaining -= sum(claimed)
        await self._run_phase2()

    async def forget_and_consolidate(
        self,
        *,
        conversation_id: str,
    ) -> None:
        await _to_thread_cancel_safe(
            self.store.remove_thread_output,
            conversation_id,
        )
        await self._run_phase2()

    def _scoped_conversations(self) -> list[Any]:
        results: list[Any] = []
        workspace_memories = {}
        summaries = list(self.repository.list_conversations(include_attached=True))
        summaries.sort(
            key=lambda item: str(getattr(item, "updated_at", "") or ""),
            reverse=True,
        )
        for summary in summaries[:5000]:
            root = str(getattr(summary, "workspace_root", "") or "").strip()
            if not root:
                continue
            try:
                if root not in workspace_memories:
                    workspace_memories[root] = FileMemory.workspace_memory_dir(root, version=self.version)
                candidate_root = workspace_memories[root]
            except (OSError, ValueError):
                continue
            if candidate_root != self.memory_root:
                continue
            results.append(summary)
        return results

    async def _reconcile_ineligible_outputs(self, conversations: Iterable[Any]) -> None:
        for conversation in conversations:
            if self._generation_mode(conversation) == "enabled" and not bool(
                getattr(conversation, "archived", False)
            ):
                continue
            await _to_thread_cancel_safe(
                self.store.remove_thread_output,
                str(conversation.id),
            )

    def _eligible_for_stage1(self, conversation: Any, *, now: int) -> bool:
        if str(getattr(conversation, "conversation_type", "main")) != "main":
            return False
        if bool(getattr(conversation, "archived", False)):
            return False
        if self._generation_mode(conversation) != "enabled":
            return False
        if not (getattr(conversation, "message_count", 0) or getattr(conversation, "transcript", [])):
            return False
        updated_at = self._source_updated_at(conversation)
        max_age_days = max(0, int(getattr(self.settings, "max_rollout_age_days", MAX_ROLLOUT_AGE_DAYS)))
        min_idle_hours = max(1, int(getattr(self.settings, "min_rollout_idle_hours", MIN_ROLLOUT_IDLE_SECONDS // 3600)))
        return (
            now - max_age_days * 86_400 <= updated_at
            and updated_at <= now - min_idle_hours * 3600
        )

    @staticmethod
    def _generation_mode(conversation: Any) -> str:
        snapshot = getattr(conversation, "context_snapshot", None)
        if bool(getattr(conversation, "ephemeral", False)) or (
            isinstance(snapshot, dict) and snapshot.get("ephemeral") is True
        ):
            return "disabled"
        explicit = str(getattr(conversation, "memory_mode", "") or "").strip().lower()
        if bool(getattr(conversation, "memory_polluted", False)):
            return "polluted"
        if explicit in {"enabled", "disabled", "polluted"}:
            return explicit
        if str(getattr(conversation, "conversation_type", "main")) != "main":
            return "disabled"
        return "enabled"

    @staticmethod
    def _source_revision(conversation: Any) -> int:
        raw = getattr(conversation, "content_revision", getattr(conversation, "revision", None))
        if isinstance(raw, bool) or raw is None:
            raise MemoryGenerationError("Conversation has no durable revision")
        try:
            revision = int(raw)
        except (TypeError, ValueError) as exc:
            raise MemoryGenerationError("Conversation revision is invalid") from exc
        if revision < 0:
            raise MemoryGenerationError("Conversation revision must be non-negative")
        return revision

    @staticmethod
    def _source_updated_at(conversation: Any) -> int:
        raw = str(getattr(conversation, "content_updated_at", "") or getattr(conversation, "updated_at", "") or "").strip()
        if not raw:
            raise MemoryGenerationError("Conversation has no updated_at timestamp")
        try:
            parsed = datetime.fromisoformat(raw.replace("Z", "+00:00"))
        except ValueError as exc:
            raise MemoryGenerationError(
                f"Conversation updated_at is invalid: {raw!r}"
            ) from exc
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=UTC)
        return int(parsed.timestamp())

    async def _run_phase1(self, conversation: Any, *, startup_source: MemoryStartupSource | None) -> bool:
        """Return whether this attempt acquired a job, including failed extraction."""
        await self._wait_for_foreground()
        source_revision = self._source_revision(conversation)
        source_updated_at = self._source_updated_at(conversation)
        cancelled_during_claim, claim = await _to_thread_cancel_safe_settled(
            self.store.claim_stage1,
            thread_id=str(conversation.id),
            source_revision=source_revision,
            worker_id=self.worker_id,
            lease_seconds=STAGE1_LEASE_SECONDS,
            retry_limit=STAGE1_RETRY_LIMIT,
            max_running_jobs=MAX_STAGE1_RUNNING,
        )
        if cancelled_during_claim:
            if claim is not None and not memory_reset_in_progress():
                await _to_thread_cancel_safe(
                    self.store.fail_stage1,
                    claim,
                    "cancelled",
                    retry_delay_seconds=STAGE1_RETRY_DELAY_SECONDS,
                )
            raise asyncio.CancelledError
        if claim is None:
            return False
        try:
            conversation = await _to_thread_cancel_safe(self.repository.get_conversation, str(conversation.id))
            if (conversation is None or self._source_revision(conversation) != source_revision
                    or self._generation_mode(conversation) != "enabled" or bool(getattr(conversation, "archived", False))):
                await _to_thread_cancel_safe(self.store.abandon_stage1, claim)
                return True
            if self.settings.disable_on_external_context:
                partial_messages = [
                    msg
                    for msg in (getattr(conversation, "transcript", []) or [])
                    if isinstance(msg, dict)
                    and str(msg.get("terminal_status") or "").strip().lower() == "partial"
                    and str(msg.get("termination_reason") or "").strip().lower() == "run_in_progress"
                ]
                crash_pollution = pollution_sources_from_transcript(partial_messages)
                if crash_pollution:
                    mark_polluted = getattr(self.repository, "mark_memory_polluted", None)
                    if callable(mark_polluted):
                        await _to_thread_cancel_safe(mark_polluted, str(conversation.id), crash_pollution)
                    await _to_thread_cancel_safe(self.store.remove_thread_output, str(conversation.id))
                    await _to_thread_cancel_safe(self.store.abandon_stage1, claim)
                    return True
            rollout = await _to_thread_cancel_safe(self._serialize_rollout, conversation)
            result = await self._extract_phase1(conversation, rollout, startup_source=startup_source)
            current = await _to_thread_cancel_safe(
                self.repository.get_conversation_summary,
                str(conversation.id),
            )
            if current is None or self._generation_mode(current) != "enabled":
                result = Phase1Result("", "", None)
            elif self._source_revision(current) != source_revision:
                await _to_thread_cancel_safe(self.store.abandon_stage1, claim)
                return True
            committed = await _to_thread_cancel_safe(
                self.store.complete_stage1,
                claim,
                raw_memory=result.raw_memory,
                rollout_summary=result.rollout_summary,
                rollout_slug=result.rollout_slug,
                source_updated_at=source_updated_at,
            )
            if not committed:
                logger.info("Memory Phase 1 ownership changed for %s", conversation.id)
        except asyncio.CancelledError:
            if not memory_reset_in_progress():
                await _to_thread_cancel_safe(
                    self.store.fail_stage1,
                    claim,
                    "cancelled",
                    retry_delay_seconds=STAGE1_RETRY_DELAY_SECONDS,
                )
            raise
        except Exception as exc:
            logger.warning("Memory Phase 1 failed for %s: %s", conversation.id, exc)
            await _to_thread_cancel_safe(
                self.store.fail_stage1,
                claim,
                type(exc).__name__,
                retry_delay_seconds=STAGE1_RETRY_DELAY_SECONDS,
            )
        return True

    def _serialize_rollout(self, conversation: Any) -> str:
        if self.version is MemoryVersion.V2:
            from backend.memory.rollout_input import serialize_tiered_input
            return serialize_tiered_input(conversation.transcript, max_bytes=self._phase1_input_char_budget())
        filtered: list[dict[str, Any]] = []
        for raw_message in list(getattr(conversation, "transcript", []) or []):
            if not isinstance(raw_message, dict):
                continue
            role = str(raw_message.get("role") or "").strip().lower()
            if role in {"system", "developer"} or role not in {"user", "assistant", "tool"}:
                continue
            content = self._strip_injected_fragments(str(raw_message.get("content") or ""))
            item: dict[str, Any] = {"role": role, "content": content}
            raw_calls: list[dict[str, Any]] = []
            seen_call_ids: dict[str, int] = {}
            tool_calls = raw_message.get("tool_calls")
            candidates: list[dict[str, Any]] = []
            if isinstance(tool_calls, list):
                candidates.extend(call for call in tool_calls if isinstance(call, dict))
            blocks = raw_message.get("blocks")
            if isinstance(blocks, list):
                for block in blocks:
                    if isinstance(block, dict) and block.get("type") == "tool_call":
                        record = block.get("record")
                        if isinstance(record, dict):
                            candidates.append(record)
            for call in candidates:
                raw_id = call.get("id") or call.get("tool_call_id")
                call_id = str(raw_id) if raw_id is not None and str(raw_id) else ""
                if call_id and call_id in seen_call_ids:
                    prev_idx = seen_call_ids[call_id]
                    prev_status = str(raw_calls[prev_idx].get("status") or "").strip().lower()
                    curr_status = str(call.get("status") or "").strip().lower()
                    if prev_status in {"pending", "running"} and curr_status not in {"pending", "running"}:
                        raw_calls[prev_idx] = call
                    continue
                if call_id:
                    seen_call_ids[call_id] = len(raw_calls)
                raw_calls.append(call)
            if raw_calls:
                item["tool_calls"] = [self._filtered_tool_call(call) for call in raw_calls]
            filtered.append(item)
        serialized = json.dumps(filtered, ensure_ascii=False, separators=(",", ":"))
        budget = self._phase1_input_char_budget()
        return redact_secrets(_head_tail(serialized, budget))

    @staticmethod
    def _strip_injected_fragments(content: str) -> str:
        cleaned = content
        for pattern in _INJECTED_FRAGMENT_RES:
            cleaned = pattern.sub("[INJECTED_CONTEXT_OMITTED]", cleaned)
        return cleaned

    @staticmethod
    def _filtered_tool_call(call: dict[str, Any]) -> dict[str, Any]:
        status = str(call.get("status") or "")
        filtered: dict[str, Any] = {
            "name": str(call.get("name") or call.get("tool_name") or ""),
            "status": status,
        }
        call_id = call.get("id") or call.get("tool_call_id")
        if call_id is not None and str(call_id):
            filtered["call_id"] = str(call_id)
        for key in ("arguments", "args", "input"):
            if call.get(key) is not None:
                filtered["arguments"] = _sanitize_rollout_value(call[key])
                break
        if status.strip().lower() not in {"pending", "running"}:
            for key in ("output", "result", "summary"):
                if call.get(key) is not None:
                    filtered["output"] = _sanitize_rollout_value(call[key])
                    break
        return filtered

    def _phase1_input_char_budget(self) -> int:
        if self.token_budget > 0:
            return max(1, int(self.token_budget * 4 * 0.70))
        return DEFAULT_ROLLOUT_TOKEN_LIMIT * 4

    async def _extract_phase1(self, conversation: Any, rollout: str, *, startup_source: MemoryStartupSource | None) -> Phase1Result:
        rollout_path = self._rollout_path(str(conversation.id))
        prompt = build_stage1_input(
            rollout_path=rollout_path,
            rollout_cwd=str(getattr(conversation, "workspace_root", "") or self.workspace_root),
            rollout_contents=rollout,
            rollout_git_branch=str(getattr(conversation, "git_branch", "") or ""),
            version=self.version,
        )
        messages = [LLMMessage(role="system", content=STAGE1_SYSTEM_PROMPT if self.version is MemoryVersion.V1 else STAGE1_SYSTEM_PROMPT_V2)]
        messages.extend([LLMMessage(role="user", content=prompt)] if self.version is MemoryVersion.V1 else [
            LLMMessage(role="user", content=chunk, content_kind="memories.extraction_evidence", is_user_input=False)
            for chunk in split_evidence_chunks(prompt)])
        source_options: dict[str, Any] = {}
        if startup_source is not None:
            turn_id = new_uuid7()
            source_options = {
                "session_id": startup_source.thread_id,
                "thread_id": startup_source.thread_id,
                "turn_id": turn_id,
                "source_window_id": f"{startup_source.thread_id}:0",
                "source_subagent_header": startup_source.subagent_header,
                "source_responses_metadata": {
                    "turn_id": turn_id,
                    "root_turn_id": turn_id,
                    "request_kind": "memory",
                    "thread_source": "memory_consolidation",
                    "turn_trigger": "memory_consolidation",
                    **({"sandbox_mode": startup_source.sandbox_mode} if startup_source.sandbox_mode is not None else {}),
                },
            }
        side_query = getattr(self.llm, "side_query", None)
        extract_model = getattr(self.settings, "extract_model", None)
        response = await (
            side_query(
                messages,
                options=SideQueryOptions(
                    operation="memory_phase1_extraction",
                    model_override=extract_model,
                    query_source="background",
                    enable_prompt_cache=True,
                    output_schema=PHASE1_OUTPUT_SCHEMA if self.version is MemoryVersion.V1 else PHASE1_OUTPUT_SCHEMA_V2,
                    **source_options,
                ),
            )
            if callable(side_query)
            else self.llm.simple_chat(messages)
        )
        keys = {"rollout_summary", "rollout_slug"} | ({"raw_memory"} if self.version is MemoryVersion.V1 else set())
        payload = _parse_exact_json(response, keys)
        raw_memory = payload.get("raw_memory", "")
        rollout_summary = payload.get("rollout_summary")
        rollout_slug = payload.get("rollout_slug")
        if not isinstance(raw_memory, str) or not isinstance(rollout_summary, str):
            raise MemoryGenerationError("Phase 1 response fields must be strings")
        if (self.version is MemoryVersion.V2 or rollout_slug is not None) and not isinstance(rollout_slug, str):
            raise MemoryGenerationError("Phase 1 rollout_slug must be a string or null")
        raw_memory = redact_secrets(raw_memory).strip()
        rollout_summary = redact_secrets(rollout_summary).strip()
        if self.version is MemoryVersion.V2:
            rollout_summary = truncate_middle_bytes(rollout_summary, 9_000)
        normalized_slug = redact_secrets(rollout_slug or "").strip() or None
        if not rollout_summary or self.version is MemoryVersion.V1 and not raw_memory:
            return Phase1Result("", "", None)
        return Phase1Result(raw_memory, rollout_summary, normalized_slug)

    def _rollout_path(self, conversation_id: str) -> str:
        return str(self.repository.transcript_path(conversation_id))

    async def _run_phase2(self) -> None:
        await self._wait_for_foreground()
        cancelled_during_claim, claim = await _to_thread_cancel_safe_settled(
            self.store.claim_phase2,
            worker_id=self.worker_id,
            lease_seconds=PHASE2_LEASE_SECONDS,
            retry_limit=PHASE2_RETRY_LIMIT,
            success_cooldown_seconds=PHASE2_SUCCESS_COOLDOWN_SECONDS,
        )
        if cancelled_during_claim:
            if claim is not None and not memory_reset_in_progress():
                await _to_thread_cancel_safe(
                    self.store.fail_phase2,
                    claim,
                    "cancelled",
                    retry_delay_seconds=PHASE2_RETRY_DELAY_SECONDS,
                )
            raise asyncio.CancelledError
        if claim is None:
            return

        heartbeat = asyncio.create_task(self._heartbeat_phase2(claim, asyncio.current_task()))
        try:
            max_unused_days = max(0, int(getattr(self.settings, "max_unused_days", PHASE2_UNUSED_RETENTION_DAYS)))
            max_raw_memories = max(
                1,
                int(getattr(self.settings, "max_raw_memories_for_consolidation", PHASE2_MAX_OUTPUTS)),
            )
            outputs = await _to_thread_cancel_safe(
                self.store.list_stage1_outputs,
                limit=None,
                max_unused_days=max_unused_days,
            )
            outputs = await _to_thread_cancel_safe(self._eligible_phase2_outputs, outputs)
            outputs = outputs[:max_raw_memories]
            outputs.sort(key=lambda output: output.thread_id)
            # The editing workspace is temporary content, outside the live
            # application state protected from generic model file tools.
            from backend.security.sensitive_files import application_state_roots

            staging_parent = self.memory_root.parent
            for state_root in application_state_roots():
                if staging_parent.is_relative_to(state_root):
                    staging_parent = state_root.parent
            staged = Path(tempfile.mkdtemp(
                prefix=f".{self.memory_root.name}.consolidation-",
                dir=staging_parent,
            ))
            try:
                state = await _to_thread_cancel_safe(
                    self._prepare_phase2_workspace, claim, outputs, staged,
                )
                if not state.changes and state.artifacts_valid:
                    committed = await _to_thread_cancel_safe(
                        self._commit_phase2_without_changes, claim, outputs,
                    )
                    if not committed:
                        raise MemoryGenerationError("Phase 2 ownership changed before commit")
                    return
                await self._consolidate_phase2(staged)
                committed = await _to_thread_cancel_safe(
                    self._commit_phase2_artifacts, claim, outputs, staged,
                )
                if not committed:
                    raise MemoryGenerationError("Phase 2 ownership changed before commit")
            finally:
                if staged.exists():
                    await _to_thread_cancel_safe(
                        shutil.rmtree, staged, onerror=_remove_readonly_git_path,
                    )
        except asyncio.CancelledError:
            if not memory_reset_in_progress():
                await _to_thread_cancel_safe(
                    self.store.fail_phase2,
                    claim,
                    "cancelled",
                    retry_delay_seconds=PHASE2_RETRY_DELAY_SECONDS,
                )
            raise
        except Exception as exc:
            logger.warning("Memory Phase 2 failed: %s", exc)
            await _to_thread_cancel_safe(
                self.store.fail_phase2,
                claim,
                type(exc).__name__,
                retry_delay_seconds=PHASE2_RETRY_DELAY_SECONDS,
            )
        finally:
            heartbeat.cancel()
            while not heartbeat.done():
                try:
                    await asyncio.shield(heartbeat)
                except asyncio.CancelledError:
                    continue
                except Exception:
                    break
            try:
                heartbeat.result()
            except BaseException:
                pass

    async def _heartbeat_phase2(self, claim: JobClaim, owner: asyncio.Task[Any] | None = None) -> None:
        while True:
            await asyncio.sleep(PHASE2_HEARTBEAT_SECONDS)
            owned = await _to_thread_cancel_safe(
                self.store.heartbeat_phase2,
                claim,
                lease_seconds=PHASE2_LEASE_SECONDS,
            )
            if not owned:
                if owner is not None:
                    owner.cancel()
                return

    def _eligible_phase2_outputs(self, outputs: Iterable[Stage1Output]) -> list[Stage1Output]:
        eligible: list[Stage1Output] = []
        for output in outputs:
            conversation = self.repository.get_conversation_summary(output.thread_id)
            if conversation is None or self._generation_mode(conversation) != "enabled":
                self.store.remove_thread_output(output.thread_id)
                continue
            if bool(getattr(conversation, "archived", False)):
                self.store.remove_thread_output(output.thread_id)
                continue
            if self._source_revision(conversation) != output.source_revision:
                continue
            eligible.append(output)
        return eligible

    def _outputs_still_eligible(self, outputs: Iterable[Stage1Output]) -> bool:
        for output in outputs:
            conversation = self.repository.get_conversation_summary(output.thread_id)
            if conversation is None:
                return False
            if self._generation_mode(conversation) != "enabled":
                return False
            if bool(getattr(conversation, "archived", False)):
                return False
            if self._source_revision(conversation) != output.source_revision:
                return False
        return True

    def _prepare_phase2_workspace(
        self,
        claim: JobClaim,
        outputs: list[Stage1Output],
        staged: Path,
    ) -> Phase2WorkspaceState:
        shutil.copytree(
            self.memory_root, staged, dirs_exist_ok=True, symlinks=True,
            ignore=shutil.ignore_patterns(f"{MEMORY_DB_NAME}*", "*.lock"),
        )
        self._ensure_git_workspace(staged)
        lock = self.file_memory.reset_lock
        try:
            with lock.acquire(timeout=5.0):
                if not self.store.owns_phase2(claim):
                    raise MemoryGenerationError("Phase 2 ownership changed before workspace sync")
                self._sync_phase2_inputs(outputs)
        except FileLockTimeout as exc:
            raise MemoryGenerationError("Timed out waiting for the memory reset lock") from exc
        self._sync_phase2_inputs(outputs, staged)
        diff = self._workspace_diff(staged)
        changes = tuple(self._workspace_changes(staged))
        artifacts_valid = self._artifacts_valid(staged)
        if changes or not artifacts_valid:
            atomic_write_text(
                resolve_memory_path(staged, PHASE2_WORKSPACE_DIFF_FILE),
                self._render_workspace_diff(changes, diff),
            )
        return Phase2WorkspaceState(changes=changes, artifacts_valid=artifacts_valid)

    def _ensure_git_workspace(self, memory_root: Path | None = None) -> None:
        root = self.memory_root if memory_root is None else memory_root
        git_path = resolve_memory_path(root, ".git")
        ignore_path = resolve_memory_path(root, ".gitignore")
        root.mkdir(parents=True, exist_ok=True)
        ignore = (
            f"/{MEMORY_DB_NAME}\n"
            f"/{MEMORY_DB_NAME}-shm\n"
            f"/{MEMORY_DB_NAME}-wal\n"
            f"/{PHASE2_WORKSPACE_DIFF_FILE}\n"
            "/*.lock\n"
        )
        if _read_text(ignore_path) != ignore:
            atomic_write_text(ignore_path, ignore)
        if not git_path.exists():
            self._git("init", "--quiet", cwd=root)
            self._git("config", "user.name", "MiniCode Memory", cwd=root)
            self._git("config", "user.email", "memory@minicode.local", cwd=root)
        if self._git("rev-parse", "--verify", "HEAD", check=False, cwd=root).returncode != 0:
            self._git("add", "-A", cwd=root)
            self._git("commit", "--quiet", "--allow-empty", "-m", "memory baseline", cwd=root)

    def _sync_phase2_inputs(self, outputs: list[Stage1Output], memory_root: Path | None = None) -> str:
        root = self.memory_root if memory_root is None else memory_root
        records = {
            output.thread_id: self.repository.get_conversation_summary(output.thread_id)
            for output in outputs
        }
        sections = ["# Raw Memories", ""]
        summaries_dir = resolve_memory_path(root, "rollout_summaries")
        summaries_dir.mkdir(parents=True, exist_ok=True)
        expected_summaries: set[Path] = set()
        for output in sorted(outputs, key=lambda item: item.thread_id):
            record = records.get(output.thread_id)
            cwd = str(getattr(record, "workspace_root", "") or "")
            rollout_path = self._rollout_path(output.thread_id)
            updated_at = datetime.fromtimestamp(output.source_updated_at, UTC).isoformat()
            sections.extend(
                [
                    f"## Thread `{output.thread_id}`",
                    f"updated_at: {updated_at}",
                    f"cwd: {cwd}",
                    f"rollout_path: {rollout_path}",
                    f"rollout_summary_file: {_rollout_summary_file_stem(output)}.md",
                    "",
                    redact_secrets(output.raw_memory).strip(),
                    "",
                ]
            )
            summary_path = resolve_memory_path(
                summaries_dir, f"{_rollout_summary_file_stem(output)}.md"
            )
            expected_summaries.add(summary_path)
            summary = (
                f"thread_id: {output.thread_id}\n"
                f"updated_at: {updated_at}\n"
                f"rollout_path: {rollout_path}\n"
                f"cwd: {cwd}\n"
            )
            git_branch = str(getattr(record, "git_branch", "") or "")
            if git_branch:
                summary += f"git_branch: {git_branch}\n"
            summary += f"\n{redact_secrets(output.rollout_summary).strip()}\n"
            if _read_text(summary_path) != summary:
                atomic_write_text(summary_path, summary)
        for existing in summaries_dir.glob("*.md"):
            if existing not in expected_summaries:
                existing.unlink()
        raw_memories = (
            "\n".join(
                [
                    "# Raw Memories",
                    "",
                    "Merged stage-1 raw memories (stable ascending thread-id order):",
                    "",
                    *sections[2:],
                ]
            ).rstrip()
            + "\n"
            if outputs
            else "# Raw Memories\n\nNo raw memories yet.\n"
        )
        if self.version is MemoryVersion.V2:
            return ""
        raw_path = resolve_memory_path(root, "raw_memories.md")
        if _read_text(raw_path) != raw_memories:
            atomic_write_text(raw_path, raw_memories)
        return raw_memories

    def _diff_target_args(self, root: Path) -> tuple[str, ...]:
        result = self._git("rev-parse", "--verify", "HEAD", check=False, cwd=root)
        return ("HEAD",) if result.returncode == 0 else ()

    def _workspace_diff(self, memory_root: Path | None = None) -> str:
        root = self.memory_root if memory_root is None else memory_root
        diff_path = resolve_memory_path(root, PHASE2_WORKSPACE_DIFF_FILE)
        if diff_path.exists():
            diff_path.unlink()
        self._git("add", "-N", "--", ".", check=False, cwd=root)
        result = self._git(
            "diff",
            *self._diff_target_args(root),
            "--no-renames",
            "--no-ext-diff",
            "--no-color",
            "--",
            ".",
            check=False,
            cwd=root,
        )
        raw = result.stdout or ""
        encoded = raw.encode("utf-8", errors="replace")
        if len(encoded) <= PHASE2_DIFF_MAX_BYTES:
            return raw
        clipped = encoded[:PHASE2_DIFF_MAX_BYTES].decode("utf-8", errors="ignore")
        return clipped + "\n[workspace diff truncated at 4194304 bytes]\n"

    def _workspace_changes(self, memory_root: Path | None = None) -> list[tuple[str, str]]:
        root = self.memory_root if memory_root is None else memory_root
        diff_path = resolve_memory_path(root, PHASE2_WORKSPACE_DIFF_FILE)
        if diff_path.exists():
            diff_path.unlink()
        self._git("add", "-N", "--", ".", check=False, cwd=root)
        result = self._git(
            "diff",
            *self._diff_target_args(root),
            "--name-status",
            "--no-renames",
            "--no-ext-diff",
            "--no-color",
            "--",
            ".",
            check=False,
            cwd=root,
        )
        changes: list[tuple[str, str]] = []
        for line in (result.stdout or "").splitlines():
            status, _, path = line.partition("\t")
            if status and path:
                changes.append((status[0], path))
        return changes

    @staticmethod
    def _render_workspace_diff(
        changes: tuple[tuple[str, str], ...],
        diff: str,
    ) -> str:
        rendered = (
            "# Memory Workspace Diff\n\n"
            "Generated by MiniCode before Phase 2 memory consolidation. "
            "Read this file first and do not edit it.\n\n"
            "## Status\n"
        )
        if not changes:
            return rendered + "- none\n"
        rendered += "".join(f"- {status} {path}\n" for status, path in changes)
        rendered += "\n## Diff\n\n```diff\n"
        rendered += diff
        if diff and not diff.endswith("\n"):
            rendered += "\n"
        return rendered + "```\n"

    async def _consolidate_phase2(self, memory_root: Path) -> None:
        from backend.llm.gcp import memory_consolidation_adapter
        async with memory_consolidation_adapter(
            self.llm,
            model_override=getattr(self.settings, "consolidation_model", None),
            service_tier=getattr(self.settings, "consolidation_service_tier", None),
        ) as llm:
            await run_memory_consolidation_agent(
                llm=llm,
                memory_root=memory_root,
                prompt=build_consolidation_prompt(memory_root, version=self.version),
                token_budget=self.token_budget,
            )

    @staticmethod
    def _phase2_inputs(memory_root: Path) -> dict[str, bytes]:
        inputs: dict[str, bytes] = {}
        for name in ("raw_memories.md", "rollout_summaries", "extensions"):
            source = resolve_memory_path(memory_root, name)
            paths = source.rglob("*") if source.is_dir() else (source,)
            for path in paths:
                if path.is_file():
                    relative = path.relative_to(memory_root)
                    inputs[relative.as_posix()] = resolve_memory_path(memory_root, relative).read_bytes()
        return inputs

    def _commit_phase2_artifacts(
        self,
        claim: JobClaim,
        outputs: list[Stage1Output],
        staged: Path,
    ) -> bool:
        self._commit_git_baseline(staged)
        lock = self.file_memory.reset_lock
        try:
            with lock.acquire(timeout=5.0):
                if not self.store.owns_phase2(claim):
                    return False
                if not self._outputs_still_eligible(outputs):
                    raise MemoryGenerationError("Phase 2 selection changed during consolidation")
                if self._phase2_inputs(self.memory_root) != self._phase2_inputs(staged):
                    raise MemoryGenerationError("Phase 2 source files changed during consolidation")
                if not self._artifacts_valid(staged):
                    raise MemoryGenerationError("Phase 2 artifacts failed validation")
                # The DB is closed here and every job/note mutation shares the
                # reset lock. Keep its current claim in the published tree.
                for database in self.memory_root.glob(f"{MEMORY_DB_NAME}*"):
                    shutil.copy2(database, staged / database.name)
                previous = staged.with_name(f"{staged.name}.previous")
                self.memory_root.replace(previous)
                try:
                    staged.replace(self.memory_root)
                    if not self.store.complete_phase2(claim, outputs):
                        raise MemoryGenerationError("Phase 2 ownership changed before publication")
                except BaseException:
                    if self.memory_root.exists():
                        self.memory_root.replace(staged)
                    previous.replace(self.memory_root)
                    raise
        except FileLockTimeout as exc:
            raise MemoryGenerationError("Timed out waiting for the memory reset lock") from exc
        try:
            shutil.rmtree(previous, onerror=_remove_readonly_git_path)
        except OSError:
            logger.warning("Published memories, but old tree cleanup failed: %s", previous, exc_info=True)
        return True

    def _commit_phase2_without_changes(
        self,
        claim: JobClaim,
        outputs: list[Stage1Output],
    ) -> bool:
        lock = self.file_memory.reset_lock
        try:
            with lock.acquire(timeout=5.0):
                if not self.store.owns_phase2(claim) or not self._artifacts_valid():
                    return False
                if not self._outputs_still_eligible(outputs):
                    raise MemoryGenerationError("Phase 2 selection changed before commit")
                return self.store.complete_phase2(
                    claim,
                    outputs,
                )
        except FileLockTimeout as exc:
            raise MemoryGenerationError("Timed out waiting for the memory reset lock") from exc

    def _commit_git_baseline(self, memory_root: Path) -> None:
        git_path = resolve_memory_path(memory_root, ".git")
        diff_path = resolve_memory_path(memory_root, PHASE2_WORKSPACE_DIFF_FILE)
        if diff_path.exists():
            diff_path.unlink()
        if git_path.is_dir():
            shutil.rmtree(git_path, onerror=_remove_readonly_git_path)
        elif git_path.exists():
            git_path.unlink()
        self._git("init", "--quiet", cwd=memory_root)
        self._git("config", "user.name", "MiniCode Memory", cwd=memory_root)
        self._git("config", "user.email", "memory@minicode.local", cwd=memory_root)
        self._git("add", "-A", cwd=memory_root)
        self._git("commit", "--quiet", "--allow-empty", "-m", "memory baseline", cwd=memory_root)

    def _artifacts_valid(self, memory_root: Path | None = None) -> bool:
        root = self.memory_root if memory_root is None else memory_root
        if self.version is MemoryVersion.V1 and not resolve_memory_path(root, "MEMORY.md").is_file():
            return False
        summary = _read_text(resolve_memory_path(root, "memory_summary.md"))
        return valid_v2_summary(summary) if self.version is MemoryVersion.V2 else summary.splitlines()[:1] == ["v1"]

    def _git(self, *args: str, check: bool = True, cwd: Path | None = None) -> subprocess.CompletedProcess[str]:
        root = self.memory_root if cwd is None else cwd
        environment = sanitized_git_env(root)
        environment.update(
            {
                "GIT_AUTHOR_NAME": "MiniCode Memory",
                "GIT_AUTHOR_EMAIL": "memory@minicode.local",
                "GIT_COMMITTER_NAME": "MiniCode Memory",
                "GIT_COMMITTER_EMAIL": "memory@minicode.local",
            }
        )
        result = subprocess.run(
            ["git", *args],
            cwd=root,
            env=environment,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=20,
            check=False,
        )
        if check and result.returncode != 0:
            detail = (result.stderr or result.stdout or "git failed").strip()
            raise MemoryGenerationError(f"git {' '.join(args)} failed: {detail[:500]}")
        return result


def _parse_exact_json(raw: Any, expected_keys: set[str]) -> dict[str, Any]:
    text = str(raw or "").strip()
    try:
        payload = json.loads(text)
    except json.JSONDecodeError as exc:
        raise MemoryGenerationError("Memory model returned invalid JSON") from exc
    if not isinstance(payload, dict) or set(payload) != expected_keys:
        raise MemoryGenerationError(
            f"Memory model must return exactly {sorted(expected_keys)}"
        )
    return payload


def _sanitize_rollout_value(value: Any) -> Any:
    if isinstance(value, dict):
        cleaned: dict[str, Any] = {}
        for raw_key, raw_item in value.items():
            key = str(raw_key)
            if key.lower() in {
                "data",
                "base64",
                "providerraw",
                "provider_raw",
                "reasoning",
                "thinking",
            }:
                cleaned[key] = "[OMITTED]"
            else:
                cleaned[key] = _sanitize_rollout_value(raw_item)
        return cleaned
    if isinstance(value, list):
        return [_sanitize_rollout_value(item) for item in value]
    if isinstance(value, (str, int, float, bool)) or value is None:
        return value
    return str(value)


def _head_tail(value: str, max_chars: int) -> str:
    text = str(value or "")
    limit = max(0, int(max_chars))
    if len(text) <= limit:
        return text
    if limit < 80:
        return text[:limit]
    marker = "\n...[MIDDLE_TRUNCATED]...\n"
    remaining = limit - len(marker)
    head = remaining * 3 // 5
    return text[:head] + marker + text[-(remaining - head) :]


def _rollout_summary_file_stem(output: Stage1Output) -> str:
    thread_id = str(output.thread_id)
    timestamp = datetime.fromtimestamp(output.source_updated_at, UTC)
    try:
        thread_uuid = uuid.UUID(thread_id)
    except ValueError:
        short_hash_seed = 0
        for byte in thread_id.encode("utf-8"):
            short_hash_seed = ((short_hash_seed * 31) + byte) & 0xFFFF_FFFF
    else:
        short_hash_seed = thread_uuid.int & 0xFFFF_FFFF
        if thread_uuid.version == 7:
            unix_millis = thread_uuid.int >> 80
            timestamp = datetime.fromtimestamp(unix_millis / 1000, UTC)
        elif thread_uuid.version == 1:
            unix_seconds = (thread_uuid.time - 0x01B21DD213814000) / 10_000_000
            timestamp = datetime.fromtimestamp(unix_seconds, UTC)

    alphabet = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ"
    short_hash_value = short_hash_seed % 14_776_336
    short_hash_chars = ["0"] * 4
    for index in range(3, -1, -1):
        short_hash_chars[index] = alphabet[short_hash_value % len(alphabet)]
        short_hash_value //= len(alphabet)
    file_prefix = f"{timestamp.strftime('%Y-%m-%dT%H-%M-%S')}-{''.join(short_hash_chars)}"

    raw_slug = output.rollout_slug
    if raw_slug is None:
        return file_prefix
    slug = "".join(
        char.lower() if char.isascii() and char.isalnum() else "_"
        for char in str(raw_slug)
    )[:60].rstrip("_")
    return f"{file_prefix}-{slug}" if slug else file_prefix


def _read_text(path: Path) -> str:
    try:
        return path.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError):
        return ""


def _remove_readonly_git_path(function: Any, path: str, _error: Any) -> None:
    os_path = Path(path)
    os_path.chmod(os_path.stat().st_mode | stat.S_IWRITE)
    function(path)
