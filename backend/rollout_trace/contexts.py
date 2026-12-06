"""1:1 Codex `rollout-trace` producer contexts for threads, inference, compaction, code cells, tools, and MCP."""
from __future__ import annotations

import logging
import uuid
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any

from backend.rollout_trace.models import (
    CodeCellRuntimeStatus,
    ExecutionStatus,
    RawPayloadKind,
    RawPayloadRef,
    RawTraceEventContext,
    RolloutStatus,
    RolloutTraceError,
)
from backend.rollout_trace.writer import TraceWriter, resolve_rollout_trace_root

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class ThreadStartedTraceMetadata:
    thread_id: str
    agent_path: str = "/root"
    task_name: str | None = None
    nickname: str | None = None
    agent_role: str | None = None
    session_source: dict[str, Any] | str = "user"
    cwd: str = ""
    rollout_path: str | None = None
    model: str = ""
    provider_name: str = ""
    approval_policy: str = ""
    sandbox_policy: str = ""

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


class ThreadTraceContext:
    """No-op-capable handle for recording one thread inside a rollout trace bundle."""

    def __init__(
        self,
        *,
        writer: TraceWriter | None = None,
        root_thread_id: str = "",
        thread_id: str = "",
    ) -> None:
        self._writer = writer
        self._root_thread_id = root_thread_id
        self._thread_id = thread_id

    @classmethod
    def disabled(cls) -> ThreadTraceContext:
        return cls()

    @property
    def is_enabled(self) -> bool:
        return self._writer is not None

    @property
    def bundle_dir(self) -> Path | None:
        return self._writer.bundle_dir if self._writer is not None else None

    @property
    def writer(self) -> TraceWriter | None:
        return self._writer

    @classmethod
    def start_root(
        cls,
        metadata: ThreadStartedTraceMetadata,
        *,
        trace_id: str | None = None,
        rollout_id: str | None = None,
    ) -> ThreadTraceContext:
        root = resolve_rollout_trace_root()
        if root is None:
            return cls.disabled()
        return cls.start_root_in_root(
            root,
            metadata,
            trace_id=trace_id,
            rollout_id=rollout_id,
        )

    @classmethod
    def start_root_in_root(
        cls,
        root: Path | str,
        metadata: ThreadStartedTraceMetadata,
        *,
        trace_id: str | None = None,
        rollout_id: str | None = None,
    ) -> ThreadTraceContext:
        resolved_trace_id = trace_id or f"trace-{uuid.uuid4().hex}"
        resolved_rollout_id = rollout_id or metadata.thread_id
        bundle_dir = Path(root).expanduser().resolve() / f"{resolved_rollout_id}-{resolved_trace_id[:12]}"
        writer = TraceWriter.create(
            bundle_dir,
            trace_id=resolved_trace_id,
            rollout_id=resolved_rollout_id,
            root_thread_id=metadata.thread_id,
        )
        writer.append(
            {
                "type": "rollout_started",
                "trace_id": resolved_trace_id,
                "root_thread_id": metadata.thread_id,
            }
        )
        return cls._start_thread(writer, metadata.thread_id, metadata)

    @classmethod
    def _start_thread(
        cls,
        writer: TraceWriter,
        root_thread_id: str,
        metadata: ThreadStartedTraceMetadata,
    ) -> ThreadTraceContext:
        ctx = cls(writer=writer, root_thread_id=root_thread_id, thread_id=metadata.thread_id)
        payload_ref = writer.write_json_payload(RawPayloadKind.SESSION_METADATA, metadata.to_dict())
        writer.append_with_context(
            RawTraceEventContext(thread_id=metadata.thread_id),
            {
                "type": "thread_started",
                "thread_id": metadata.thread_id,
                "agent_path": metadata.agent_path,
                "metadata_payload": payload_ref.to_dict(),
            },
        )
        writer.check()
        return ctx

    def start_child_thread_trace(self, metadata: ThreadStartedTraceMetadata) -> ThreadTraceContext:
        if self._writer is None:
            return ThreadTraceContext.disabled()
        return ThreadTraceContext._start_thread(self._writer, self._root_thread_id, metadata)

    def resume_child_thread_trace(self, thread_id: str) -> ThreadTraceContext:
        if self._writer is None:
            return ThreadTraceContext.disabled()
        self._writer.append_with_context(
            RawTraceEventContext(thread_id=thread_id),
            {"type": "thread_resumed", "thread_id": thread_id},
        )
        return ThreadTraceContext(
            writer=self._writer,
            root_thread_id=self._root_thread_id,
            thread_id=thread_id,
        )

    def record_turn_started(self, codex_turn_id: str) -> None:
        if self._writer is None:
            return
        self._writer.append_with_context(
            RawTraceEventContext(thread_id=self._thread_id, codex_turn_id=codex_turn_id),
            {
                "type": "codex_turn_started",
                "codex_turn_id": codex_turn_id,
                "thread_id": self._thread_id,
            },
        )

    def record_turn_ended(self, codex_turn_id: str, status: ExecutionStatus | str) -> None:
        if self._writer is None:
            return
        resolved_status = ExecutionStatus.parse(status)
        self._writer.append_with_context(
            RawTraceEventContext(thread_id=self._thread_id, codex_turn_id=codex_turn_id),
            {
                "type": "codex_turn_ended",
                "codex_turn_id": codex_turn_id,
                "status": resolved_status.value,
            },
        )

    def record_history_item_accepted(self, item_id: str, *, codex_turn_id: str | None = None) -> None:
        if self._writer is None:
            return
        self._writer.append_with_context(
            RawTraceEventContext(thread_id=self._thread_id, codex_turn_id=codex_turn_id),
            {"type": "history_item_accepted", "item_id": item_id},
        )

    def record_protocol_event(
        self,
        event_type: str,
        event_body: Any,
        *,
        codex_turn_id: str | None = None,
    ) -> None:
        if self._writer is None:
            return
        try:
            ref = self._writer.write_json_payload(RawPayloadKind.PROTOCOL_EVENT, event_body)
            self._writer.append_with_context(
                RawTraceEventContext(thread_id=self._thread_id, codex_turn_id=codex_turn_id),
                {
                    "type": "protocol_event_observed",
                    "event_type": event_type,
                    "event_payload": ref.to_dict(),
                },
            )
        except RolloutTraceError:
            pass

    def record_stdin_target(self, codex_turn_id: str, tool_call_id: str, exec_tool_call_id: str) -> None:
        if self._writer is None:
            return
        self._writer.append_with_context(
            RawTraceEventContext(thread_id=self._thread_id, codex_turn_id=codex_turn_id),
            {
                "type": "stdin_target_resolved",
                "tool_call_id": tool_call_id,
                "exec_tool_call_id": exec_tool_call_id,
            },
        )

    def record_agent_result(
        self,
        *,
        edge_id: str,
        child_thread_id: str,
        child_codex_turn_id: str,
        parent_thread_id: str,
        message: str,
        carried_payload: Any | None = None,
    ) -> None:
        if self._writer is None:
            return
        payload_ref = (
            self._writer.write_json_payload(RawPayloadKind.AGENT_RESULT, carried_payload)
            if carried_payload is not None
            else None
        )
        self._writer.append_with_context(
            RawTraceEventContext(thread_id=parent_thread_id, codex_turn_id=child_codex_turn_id),
            {
                "type": "agent_result_observed",
                "edge_id": edge_id,
                "child_thread_id": child_thread_id,
                "child_codex_turn_id": child_codex_turn_id,
                "parent_thread_id": parent_thread_id,
                "message": message,
                "carried_payload": payload_ref.to_dict() if payload_ref is not None else None,
            },
        )

    def inference_context(self, codex_turn_id: str) -> InferenceTraceContext:
        return InferenceTraceContext(self._writer, self._thread_id, codex_turn_id)

    def compaction_context(self, codex_turn_id: str, compaction_id: str | None = None) -> CompactionTraceContext:
        return CompactionTraceContext(
            self._writer,
            self._thread_id,
            codex_turn_id,
            compaction_id or f"compaction-{uuid.uuid4().hex[:12]}",
        )

    def code_cell_context(self, codex_turn_id: str) -> CodeCellTraceContext:
        return CodeCellTraceContext(self._writer, self._thread_id, codex_turn_id)

    def tool_dispatch_context(self, codex_turn_id: str) -> ToolDispatchTraceContext:
        return ToolDispatchTraceContext(self._writer, self._thread_id, codex_turn_id)

    def record_ended(self, status: RolloutStatus | str) -> None:
        if self._writer is None:
            return
        resolved = RolloutStatus.parse(status)
        try:
            self._writer.append_with_context(
                RawTraceEventContext(thread_id=self._thread_id),
                {
                    "type": "thread_ended",
                    "thread_id": self._thread_id,
                    "status": resolved.value,
                },
            )
            if self._thread_id == self._root_thread_id:
                self._writer.append(
                    {
                        "type": "rollout_ended",
                        "status": resolved.value,
                    }
                )
        except RolloutTraceError:
            pass

    def close(self) -> None:
        if self._writer is not None and self._thread_id == self._root_thread_id:
            self._writer.close()


