"""1:1 Codex `rollout-trace` data models, schema constants, and bundle manifest types."""
from __future__ import annotations

from dataclasses import asdict, dataclass, field
from enum import Enum
from typing import Any

MANIFEST_FILE_NAME = "manifest.json"
RAW_EVENT_LOG_FILE_NAME = "trace.jsonl"
PAYLOADS_DIR_NAME = "payloads"
REDUCED_STATE_FILE_NAME = "state.json"

TRACE_MANIFEST_SCHEMA_VERSION = 2
REDUCED_TRACE_SCHEMA_VERSION = 2
RAW_TRACE_EVENT_SCHEMA_VERSION = 2

CODEX_ROLLOUT_TRACE_ROOT_ENV = "CODEX_ROLLOUT_TRACE_ROOT"
MINICODE_ROLLOUT_TRACE_ROOT_ENV = "MINICODE_ROLLOUT_TRACE_ROOT"


class RolloutTraceError(ValueError):
    """Error raised during trace bundle recording or deterministic replay."""


class RawPayloadKind(str, Enum):
    INFERENCE_REQUEST = "inference_request"
    INFERENCE_RESPONSE = "inference_response"
    COMPACTION_REQUEST = "compaction_request"
    COMPACTION_CHECKPOINT = "compaction_checkpoint"
    COMPACTION_RESPONSE = "compaction_response"
    TOOL_INVOCATION = "tool_invocation"
    TOOL_RESULT = "tool_result"
    TOOL_RUNTIME_EVENT = "tool_runtime_event"
    TERMINAL_RUNTIME_EVENT = "terminal_runtime_event"
    PROTOCOL_EVENT = "protocol_event"
    SESSION_METADATA = "session_metadata"
    AGENT_RESULT = "agent_result"

    @classmethod
    def parse(cls, value: RawPayloadKind | str | dict[str, Any]) -> RawPayloadKind:
        if isinstance(value, cls):
            return value
        if isinstance(value, dict) and isinstance(value.get("type"), str):
            value = value["type"]
        if not isinstance(value, str):
            raise RolloutTraceError(f"invalid RawPayloadKind: {value!r}")
        normalized = value.strip().lower()
        for member in cls:
            if member.value == normalized:
                return member
        raise RolloutTraceError(f"unknown RawPayloadKind: {value!r}")


class RolloutStatus(str, Enum):
    RUNNING = "running"
    COMPLETED = "completed"
    FAILED = "failed"
    ABORTED = "aborted"

    @classmethod
    def parse(cls, value: RolloutStatus | str) -> RolloutStatus:
        if isinstance(value, cls):
            return value
        if not isinstance(value, str):
            raise RolloutTraceError(f"invalid RolloutStatus: {value!r}")
        normalized = value.strip().lower()
        for member in cls:
            if member.value == normalized:
                return member
        raise RolloutTraceError(f"unknown RolloutStatus: {value!r}")


class ExecutionStatus(str, Enum):
    RUNNING = "running"
    COMPLETED = "completed"
    FAILED = "failed"
    CANCELLED = "cancelled"
    ABORTED = "aborted"

    @classmethod
    def parse(cls, value: ExecutionStatus | str) -> ExecutionStatus:
        if isinstance(value, cls):
            return value
        if not isinstance(value, str):
            raise RolloutTraceError(f"invalid ExecutionStatus: {value!r}")
        normalized = value.strip().lower()
        for member in cls:
            if member.value == normalized:
                return member
        raise RolloutTraceError(f"unknown ExecutionStatus: {value!r}")


class CodeCellRuntimeStatus(str, Enum):
    STARTING = "starting"
    RUNNING = "running"
    YIELDED = "yielded"
    COMPLETED = "completed"
    FAILED = "failed"
    TERMINATED = "terminated"

    @classmethod
    def parse(cls, value: CodeCellRuntimeStatus | str) -> CodeCellRuntimeStatus:
        if isinstance(value, cls):
            return value
        if not isinstance(value, str):
            raise RolloutTraceError(f"invalid CodeCellRuntimeStatus: {value!r}")
        normalized = value.strip().lower()
        for member in cls:
            if member.value == normalized:
                return member
        raise RolloutTraceError(f"unknown CodeCellRuntimeStatus: {value!r}")