class InferenceTraceAttempt:
    def __init__(self, writer: TraceWriter | None, thread_id: str, codex_turn_id: str, inference_call_id: str) -> None:
        self._writer = writer
        self._thread_id = thread_id
        self._codex_turn_id = codex_turn_id
        self.inference_call_id = inference_call_id

    def record_completed(
        self,
        *,
        response_payload: Any,
        response_id: str | None = None,
        upstream_request_id: str | None = None,
    ) -> None:
        if self._writer is None:
            return
        ref = self._writer.write_json_payload(RawPayloadKind.INFERENCE_RESPONSE, response_payload)
        self._writer.append_with_context(
            RawTraceEventContext(thread_id=self._thread_id, codex_turn_id=self._codex_turn_id),
            {
                "type": "inference_completed",
                "inference_call_id": self.inference_call_id,
                "response_id": response_id,
                "upstream_request_id": upstream_request_id,
                "response_payload": ref.to_dict(),
            },
        )

    def record_failed(
        self,
        *,
        error: str,
        upstream_request_id: str | None = None,
        partial_response_payload: Any | None = None,
    ) -> None:
        if self._writer is None:
            return
        ref = (
            self._writer.write_json_payload(RawPayloadKind.INFERENCE_RESPONSE, partial_response_payload)
            if partial_response_payload is not None
            else None
        )
        self._writer.append_with_context(
            RawTraceEventContext(thread_id=self._thread_id, codex_turn_id=self._codex_turn_id),
            {
                "type": "inference_failed",
                "inference_call_id": self.inference_call_id,
                "upstream_request_id": upstream_request_id,
                "error": error,
                "partial_response_payload": ref.to_dict() if ref is not None else None,
            },
        )

    def record_cancelled(
        self,
        *,
        reason: str,
        upstream_request_id: str | None = None,
        partial_response_payload: Any | None = None,
    ) -> None:
        if self._writer is None:
            return
        ref = (
            self._writer.write_json_payload(RawPayloadKind.INFERENCE_RESPONSE, partial_response_payload)
            if partial_response_payload is not None
            else None
        )
        self._writer.append_with_context(
            RawTraceEventContext(thread_id=self._thread_id, codex_turn_id=self._codex_turn_id),
            {
                "type": "inference_cancelled",
                "inference_call_id": self.inference_call_id,
                "upstream_request_id": upstream_request_id,
                "reason": reason,
                "partial_response_payload": ref.to_dict() if ref is not None else None,
            },
        )


class InferenceTraceContext:
    def __init__(self, writer: TraceWriter | None, thread_id: str, codex_turn_id: str) -> None:
        self._writer = writer
        self._thread_id = thread_id
        self._codex_turn_id = codex_turn_id

    def start_attempt(
        self,
        *,
        model: str,
        provider_name: str,
        request_payload: Any,
        inference_call_id: str | None = None,
    ) -> InferenceTraceAttempt:
        call_id = inference_call_id or f"inference-{uuid.uuid4().hex[:12]}"
        if self._writer is None:
            return InferenceTraceAttempt(None, self._thread_id, self._codex_turn_id, call_id)
        ref = self._writer.write_json_payload(RawPayloadKind.INFERENCE_REQUEST, request_payload)
        self._writer.append_with_context(
            RawTraceEventContext(thread_id=self._thread_id, codex_turn_id=self._codex_turn_id),
            {
                "type": "inference_started",
                "inference_call_id": call_id,
                "thread_id": self._thread_id,
                "codex_turn_id": self._codex_turn_id,
                "model": model,
                "provider_name": provider_name,
                "request_payload": ref.to_dict(),
            },
        )
        return InferenceTraceAttempt(self._writer, self._thread_id, self._codex_turn_id, call_id)


class CompactionTraceAttempt:
    def __init__(
        self,
        writer: TraceWriter | None,
        thread_id: str,
        codex_turn_id: str,
        compaction_id: str,
        compaction_request_id: str,
    ) -> None:
        self._writer = writer
        self._thread_id = thread_id
        self._codex_turn_id = codex_turn_id
        self.compaction_id = compaction_id
        self.compaction_request_id = compaction_request_id

    def record_completed(self, response_payload: Any) -> None:
        if self._writer is None:
            return
        ref = self._writer.write_json_payload(RawPayloadKind.COMPACTION_RESPONSE, response_payload)
        self._writer.append_with_context(
            RawTraceEventContext(thread_id=self._thread_id, codex_turn_id=self._codex_turn_id),
            {
                "type": "compaction_request_completed",
                "compaction_id": self.compaction_id,
                "compaction_request_id": self.compaction_request_id,
                "response_payload": ref.to_dict(),
            },
        )

    def record_failed(self, error: str) -> None:
        if self._writer is None:
            return
        self._writer.append_with_context(
            RawTraceEventContext(thread_id=self._thread_id, codex_turn_id=self._codex_turn_id),
            {
                "type": "compaction_request_failed",
                "compaction_id": self.compaction_id,
                "compaction_request_id": self.compaction_request_id,
                "error": error,
            },
        )