@dataclass(frozen=True)
class RawPayloadRef:
    raw_payload_id: str
    kind: RawPayloadKind
    path: str

    def to_dict(self) -> dict[str, Any]:
        return {
            "raw_payload_id": self.raw_payload_id,
            "kind": {"type": self.kind.value},
            "path": self.path,
        }

    @classmethod
    def from_dict(cls, raw: Any) -> RawPayloadRef:
        if isinstance(raw, cls):
            return raw
        if not isinstance(raw, dict):
            raise RolloutTraceError("raw payload ref must be an object")
        raw_payload_id = str(raw.get("raw_payload_id") or "").strip()
        path = str(raw.get("path") or "").strip()
        if not raw_payload_id or not path:
            raise RolloutTraceError("raw payload ref missing raw_payload_id or path")
        return cls(
            raw_payload_id=raw_payload_id,
            kind=RawPayloadKind.parse(raw.get("kind")),
            path=path,
        )


@dataclass(frozen=True)
class TraceBundleManifest:
    schema_version: int
    trace_id: str
    rollout_id: str
    root_thread_id: str
    started_at_unix_ms: int
    raw_event_log: str = RAW_EVENT_LOG_FILE_NAME
    payloads_dir: str = PAYLOADS_DIR_NAME

    @classmethod
    def new(
        cls,
        *,
        trace_id: str,
        rollout_id: str,
        root_thread_id: str,
        started_at_unix_ms: int,
    ) -> TraceBundleManifest:
        return cls(
            schema_version=TRACE_MANIFEST_SCHEMA_VERSION,
            trace_id=trace_id,
            rollout_id=rollout_id,
            root_thread_id=root_thread_id,
            started_at_unix_ms=started_at_unix_ms,
        )

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)

    @classmethod
    def from_dict(cls, raw: Any) -> TraceBundleManifest:
        if not isinstance(raw, dict):
            raise RolloutTraceError("manifest must be a JSON object")
        try:
            return cls(
                schema_version=int(raw["schema_version"]),
                trace_id=str(raw["trace_id"]),
                rollout_id=str(raw["rollout_id"]),
                root_thread_id=str(raw["root_thread_id"]),
                started_at_unix_ms=int(raw["started_at_unix_ms"]),
                raw_event_log=str(raw.get("raw_event_log") or RAW_EVENT_LOG_FILE_NAME),
                payloads_dir=str(raw.get("payloads_dir") or PAYLOADS_DIR_NAME),
            )
        except (KeyError, TypeError, ValueError) as exc:
            raise RolloutTraceError(f"invalid trace bundle manifest: {exc}") from exc


@dataclass(frozen=True)
class RawTraceEventContext:
    thread_id: str | None = None
    codex_turn_id: str | None = None


@dataclass(frozen=True)
class RawTraceEvent:
    schema_version: int
    seq: int
    wall_time_unix_ms: int
    rollout_id: str
    thread_id: str | None
    codex_turn_id: str | None
    payload: dict[str, Any]

    def to_dict(self) -> dict[str, Any]:
        return {
            "schema_version": self.schema_version,
            "seq": self.seq,
            "wall_time_unix_ms": self.wall_time_unix_ms,
            "rollout_id": self.rollout_id,
            "thread_id": self.thread_id,
            "codex_turn_id": self.codex_turn_id,
            "payload": self.payload,
        }

    @classmethod
    def from_dict(cls, raw: Any) -> RawTraceEvent:
        if not isinstance(raw, dict):
            raise RolloutTraceError("raw trace event must be a JSON object")
        payload = raw.get("payload")
        if not isinstance(payload, dict) or not isinstance(payload.get("type"), str):
            raise RolloutTraceError("raw trace event payload must be a tagged object with 'type'")
        try:
            return cls(
                schema_version=int(raw["schema_version"]),
                seq=int(raw["seq"]),
                wall_time_unix_ms=int(raw["wall_time_unix_ms"]),
                rollout_id=str(raw["rollout_id"]),
                thread_id=str(raw["thread_id"]) if raw.get("thread_id") is not None else None,
                codex_turn_id=str(raw["codex_turn_id"]) if raw.get("codex_turn_id") is not None else None,
                payload=payload,
            )
        except (KeyError, TypeError, ValueError) as exc:
            raise RolloutTraceError(f"invalid raw trace event: {exc}") from exc


@dataclass
class ExecutionWindow:
    started_at_unix_ms: int
    started_seq: int
    ended_at_unix_ms: int | None = None
    ended_seq: int | None = None
    status: ExecutionStatus = ExecutionStatus.RUNNING

    def to_dict(self) -> dict[str, Any]:
        return {
            "started_at_unix_ms": self.started_at_unix_ms,
            "started_seq": self.started_seq,
            "ended_at_unix_ms": self.ended_at_unix_ms,
            "ended_seq": self.ended_seq,
            "status": self.status.value,
        }