class CompactionTraceContext:
    def __init__(self, writer: TraceWriter | None, thread_id: str, codex_turn_id: str, compaction_id: str) -> None:
        self._writer = writer
        self._thread_id = thread_id
        self._codex_turn_id = codex_turn_id
        self.compaction_id = compaction_id

    def start_request(
        self,
        *,
        model: str,
        provider_name: str,
        request_payload: Any,
        compaction_request_id: str | None = None,
    ) -> CompactionTraceAttempt:
        req_id = compaction_request_id or f"compaction-req-{uuid.uuid4().hex[:12]}"
        if self._writer is None:
            return CompactionTraceAttempt(None, self._thread_id, self._codex_turn_id, self.compaction_id, req_id)
        ref = self._writer.write_json_payload(RawPayloadKind.COMPACTION_REQUEST, request_payload)
        self._writer.append_with_context(
            RawTraceEventContext(thread_id=self._thread_id, codex_turn_id=self._codex_turn_id),
            {
                "type": "compaction_request_started",
                "compaction_id": self.compaction_id,
                "compaction_request_id": req_id,
                "thread_id": self._thread_id,
                "codex_turn_id": self._codex_turn_id,
                "model": model,
                "provider_name": provider_name,
                "request_payload": ref.to_dict(),
            },
        )
        return CompactionTraceAttempt(self._writer, self._thread_id, self._codex_turn_id, self.compaction_id, req_id)

    def record_installed(self, checkpoint_payload: Any) -> None:
        if self._writer is None:
            return
        ref = self._writer.write_json_payload(RawPayloadKind.COMPACTION_CHECKPOINT, checkpoint_payload)
        self._writer.append_with_context(
            RawTraceEventContext(thread_id=self._thread_id, codex_turn_id=self._codex_turn_id),
            {
                "type": "compaction_installed",
                "compaction_id": self.compaction_id,
                "checkpoint_payload": ref.to_dict(),
            },
        )


class CodeCellTraceContext:
    def __init__(self, writer: TraceWriter | None, thread_id: str, codex_turn_id: str) -> None:
        self._writer = writer
        self._thread_id = thread_id
        self._codex_turn_id = codex_turn_id

    def record_started(self, *, runtime_cell_id: str, model_visible_call_id: str, source_js: str) -> None:
        if self._writer is None:
            return
        self._writer.append_with_context(
            RawTraceEventContext(thread_id=self._thread_id, codex_turn_id=self._codex_turn_id),
            {
                "type": "code_cell_started",
                "runtime_cell_id": runtime_cell_id,
                "model_visible_call_id": model_visible_call_id,
                "source_js": source_js,
            },
        )

    def record_initial_response(
        self,
        *,
        runtime_cell_id: str,
        status: CodeCellRuntimeStatus | str,
        response_payload: Any | None = None,
    ) -> None:
        if self._writer is None:
            return
        resolved = CodeCellRuntimeStatus.parse(status)
        ref = (
            self._writer.write_json_payload(RawPayloadKind.TOOL_RESULT, response_payload)
            if response_payload is not None
            else None
        )
        self._writer.append_with_context(
            RawTraceEventContext(thread_id=self._thread_id, codex_turn_id=self._codex_turn_id),
            {
                "type": "code_cell_initial_response",
                "runtime_cell_id": runtime_cell_id,
                "status": resolved.value,
                "response_payload": ref.to_dict() if ref is not None else None,
            },
        )

    def record_ended(
        self,
        *,
        runtime_cell_id: str,
        status: CodeCellRuntimeStatus | str,
        response_payload: Any | None = None,
    ) -> None:
        if self._writer is None:
            return
        resolved = CodeCellRuntimeStatus.parse(status)
        ref = (
            self._writer.write_json_payload(RawPayloadKind.TOOL_RESULT, response_payload)
            if response_payload is not None
            else None
        )
        self._writer.append_with_context(
            RawTraceEventContext(thread_id=self._thread_id, codex_turn_id=self._codex_turn_id),
            {
                "type": "code_cell_ended",
                "runtime_cell_id": runtime_cell_id,
                "status": resolved.value,
                "response_payload": ref.to_dict() if ref is not None else None,
            },
        )