@dataclass
class AgentThread:
    thread_id: str
    agent_path: str
    nickname: str | None
    origin: dict[str, Any]
    execution: ExecutionWindow
    default_model: str | None = None
    conversation_item_ids: list[str] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        return {
            "thread_id": self.thread_id,
            "agent_path": self.agent_path,
            "nickname": self.nickname,
            "origin": self.origin,
            "execution": self.execution.to_dict(),
            "default_model": self.default_model,
            "conversation_item_ids": list(self.conversation_item_ids),
        }


@dataclass
class CodexTurn:
    codex_turn_id: str
    thread_id: str
    execution: ExecutionWindow
    input_item_ids: list[str] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        return {
            "codex_turn_id": self.codex_turn_id,
            "thread_id": self.thread_id,
            "execution": self.execution.to_dict(),
            "input_item_ids": list(self.input_item_ids),
        }


@dataclass
class ConversationItem:
    item_id: str
    thread_id: str
    codex_turn_id: str | None
    kind: str
    role: str | None = None
    call_id: str | None = None
    name: str | None = None
    responses_item_id: str | None = None
    content: Any = None
    created_at_unix_ms: int = 0
    accepted_at_unix_ms: int | None = None
    accepted_seq: int | None = None
    producer: dict[str, Any] | None = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "item_id": self.item_id,
            "thread_id": self.thread_id,
            "codex_turn_id": self.codex_turn_id,
            "kind": self.kind,
            "role": self.role,
            "call_id": self.call_id,
            "name": self.name,
            "responses_item_id": self.responses_item_id,
            "content": self.content,
            "created_at_unix_ms": self.created_at_unix_ms,
            "accepted_at_unix_ms": self.accepted_at_unix_ms,
            "accepted_seq": self.accepted_seq,
            "producer": self.producer,
        }


@dataclass
class InferenceCall:
    inference_call_id: str
    thread_id: str
    codex_turn_id: str
    execution: ExecutionWindow
    model: str
    provider_name: str
    raw_request_payload_id: str
    response_id: str | None = None
    upstream_request_id: str | None = None
    request_item_ids: list[str] = field(default_factory=list)
    response_item_ids: list[str] = field(default_factory=list)
    tool_call_ids_started_by_response: list[str] = field(default_factory=list)
    usage: dict[str, Any] | None = None
    raw_response_payload_id: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "inference_call_id": self.inference_call_id,
            "thread_id": self.thread_id,
            "codex_turn_id": self.codex_turn_id,
            "execution": self.execution.to_dict(),
            "model": self.model,
            "provider_name": self.provider_name,
            "response_id": self.response_id,
            "upstream_request_id": self.upstream_request_id,
            "request_item_ids": list(self.request_item_ids),
            "response_item_ids": list(self.response_item_ids),
            "tool_call_ids_started_by_response": list(self.tool_call_ids_started_by_response),
            "usage": self.usage,
            "raw_request_payload_id": self.raw_request_payload_id,
            "raw_response_payload_id": self.raw_response_payload_id,
        }


@dataclass
class CodeCell:
    code_cell_id: str
    model_visible_call_id: str
    thread_id: str
    codex_turn_id: str
    source_item_id: str | None
    source_js: str
    execution: ExecutionWindow
    runtime_cell_id: str | None = None
    output_item_ids: list[str] = field(default_factory=list)
    runtime_status: CodeCellRuntimeStatus = CodeCellRuntimeStatus.STARTING
    initial_response_at_unix_ms: int | None = None
    initial_response_seq: int | None = None
    initial_response_status: CodeCellRuntimeStatus | None = None
    raw_initial_response_payload_id: str | None = None
    raw_result_payload_id: str | None = None
    yielded_at_unix_ms: int | None = None
    yielded_seq: int | None = None
    nested_tool_call_ids: list[str] = field(default_factory=list)
    wait_tool_call_ids: list[str] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        return {
            "code_cell_id": self.code_cell_id,
            "model_visible_call_id": self.model_visible_call_id,
            "thread_id": self.thread_id,
            "codex_turn_id": self.codex_turn_id,
            "source_item_id": self.source_item_id,
            "output_item_ids": list(self.output_item_ids),
            "runtime_cell_id": self.runtime_cell_id,
            "execution": self.execution.to_dict(),
            "runtime_status": self.runtime_status.value,
            "initial_response_at_unix_ms": self.initial_response_at_unix_ms,
            "initial_response_seq": self.initial_response_seq,
            "initial_response_status": (
                self.initial_response_status.value if self.initial_response_status is not None else None
            ),
            "raw_initial_response_payload_id": self.raw_initial_response_payload_id,
            "raw_result_payload_id": self.raw_result_payload_id,
            "yielded_at_unix_ms": self.yielded_at_unix_ms,
            "yielded_seq": self.yielded_seq,
            "source_js": self.source_js,
            "nested_tool_call_ids": list(self.nested_tool_call_ids),
            "wait_tool_call_ids": list(self.wait_tool_call_ids),
        }


@dataclass
class ToolCall:
    tool_call_id: str
    thread_id: str
    started_by_codex_turn_id: str | None
    execution: ExecutionWindow
    requester: dict[str, Any]
    kind: dict[str, Any]
    summary: dict[str, Any]
    mcp_call_id: str | None = None
    model_visible_call_id: str | None = None
    code_mode_runtime_tool_id: str | None = None
    started_code_cell_id: str | None = None
    model_visible_call_item_ids: list[str] = field(default_factory=list)
    model_visible_output_item_ids: list[str] = field(default_factory=list)
    terminal_operation_id: str | None = None
    raw_invocation_payload_id: str | None = None
    raw_result_payload_id: str | None = None
    raw_runtime_payload_ids: list[str] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        out: dict[str, Any] = {
            "tool_call_id": self.tool_call_id,
            "mcp_call_id": self.mcp_call_id,
            "model_visible_call_id": self.model_visible_call_id,
            "code_mode_runtime_tool_id": self.code_mode_runtime_tool_id,
            "thread_id": self.thread_id,
            "started_by_codex_turn_id": self.started_by_codex_turn_id,
            "execution": self.execution.to_dict(),
            "requester": self.requester,
            "kind": self.kind,
            "model_visible_call_item_ids": list(self.model_visible_call_item_ids),
            "model_visible_output_item_ids": list(self.model_visible_output_item_ids),
            "terminal_operation_id": self.terminal_operation_id,
            "summary": self.summary,
            "raw_invocation_payload_id": self.raw_invocation_payload_id,
            "raw_result_payload_id": self.raw_result_payload_id,
            "raw_runtime_payload_ids": list(self.raw_runtime_payload_ids),
        }
        if self.started_code_cell_id is not None:
            out["started_code_cell_id"] = self.started_code_cell_id
        return out


@dataclass
class TerminalSession:
    terminal_id: str
    thread_id: str
    created_by_operation_id: str
    execution: ExecutionWindow
    operation_ids: list[str] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        return {
            "terminal_id": self.terminal_id,
            "thread_id": self.thread_id,
            "created_by_operation_id": self.created_by_operation_id,
            "operation_ids": list(self.operation_ids),
            "execution": self.execution.to_dict(),
        }


@dataclass
class TerminalOperation:
    operation_id: str
    terminal_id: str | None
    tool_call_id: str
    kind: str
    execution: ExecutionWindow
    request: dict[str, Any]
    result: dict[str, Any] | None = None
    model_observations: list[dict[str, Any]] = field(default_factory=list)
    raw_payload_ids: list[str] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        return {
            "operation_id": self.operation_id,
            "terminal_id": self.terminal_id,
            "tool_call_id": self.tool_call_id,
            "kind": self.kind,
            "execution": self.execution.to_dict(),
            "request": self.request,
            "result": self.result,
            "model_observations": list(self.model_observations),
            "raw_payload_ids": list(self.raw_payload_ids),
        }


@dataclass
class Compaction:
    compaction_id: str
    thread_id: str
    codex_turn_id: str
    installed_at_unix_ms: int
    marker_item_id: str
    request_ids: list[str] = field(default_factory=list)
    input_item_ids: list[str] = field(default_factory=list)
    replacement_item_ids: list[str] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        return {
            "compaction_id": self.compaction_id,
            "thread_id": self.thread_id,
            "codex_turn_id": self.codex_turn_id,
            "installed_at_unix_ms": self.installed_at_unix_ms,
            "marker_item_id": self.marker_item_id,
            "request_ids": list(self.request_ids),
            "input_item_ids": list(self.input_item_ids),
            "replacement_item_ids": list(self.replacement_item_ids),
        }