@dataclass(frozen=True)
class McpCallTraceContext:
    tool_call_id: str
    mcp_call_id: str


class ToolDispatchTraceContext:
    def __init__(self, writer: TraceWriter | None, thread_id: str, codex_turn_id: str) -> None:
        self._writer = writer
        self._thread_id = thread_id
        self._codex_turn_id = codex_turn_id

    def record_started(
        self,
        *,
        tool_call_id: str,
        kind: dict[str, Any],
        summary: dict[str, Any],
        requester: dict[str, Any] | None = None,
        model_visible_call_id: str | None = None,
        code_mode_runtime_tool_id: str | None = None,
        invocation_payload: Any | None = None,
    ) -> None:
        if self._writer is None:
            return
        ref = (
            self._writer.write_json_payload(RawPayloadKind.TOOL_INVOCATION, invocation_payload)
            if invocation_payload is not None
            else None
        )
        self._writer.append_with_context(
            RawTraceEventContext(thread_id=self._thread_id, codex_turn_id=self._codex_turn_id),
            {
                "type": "tool_call_started",
                "tool_call_id": tool_call_id,
                "model_visible_call_id": model_visible_call_id,
                "code_mode_runtime_tool_id": code_mode_runtime_tool_id,
                "requester": requester or {"type": "model"},
                "kind": kind,
                "summary": summary,
                "invocation_payload": ref.to_dict() if ref is not None else None,
            },
        )

    def assign_mcp_correlation(self, tool_call_id: str, mcp_call_id: str | None = None) -> McpCallTraceContext:
        assigned = mcp_call_id or str(uuid.uuid4())
        if self._writer is not None:
            self._writer.append_with_context(
                RawTraceEventContext(thread_id=self._thread_id, codex_turn_id=self._codex_turn_id),
                {
                    "type": "mcp_tool_call_correlation_assigned",
                    "tool_call_id": tool_call_id,
                    "mcp_call_id": assigned,
                },
            )
        return McpCallTraceContext(tool_call_id=tool_call_id, mcp_call_id=assigned)

    def record_runtime_started(
        self,
        *,
        tool_call_id: str,
        kind: dict[str, Any],
        runtime_payload: Any,
    ) -> RawPayloadRef | None:
        if self._writer is None:
            return None
        ref = self._writer.write_json_payload(RawPayloadKind.TOOL_RUNTIME_EVENT, runtime_payload)
        self._writer.append_with_context(
            RawTraceEventContext(thread_id=self._thread_id, codex_turn_id=self._codex_turn_id),
            {
                "type": "tool_call_runtime_started",
                "tool_call_id": tool_call_id,
                "kind": kind,
                "runtime_payload": ref.to_dict(),
            },
        )
        return ref

    def record_runtime_ended(
        self,
        *,
        tool_call_id: str,
        status: ExecutionStatus | str,
        runtime_payload: Any,
    ) -> RawPayloadRef | None:
        if self._writer is None:
            return None
        resolved = ExecutionStatus.parse(status)
        ref = self._writer.write_json_payload(RawPayloadKind.TOOL_RUNTIME_EVENT, runtime_payload)
        self._writer.append_with_context(
            RawTraceEventContext(thread_id=self._thread_id, codex_turn_id=self._codex_turn_id),
            {
                "type": "tool_call_runtime_ended",
                "tool_call_id": tool_call_id,
                "status": resolved.value,
                "runtime_payload": ref.to_dict(),
            },
        )
        return ref

    def record_ended(
        self,
        *,
        tool_call_id: str,
        status: ExecutionStatus | str,
        result_payload: Any | None = None,
    ) -> None:
        if self._writer is None:
            return
        resolved = ExecutionStatus.parse(status)
        ref = (
            self._writer.write_json_payload(RawPayloadKind.TOOL_RESULT, result_payload)
            if result_payload is not None
            else None
        )
        self._writer.append_with_context(
            RawTraceEventContext(thread_id=self._thread_id, codex_turn_id=self._codex_turn_id),
            {
                "type": "tool_call_ended",
                "tool_call_id": tool_call_id,
                "status": resolved.value,
                "result_payload": ref.to_dict() if ref is not None else None,
            },
        )