@dataclass
class CompactionRequest:
    compaction_request_id: str
    compaction_id: str
    thread_id: str
    codex_turn_id: str
    execution: ExecutionWindow
    model: str
    provider_name: str
    raw_request_payload_id: str
    raw_response_payload_id: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "compaction_request_id": self.compaction_request_id,
            "compaction_id": self.compaction_id,
            "thread_id": self.thread_id,
            "codex_turn_id": self.codex_turn_id,
            "execution": self.execution.to_dict(),
            "model": self.model,
            "provider_name": self.provider_name,
            "raw_request_payload_id": self.raw_request_payload_id,
            "raw_response_payload_id": self.raw_response_payload_id,
        }


@dataclass
class InteractionEdge:
    edge_id: str
    kind: str
    source: dict[str, Any]
    target: dict[str, Any]
    started_at_unix_ms: int
    ended_at_unix_ms: int | None = None
    carried_item_ids: list[str] = field(default_factory=list)
    carried_raw_payload_ids: list[str] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        return {
            "edge_id": self.edge_id,
            "kind": self.kind,
            "source": self.source,
            "target": self.target,
            "started_at_unix_ms": self.started_at_unix_ms,
            "ended_at_unix_ms": self.ended_at_unix_ms,
            "carried_item_ids": list(self.carried_item_ids),
            "carried_raw_payload_ids": list(self.carried_raw_payload_ids),
        }


@dataclass
class RolloutTrace:
    """Canonical reduced graph for one rollout, deterministically sorted by key."""

    schema_version: int
    trace_id: str
    rollout_id: str
    started_at_unix_ms: int
    root_thread_id: str
    ended_at_unix_ms: int | None = None
    status: RolloutStatus = RolloutStatus.RUNNING
    recording_complete: bool = False
    threads: dict[str, AgentThread] = field(default_factory=dict)
    codex_turns: dict[str, CodexTurn] = field(default_factory=dict)
    conversation_items: dict[str, ConversationItem] = field(default_factory=dict)
    inference_calls: dict[str, InferenceCall] = field(default_factory=dict)
    code_cells: dict[str, CodeCell] = field(default_factory=dict)
    tool_calls: dict[str, ToolCall] = field(default_factory=dict)
    terminal_sessions: dict[str, TerminalSession] = field(default_factory=dict)
    terminal_operations: dict[str, TerminalOperation] = field(default_factory=dict)
    compactions: dict[str, Compaction] = field(default_factory=dict)
    compaction_requests: dict[str, CompactionRequest] = field(default_factory=dict)
    interaction_edges: dict[str, InteractionEdge] = field(default_factory=dict)
    raw_payloads: dict[str, RawPayloadRef] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        return {
            "schema_version": self.schema_version,
            "trace_id": self.trace_id,
            "rollout_id": self.rollout_id,
            "started_at_unix_ms": self.started_at_unix_ms,
            "ended_at_unix_ms": self.ended_at_unix_ms,
            "status": self.status.value,
            "recording_complete": self.recording_complete,
            "root_thread_id": self.root_thread_id,
            "threads": {k: self.threads[k].to_dict() for k in sorted(self.threads)},
            "codex_turns": {k: self.codex_turns[k].to_dict() for k in sorted(self.codex_turns)},
            "conversation_items": {k: self.conversation_items[k].to_dict() for k in sorted(self.conversation_items)},
            "inference_calls": {k: self.inference_calls[k].to_dict() for k in sorted(self.inference_calls)},
            "code_cells": {k: self.code_cells[k].to_dict() for k in sorted(self.code_cells)},
            "tool_calls": {k: self.tool_calls[k].to_dict() for k in sorted(self.tool_calls)},
            "terminal_sessions": {k: self.terminal_sessions[k].to_dict() for k in sorted(self.terminal_sessions)},
            "terminal_operations": {k: self.terminal_operations[k].to_dict() for k in sorted(self.terminal_operations)},
            "compactions": {k: self.compactions[k].to_dict() for k in sorted(self.compactions)},
            "compaction_requests": {k: self.compaction_requests[k].to_dict() for k in sorted(self.compaction_requests)},
            "interaction_edges": {k: self.interaction_edges[k].to_dict() for k in sorted(self.interaction_edges)},
            "raw_payloads": {k: self.raw_payloads[k].to_dict() for k in sorted(self.raw_payloads)},
        }
