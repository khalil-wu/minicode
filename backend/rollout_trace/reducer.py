"""1:1 Codex `rollout-trace/src/reducer/` deterministic offline `replay_bundle()` reducer."""
from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from backend.atomic_io import atomic_write_text
from backend.rollout_trace.models import (
    AgentThread,
    CodeCell,
    CodeCellRuntimeStatus,
    CodexTurn,
    Compaction,
    CompactionRequest,
    ConversationItem,
    ExecutionStatus,
    ExecutionWindow,
    InferenceCall,
    InteractionEdge,
    MANIFEST_FILE_NAME,
    RAW_TRACE_EVENT_SCHEMA_VERSION,
    REDUCED_STATE_FILE_NAME,
    REDUCED_TRACE_SCHEMA_VERSION,
    RawPayloadRef,
    RawTraceEvent,
    RolloutStatus,
    RolloutTrace,
    RolloutTraceError,
    TRACE_MANIFEST_SCHEMA_VERSION,
    TerminalOperation,
    TerminalSession,
    ToolCall,
    TraceBundleManifest,
)

CODE_MODE_PUBLIC_TOOL_NAMES = frozenset({"exec", "code_execution", "execute_code"})


def _canonical_fingerprint(value: Any) -> str:
    return json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":"))


def _extract_payload_refs(payload: dict[str, Any]) -> list[RawPayloadRef]:
    refs: list[RawPayloadRef] = []
    for key in (
        "metadata_payload",
        "request_payload",
        "response_payload",
        "partial_response_payload",
        "invocation_payload",
        "runtime_payload",
        "result_payload",
        "checkpoint_payload",
        "carried_payload",
        "event_payload",
    ):
        raw = payload.get(key)
        if raw is not None:
            refs.append(RawPayloadRef.from_dict(raw))
    raw_list = payload.get("payloads")
    if isinstance(raw_list, list):
        for entry in raw_list:
            refs.append(RawPayloadRef.from_dict(entry))
    return refs


def _code_cell_id_for_call(model_visible_call_id: str) -> str:
    return f"code_cell:{model_visible_call_id}"


def _spawn_edge_id(parent_thread_id: str, child_thread_id: str) -> str:
    return f"spawn:{parent_thread_id}->{child_thread_id}"


def _task_name_from_agent_path(agent_path: str) -> str:
    segment = agent_path.rstrip("/").rsplit("/", 1)[-1].strip()
    return segment or "agent"


@dataclass
class _PendingCodeCellStart:
    seq: int
    wall_time_unix_ms: int
    thread_id: str
    codex_turn_id: str | None
    code_cell_id: str
    runtime_cell_id: str
    model_visible_call_id: str
    source_js: str


@dataclass
class _PendingCodeCellLifecycle:
    seq: int
    wall_time_unix_ms: int
    kind: str  # "initial_response" | "ended"
    runtime_cell_id: str
    status: CodeCellRuntimeStatus
    response_payload: RawPayloadRef | None


class _TraceReducer:
    def __init__(self, bundle_dir: Path, manifest: TraceBundleManifest) -> None:
        self.bundle_dir = bundle_dir
        self.rollout = RolloutTrace(
            schema_version=REDUCED_TRACE_SCHEMA_VERSION,
            trace_id=manifest.trace_id,
            rollout_id=manifest.rollout_id,
            started_at_unix_ms=manifest.started_at_unix_ms,
            root_thread_id=manifest.root_thread_id,
        )
        self.next_conversation_item_ordinal = 1
        self.next_terminal_operation_ordinal = 1
        self.first_acceptances: dict[str, dict[str, tuple[int, int]]] = {}
        self.thread_conversation_snapshots: dict[str, list[tuple[str, str]]] = {}
        self.pending_compaction_replacements: dict[str, list[tuple[str, str]]] = {}
        self.code_cell_ids_by_runtime: dict[tuple[str, str], str] = {}
        self.pending_code_cell_starts: dict[str, _PendingCodeCellStart] = {}
        self.pending_code_cell_lifecycle: dict[str, list[_PendingCodeCellLifecycle]] = {}
        self.terminal_ids_by_process: dict[tuple[str, str], str] = {}
        self.process_ids_by_terminal: dict[str, str] = {}

    def _read_payload_json(self, ref: RawPayloadRef) -> Any:
        payload_path = self.bundle_dir / ref.path
        if not payload_path.exists():
            raise RolloutTraceError(f"missing referenced payload {ref.raw_payload_id} at {ref.path}")
        try:
            body = payload_path.read_text(encoding="utf-8")
            return json.loads(body)
        except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise RolloutTraceError(f"invalid referenced payload {ref.raw_payload_id}: {exc}") from exc

    def _require_thread(self, thread_id: str) -> AgentThread:
        thread = self.rollout.threads.get(thread_id)
        if thread is None:
            raise RolloutTraceError(f"trace event referenced unknown thread {thread_id}")
        return thread

    def _require_turn(self, codex_turn_id: str, thread_id: str | None = None) -> CodexTurn:
        turn = self.rollout.codex_turns.get(codex_turn_id)
        if turn is None:
            raise RolloutTraceError(f"trace event referenced unknown codex turn {codex_turn_id}")
        if thread_id is not None and turn.thread_id != thread_id:
            raise RolloutTraceError(
                f"codex turn {codex_turn_id} belongs to thread {turn.thread_id}, not {thread_id}"
            )
        return turn

    def _normalize_item(
        self,
        raw_item: Any,
        *,
        thread_id: str,
        codex_turn_id: str | None,
        wall_time_unix_ms: int,
        producer: dict[str, Any] | None = None,
    ) -> ConversationItem:
        item_id = f"item:{self.next_conversation_item_ordinal}"
        self.next_conversation_item_ordinal += 1
        if isinstance(raw_item, dict):
            raw_type = str(raw_item.get("type") or "message").strip()
            role = str(raw_item.get("role")) if raw_item.get("role") is not None else None
            call_id = (
                str(raw_item.get("call_id"))
                if raw_item.get("call_id") is not None
                else None
            )
            name = str(raw_item.get("name")) if raw_item.get("name") is not None else None
            responses_item_id = (
                str(raw_item.get("id"))
                if isinstance(raw_item.get("id"), str) and raw_item.get("id")
                else None
            )
            content = raw_item.get("content")
            if content is None:
                content = raw_item.get("output") if "output" in raw_item else raw_item.get("arguments", raw_item.get("input"))
        else:
            raw_type = "value"
            role = None
            call_id = None
            name = None
            responses_item_id = None
            content = raw_item
        item = ConversationItem(
            item_id=item_id,
            thread_id=thread_id,
            codex_turn_id=codex_turn_id,
            kind=raw_type,
            role=role,
            call_id=call_id,
            name=name,
            responses_item_id=responses_item_id,
            content=content,
            created_at_unix_ms=wall_time_unix_ms,
            producer=producer,
        )
        self.rollout.conversation_items[item_id] = item
        thread = self._require_thread(thread_id)
        thread.conversation_item_ids.append(item_id)
        return item

    def _reconcile_input_items(
        self,
        *,
        thread_id: str,
        codex_turn_id: str,
        wall_time_unix_ms: int,
        raw_inputs: list[Any],
    ) -> list[str]:
        baseline = self.pending_compaction_replacements.pop(thread_id, None)
        if baseline is None:
            baseline = self.thread_conversation_snapshots.get(thread_id, [])
        request_item_ids: list[str] = []
        new_snapshot: list[tuple[str, str]] = []
        matched_prefix = 0
        for idx, raw_item in enumerate(raw_inputs):
            fp = _canonical_fingerprint(raw_item)
            if idx == matched_prefix and idx < len(baseline) and baseline[idx][0] == fp:
                existing_id = baseline[idx][1]
                request_item_ids.append(existing_id)
                new_snapshot.append((fp, existing_id))
                matched_prefix += 1
            else:
                item = self._normalize_item(
                    raw_item,
                    thread_id=thread_id,
                    codex_turn_id=codex_turn_id,
                    wall_time_unix_ms=wall_time_unix_ms,
                )
                request_item_ids.append(item.item_id)
                new_snapshot.append((fp, item.item_id))
        self.thread_conversation_snapshots[thread_id] = new_snapshot
        turn = self.rollout.codex_turns.get(codex_turn_id)
        if turn is not None and not turn.input_item_ids and request_item_ids:
            turn.input_item_ids = list(request_item_ids)
        return request_item_ids

    def _find_model_visible_items(
        self,
        thread_id: str,
        call_id: str,
        kinds: set[str],
    ) -> list[str]:
        return [
            item.item_id
            for item in self.rollout.conversation_items.values()
            if item.thread_id == thread_id and item.call_id == call_id and item.kind in kinds
        ]

    def apply_event(self, event: RawTraceEvent) -> None:
        payload = event.payload
        for ref in _extract_payload_refs(payload):
            self.rollout.raw_payloads[ref.raw_payload_id] = ref

        event_type = payload["type"]
        if event_type == "recording_completed":
            self.rollout.recording_complete = True
        elif event_type == "rollout_started":
            self.rollout.trace_id = str(payload["trace_id"])
            self.rollout.root_thread_id = str(payload["root_thread_id"])
        elif event_type == "rollout_ended":
            self.rollout.status = RolloutStatus.parse(payload["status"])
            self.rollout.ended_at_unix_ms = event.wall_time_unix_ms
        elif event_type == "thread_started":
            self._start_thread(event)
        elif event_type == "thread_ended":
            self._end_thread(event)
        elif event_type == "thread_resumed":
            self._resume_thread(str(payload["thread_id"]))
        elif event_type == "codex_turn_started":
            self._start_turn(event)
        elif event_type == "codex_turn_ended":
            self._end_turn(event)
        elif event_type == "history_item_accepted":
            thread_id = event.thread_id
            if not thread_id:
                raise RolloutTraceError("history_item_accepted has no thread_id")
            self._require_thread(thread_id)
            item_id = str(payload["item_id"])
            self.first_acceptances.setdefault(thread_id, {}).setdefault(
                item_id, (event.wall_time_unix_ms, event.seq)
            )
        elif event_type == "inference_started":
            self._start_inference(event)
        elif event_type in {"inference_completed", "inference_failed", "inference_cancelled"}:
            self._complete_inference(event)
        elif event_type == "protocol_event_observed":
            pass
        elif event_type == "tool_call_started":
            self._start_tool_call(event)
        elif event_type == "mcp_tool_call_correlation_assigned":
            self._assign_mcp_correlation(
                str(payload["tool_call_id"]),
                str(payload["mcp_call_id"]),
            )
        elif event_type == "stdin_target_resolved":
            self._resolve_stdin_target(
                str(payload["tool_call_id"]),
                str(payload["exec_tool_call_id"]),
            )
        elif event_type == "tool_call_runtime_started":
            self._tool_runtime_started(event)
        elif event_type == "tool_call_runtime_ended":
            self._tool_runtime_ended(event)
        elif event_type == "tool_call_ended":
            self._end_tool_call(event)
        elif event_type == "code_cell_started":
            self._code_cell_started(event)
        elif event_type == "code_cell_initial_response":
            self._code_cell_initial_response(event)
        elif event_type == "code_cell_ended":
            self._code_cell_ended(event)
        elif event_type == "compaction_request_started":
            self._start_compaction_request(event)
        elif event_type in {"compaction_request_completed", "compaction_request_failed"}:
            self._complete_compaction_request(event)
        elif event_type == "compaction_installed":
            self._install_compaction(event)
        elif event_type == "agent_result_observed":
            self._record_agent_result(event)
        elif event_type == "other":
            raise RolloutTraceError("raw trace event 'other' has no reducer implementation")
        else:
            raise RolloutTraceError(f"unsupported raw trace event type: {event_type}")

        self._flush_pending_code_cells()

    def _start_thread(self, event: RawTraceEvent) -> None:
        payload = event.payload
        thread_id = str(payload["thread_id"])
        if thread_id in self.rollout.threads:
            raise RolloutTraceError(f"duplicate thread start for {thread_id}")
        agent_path = str(payload.get("agent_path") or "/root")
        nickname: str | None = None
        default_model: str | None = None
        origin: dict[str, Any] = {"type": "root"}

        raw_meta_ref = payload.get("metadata_payload")
        if raw_meta_ref is not None:
            meta = self._read_payload_json(RawPayloadRef.from_dict(raw_meta_ref))
            if isinstance(meta, dict):
                if isinstance(meta.get("agent_path"), str) and meta["agent_path"].strip():
                    agent_path = meta["agent_path"].strip()
                if isinstance(meta.get("nickname"), str):
                    nickname = meta["nickname"]
                if isinstance(meta.get("model"), str) and meta["model"].strip():
                    default_model = meta["model"].strip()
                session_source = meta.get("session_source")
                spawn_info = None
                if isinstance(session_source, dict):
                    sub = session_source.get("subagent") or session_source.get("thread_spawn") or session_source
                    if isinstance(sub, dict) and sub.get("parent_thread_id"):
                        spawn_info = sub
                if spawn_info is not None:
                    parent_tid = str(spawn_info["parent_thread_id"])
                    if isinstance(spawn_info.get("agent_path"), str) and spawn_info["agent_path"].strip():
                        agent_path = spawn_info["agent_path"].strip()
                    edge_id = _spawn_edge_id(parent_tid, thread_id)
                    task_name = str(
                        spawn_info.get("task_name")
                        or meta.get("task_name")
                        or _task_name_from_agent_path(agent_path)
                    )
                    agent_role = str(spawn_info.get("agent_role") or meta.get("agent_role") or "")
                    origin = {
                        "type": "spawned",
                        "parent_thread_id": parent_tid,
                        "spawn_edge_id": edge_id,
                        "task_name": task_name,
                        "agent_role": agent_role,
                    }

        self.rollout.threads[thread_id] = AgentThread(
            thread_id=thread_id,
            agent_path=agent_path,
            nickname=nickname,
            origin=origin,
            execution=ExecutionWindow(
                started_at_unix_ms=event.wall_time_unix_ms,
                started_seq=event.seq,
                status=ExecutionStatus.RUNNING,
            ),
            default_model=default_model,
        )

    def _end_thread(self, event: RawTraceEvent) -> None:
        thread_id = str(event.payload["thread_id"])
        status = RolloutStatus.parse(event.payload["status"])
        thread = self._require_thread(thread_id)
        thread.execution.ended_at_unix_ms = event.wall_time_unix_ms
        thread.execution.ended_seq = event.seq
        thread.execution.status = {
            RolloutStatus.RUNNING: ExecutionStatus.RUNNING,
            RolloutStatus.COMPLETED: ExecutionStatus.COMPLETED,
            RolloutStatus.FAILED: ExecutionStatus.FAILED,
            RolloutStatus.ABORTED: ExecutionStatus.ABORTED,
        }[status]

    def _resume_thread(self, thread_id: str) -> None:
        thread = self._require_thread(thread_id)
        if thread.execution.ended_seq is None:
            raise RolloutTraceError(f"resumed thread {thread_id} has not ended")
        thread.execution.ended_at_unix_ms = None
        thread.execution.ended_seq = None
        thread.execution.status = ExecutionStatus.RUNNING
        self.code_cell_ids_by_runtime = {
            k: v for k, v in self.code_cell_ids_by_runtime.items() if k[0] != thread_id
        }
        self.terminal_ids_by_process = {
            k: v for k, v in self.terminal_ids_by_process.items() if k[0] != thread_id
        }

    def _start_turn(self, event: RawTraceEvent) -> None:
        turn_id = str(event.payload["codex_turn_id"])
        thread_id = str(event.payload["thread_id"])
        if turn_id in self.rollout.codex_turns:
            raise RolloutTraceError(f"duplicate codex turn start for {turn_id}")
        self._require_thread(thread_id)
        self.rollout.codex_turns[turn_id] = CodexTurn(
            codex_turn_id=turn_id,
            thread_id=thread_id,
            execution=ExecutionWindow(
                started_at_unix_ms=event.wall_time_unix_ms,
                started_seq=event.seq,
                status=ExecutionStatus.RUNNING,
            ),
        )

    def _end_turn(self, event: RawTraceEvent) -> None:
        turn_id = str(event.payload["codex_turn_id"])
        status = ExecutionStatus.parse(event.payload["status"])
        turn = self._require_turn(turn_id, event.thread_id)
        turn.execution.ended_at_unix_ms = event.wall_time_unix_ms
        turn.execution.ended_seq = event.seq
        turn.execution.status = status
        # Close any running inference calls and code cells owned by this turn.
        if status is not ExecutionStatus.RUNNING:
            closed_inf_status = (
                ExecutionStatus.CANCELLED
                if status in {ExecutionStatus.COMPLETED, ExecutionStatus.CANCELLED}
                else status
            )
            for inf in self.rollout.inference_calls.values():
                if inf.codex_turn_id == turn_id and inf.execution.status is ExecutionStatus.RUNNING:
                    inf.execution.ended_at_unix_ms = event.wall_time_unix_ms
                    inf.execution.ended_seq = event.seq
                    inf.execution.status = closed_inf_status
            for cell in self.rollout.code_cells.values():
                if cell.codex_turn_id == turn_id and cell.execution.status is ExecutionStatus.RUNNING:
                    cell.execution.ended_at_unix_ms = event.wall_time_unix_ms
                    cell.execution.ended_seq = event.seq
                    cell.execution.status = ExecutionStatus.ABORTED
                    cell.runtime_status = CodeCellRuntimeStatus.TERMINATED

    def _start_inference(self, event: RawTraceEvent) -> None:
        payload = event.payload
        call_id = str(payload["inference_call_id"])
        if call_id in self.rollout.inference_calls:
            raise RolloutTraceError(f"duplicate inference start for {call_id}")
        thread_id = str(payload["thread_id"])
        turn_id = str(payload["codex_turn_id"])
        self._require_thread(thread_id)
        self._require_turn(turn_id, thread_id)
        req_ref = RawPayloadRef.from_dict(payload["request_payload"])
        req_body = self._read_payload_json(req_ref)
        raw_inputs = req_body.get("input", []) if isinstance(req_body, dict) else []
        if not isinstance(raw_inputs, list):
            raw_inputs = []
        request_item_ids = self._reconcile_input_items(
            thread_id=thread_id,
            codex_turn_id=turn_id,
            wall_time_unix_ms=event.wall_time_unix_ms,
            raw_inputs=raw_inputs,
        )
        self.rollout.inference_calls[call_id] = InferenceCall(
            inference_call_id=call_id,
            thread_id=thread_id,
            codex_turn_id=turn_id,
            execution=ExecutionWindow(
                started_at_unix_ms=event.wall_time_unix_ms,
                started_seq=event.seq,
                status=ExecutionStatus.RUNNING,
            ),
            model=str(payload["model"]),
            provider_name=str(payload["provider_name"]),
            request_item_ids=request_item_ids,
            raw_request_payload_id=req_ref.raw_payload_id,
        )

    def _complete_inference(self, event: RawTraceEvent) -> None:
        payload = event.payload
        call_id = str(payload["inference_call_id"])
        inf = self.rollout.inference_calls.get(call_id)
        if inf is None:
            raise RolloutTraceError(f"inference completion referenced unknown call {call_id}")
        etype = payload["type"]
        status = {
            "inference_completed": ExecutionStatus.COMPLETED,
            "inference_failed": ExecutionStatus.FAILED,
            "inference_cancelled": ExecutionStatus.CANCELLED,
        }[etype]
        raw_resp_ref = payload.get("response_payload") or payload.get("partial_response_payload")
        response_item_ids: list[str] = []
        usage: dict[str, Any] | None = None
        if raw_resp_ref is not None:
            resp_ref = RawPayloadRef.from_dict(raw_resp_ref)
            resp_body = self._read_payload_json(resp_ref)
            inf.raw_response_payload_id = resp_ref.raw_payload_id
            if isinstance(resp_body, dict):
                if isinstance(resp_body.get("usage"), dict):
                    usage = dict(resp_body["usage"])
                raw_outputs = resp_body.get("output_items")
                if raw_outputs is None:
                    raw_outputs = resp_body.get("output")
                if isinstance(raw_outputs, list):
                    snapshot = self.thread_conversation_snapshots.setdefault(inf.thread_id, [])
                    for raw_out in raw_outputs:
                        item = self._normalize_item(
                            raw_out,
                            thread_id=inf.thread_id,
                            codex_turn_id=inf.codex_turn_id,
                            wall_time_unix_ms=event.wall_time_unix_ms,
                            producer={"type": "inference_call", "inference_call_id": call_id},
                        )
                        response_item_ids.append(item.item_id)
                        snapshot.append((_canonical_fingerprint(raw_out), item.item_id))
        if payload.get("response_id") is not None:
            inf.response_id = str(payload["response_id"])
        if payload.get("upstream_request_id") is not None:
            inf.upstream_request_id = str(payload["upstream_request_id"])
        if usage is not None:
            inf.usage = usage
        if response_item_ids:
            inf.response_item_ids = response_item_ids
            # Link any already-started tools whose model_visible_call_id matches response items.
            resp_call_ids = {
                self.rollout.conversation_items[iid].call_id
                for iid in response_item_ids
                if self.rollout.conversation_items[iid].call_id
            }
            for tc in self.rollout.tool_calls.values():
                if tc.thread_id == inf.thread_id and tc.model_visible_call_id in resp_call_ids:
                    if tc.tool_call_id not in inf.tool_call_ids_started_by_response:
                        inf.tool_call_ids_started_by_response.append(tc.tool_call_id)
                    for iid in response_item_ids:
                        ci = self.rollout.conversation_items[iid]
                        if ci.call_id == tc.model_visible_call_id and ci.kind in {"function_call", "custom_tool_call"}:
                            if iid not in tc.model_visible_call_item_ids:
                                tc.model_visible_call_item_ids.append(iid)
        if inf.execution.status is ExecutionStatus.RUNNING:
            inf.execution.ended_at_unix_ms = event.wall_time_unix_ms
            inf.execution.ended_seq = event.seq
            inf.execution.status = status

    def _start_tool_call(self, event: RawTraceEvent) -> None:
        payload = event.payload
        tool_call_id = str(payload["tool_call_id"])
        if tool_call_id in self.rollout.tool_calls:
            raise RolloutTraceError(f"duplicate tool call start for {tool_call_id}")
        thread_id = event.thread_id
        turn_id = event.codex_turn_id
        if thread_id is None and turn_id is not None and turn_id in self.rollout.codex_turns:
            thread_id = self.rollout.codex_turns[turn_id].thread_id
        if not thread_id:
            raise RolloutTraceError(f"tool call {tool_call_id} missing thread_id")
        self._require_thread(thread_id)
        if turn_id is not None:
            self._require_turn(turn_id, thread_id)

        raw_requester = payload.get("requester") or {"type": "model"}
        if isinstance(raw_requester, dict) and raw_requester.get("type") == "code_cell":
            runtime_cell_id = str(raw_requester["runtime_cell_id"])
            mapped_cell_id = self.code_cell_ids_by_runtime.get((thread_id, runtime_cell_id))
            if mapped_cell_id is None:
                raise RolloutTraceError(
                    f"tool call {tool_call_id} referenced unknown runtime code cell {runtime_cell_id}"
                )
            requester = {"type": "code_cell", "code_cell_id": mapped_cell_id}
        else:
            requester = {"type": "model"}

        model_visible_call_id = (
            str(payload["model_visible_call_id"])
            if payload.get("model_visible_call_id") is not None
            else None
        )
        kind = dict(payload.get("kind") or {"type": "other", "name": "unknown"})
        summary = dict(payload.get("summary") or {"type": "generic", "label": str(kind.get("type") or "tool")})
        inv_ref = (
            RawPayloadRef.from_dict(payload["invocation_payload"])
            if payload.get("invocation_payload") is not None
            else None
        )

        call_items = (
            self._find_model_visible_items(thread_id, model_visible_call_id, {"function_call", "custom_tool_call"})
            if model_visible_call_id
            else []
        )
        out_items = (
            self._find_model_visible_items(
                thread_id, model_visible_call_id, {"function_call_output", "custom_tool_call_output"}
            )
            if model_visible_call_id
            else []
        )

        terminal_op_id: str | None = None
        if kind.get("type") in {"exec_command", "write_stdin"}:
            inv_body = self._read_payload_json(inv_ref) if inv_ref is not None else {}
            op_id = f"term_op:{self.next_terminal_operation_ordinal}"
            self.next_terminal_operation_ordinal += 1
            terminal_op_id = op_id
            op_kind = str(kind["type"])
            req_desc: dict[str, Any]
            if op_kind == "exec_command":
                cmd = inv_body.get("cmd") or inv_body.get("command") or ""
                req_desc = {
                    "type": "exec_command",
                    "command": cmd if isinstance(cmd, list) else ([str(cmd)] if cmd else []),
                    "display_command": " ".join(cmd) if isinstance(cmd, list) else str(cmd),
                    "cwd": str(inv_body.get("workdir") or inv_body.get("cwd") or ""),
                    "yield_time_ms": inv_body.get("yield_time_ms"),
                    "max_output_tokens": inv_body.get("max_output_tokens"),
                }
            else:
                req_desc = {
                    "type": "write_stdin",
                    "stdin": str(inv_body.get("chars") or inv_body.get("stdin") or ""),
                    "yield_time_ms": inv_body.get("yield_time_ms"),
                    "max_output_tokens": inv_body.get("max_output_tokens"),
                }
            self.rollout.terminal_operations[op_id] = TerminalOperation(
                operation_id=op_id,
                terminal_id=None,
                tool_call_id=tool_call_id,
                kind=op_kind,
                execution=ExecutionWindow(
                    started_at_unix_ms=event.wall_time_unix_ms,
                    started_seq=event.seq,
                    status=ExecutionStatus.RUNNING,
                ),
                request=req_desc,
                raw_payload_ids=[inv_ref.raw_payload_id] if inv_ref is not None else [],
            )
            summary = {"type": "terminal", "operation_id": op_id}

        tc = ToolCall(
            tool_call_id=tool_call_id,
            model_visible_call_id=model_visible_call_id,
            code_mode_runtime_tool_id=(
                str(payload["code_mode_runtime_tool_id"])
                if payload.get("code_mode_runtime_tool_id") is not None
                else None
            ),
            thread_id=thread_id,
            started_by_codex_turn_id=turn_id,
            execution=ExecutionWindow(
                started_at_unix_ms=event.wall_time_unix_ms,
                started_seq=event.seq,
                status=ExecutionStatus.RUNNING,
            ),
            requester=requester,
            kind=kind,
            model_visible_call_item_ids=call_items,
            model_visible_output_item_ids=out_items,
            terminal_operation_id=terminal_op_id,
            summary=summary,
            raw_invocation_payload_id=inv_ref.raw_payload_id if inv_ref is not None else None,
        )
        self.rollout.tool_calls[tool_call_id] = tc

        if requester.get("type") == "code_cell":
            cell = self.rollout.code_cells.get(requester["code_cell_id"])
            if cell is not None and tool_call_id not in cell.nested_tool_call_ids:
                cell.nested_tool_call_ids.append(tool_call_id)
        if model_visible_call_id:
            for inf in self.rollout.inference_calls.values():
                if inf.thread_id == thread_id and any(
                    self.rollout.conversation_items[iid].call_id == model_visible_call_id
                    for iid in inf.response_item_ids
                ):
                    if tool_call_id not in inf.tool_call_ids_started_by_response:
                        inf.tool_call_ids_started_by_response.append(tool_call_id)

    def _assign_mcp_correlation(self, tool_call_id: str, mcp_call_id: str) -> None:
        tc = self.rollout.tool_calls.get(tool_call_id)
        if tc is None:
            raise RolloutTraceError(f"MCP correlation referenced unknown tool call {tool_call_id}")
        if tc.mcp_call_id is not None:
            raise RolloutTraceError(f"duplicate MCP correlation for tool call {tool_call_id}")
        tc.mcp_call_id = mcp_call_id

    def _resolve_stdin_target(self, tool_call_id: str, exec_tool_call_id: str) -> None:
        tc = self.rollout.tool_calls.get(tool_call_id)
        exec_tc = self.rollout.tool_calls.get(exec_tool_call_id)
        if tc is None or exec_tc is None:
            raise RolloutTraceError(f"stdin_target_resolved referenced unknown tool call ({tool_call_id} -> {exec_tool_call_id})")
        if tc.terminal_operation_id and exec_tc.terminal_operation_id:
            src_op = self.rollout.terminal_operations.get(exec_tc.terminal_operation_id)
            dst_op = self.rollout.terminal_operations.get(tc.terminal_operation_id)
            if src_op is not None and dst_op is not None and src_op.terminal_id:
                dst_op.terminal_id = src_op.terminal_id
                sess = self.rollout.terminal_sessions.get(src_op.terminal_id)
                if sess is not None and dst_op.operation_id not in sess.operation_ids:
                    sess.operation_ids.append(dst_op.operation_id)

    def _tool_runtime_started(self, event: RawTraceEvent) -> None:
        tool_call_id = str(event.payload["tool_call_id"])
        tc = self.rollout.tool_calls.get(tool_call_id)
        if tc is None:
            raise RolloutTraceError(f"tool runtime start referenced unknown call {tool_call_id}")
        ref = RawPayloadRef.from_dict(event.payload["runtime_payload"])
        tc.raw_runtime_payload_ids.append(ref.raw_payload_id)
        body = self._read_payload_json(ref)
        if tc.terminal_operation_id and isinstance(body, dict):
            op = self.rollout.terminal_operations.get(tc.terminal_operation_id)
            proc_id = str(body.get("process_id") or body.get("session_id") or "").strip()
            if op is not None and proc_id:
                op.raw_payload_ids.append(ref.raw_payload_id)
                term_id = self.terminal_ids_by_process.get((tc.thread_id, proc_id))
                if term_id is None:
                    term_id = f"terminal:{proc_id}"
                    self.terminal_ids_by_process[(tc.thread_id, proc_id)] = term_id
                    self.process_ids_by_terminal[term_id] = proc_id
                    self.rollout.terminal_sessions[term_id] = TerminalSession(
                        terminal_id=term_id,
                        thread_id=tc.thread_id,
                        created_by_operation_id=op.operation_id,
                        operation_ids=[op.operation_id],
                        execution=ExecutionWindow(
                            started_at_unix_ms=event.wall_time_unix_ms,
                            started_seq=event.seq,
                            status=ExecutionStatus.RUNNING,
                        ),
                    )
                elif op.operation_id not in self.rollout.terminal_sessions[term_id].operation_ids:
                    self.rollout.terminal_sessions[term_id].operation_ids.append(op.operation_id)
                op.terminal_id = term_id

    def _tool_runtime_ended(self, event: RawTraceEvent) -> None:
        tool_call_id = str(event.payload["tool_call_id"])
        tc = self.rollout.tool_calls.get(tool_call_id)
        if tc is None:
            raise RolloutTraceError(f"tool runtime end referenced unknown call {tool_call_id}")
        status = ExecutionStatus.parse(event.payload["status"])
        ref = RawPayloadRef.from_dict(event.payload["runtime_payload"])
        tc.raw_runtime_payload_ids.append(ref.raw_payload_id)
        body = self._read_payload_json(ref)
        if tc.terminal_operation_id:
            op = self.rollout.terminal_operations.get(tc.terminal_operation_id)
            if op is not None:
                op.raw_payload_ids.append(ref.raw_payload_id)
                op.execution.ended_at_unix_ms = event.wall_time_unix_ms
                op.execution.ended_seq = event.seq
                op.execution.status = status
                if isinstance(body, dict):
                    op.result = {
                        "exit_code": body.get("exit_code"),
                        "stdout": str(body.get("stdout") or ""),
                        "stderr": str(body.get("stderr") or ""),
                        "formatted_output": body.get("formatted_output"),
                        "original_token_count": body.get("original_token_count"),
                        "chunk_id": body.get("chunk_id"),
                    }
                    if op.terminal_id and body.get("exit_code") is not None:
                        sess = self.rollout.terminal_sessions.get(op.terminal_id)
                        if sess is not None:
                            sess.execution.ended_at_unix_ms = event.wall_time_unix_ms
                            sess.execution.ended_seq = event.seq
                            sess.execution.status = status

    def _end_tool_call(self, event: RawTraceEvent) -> None:
        tool_call_id = str(event.payload["tool_call_id"])
        tc = self.rollout.tool_calls.get(tool_call_id)
        if tc is None:
            raise RolloutTraceError(f"tool call end referenced unknown call {tool_call_id}")
        status = ExecutionStatus.parse(event.payload["status"])
        res_ref = (
            RawPayloadRef.from_dict(event.payload["result_payload"])
            if event.payload.get("result_payload") is not None
            else None
        )
        tc.execution.ended_at_unix_ms = event.wall_time_unix_ms
        tc.execution.ended_seq = event.seq
        tc.execution.status = status
        if res_ref is not None:
            tc.raw_result_payload_id = res_ref.raw_payload_id
        if tc.terminal_operation_id and not tc.raw_runtime_payload_ids:
            op = self.rollout.terminal_operations.get(tc.terminal_operation_id)
            if op is not None:
                op.execution.ended_at_unix_ms = event.wall_time_unix_ms
                op.execution.ended_seq = event.seq
                op.execution.status = status
                if res_ref is not None:
                    op.raw_payload_ids.append(res_ref.raw_payload_id)

    def _code_cell_started(self, event: RawTraceEvent) -> None:
        payload = event.payload
        runtime_cell_id = str(payload["runtime_cell_id"])
        model_visible_call_id = str(payload["model_visible_call_id"])
        source_js = str(payload.get("source_js") or "")
        thread_id = event.thread_id
        if thread_id is None and event.codex_turn_id in self.rollout.codex_turns:
            thread_id = self.rollout.codex_turns[event.codex_turn_id].thread_id
        if not thread_id:
            raise RolloutTraceError(f"code cell start {runtime_cell_id} missing thread_id")
        self._require_thread(thread_id)
        code_cell_id = _code_cell_id_for_call(model_visible_call_id)
        if code_cell_id in self.rollout.code_cells or code_cell_id in self.pending_code_cell_starts:
            raise RolloutTraceError(f"duplicate code cell start for {code_cell_id}")
        self.code_cell_ids_by_runtime[(thread_id, runtime_cell_id)] = code_cell_id
        pending = _PendingCodeCellStart(
            seq=event.seq,
            wall_time_unix_ms=event.wall_time_unix_ms,
            thread_id=thread_id,
            codex_turn_id=event.codex_turn_id,
            code_cell_id=code_cell_id,
            runtime_cell_id=runtime_cell_id,
            model_visible_call_id=model_visible_call_id,
            source_js=source_js,
        )
        source_items = self._find_model_visible_items(thread_id, model_visible_call_id, {"custom_tool_call", "function_call"})
        if not source_items:
            self.pending_code_cell_starts[code_cell_id] = pending
        else:
            self._materialize_code_cell(pending, source_items[0])

    def _materialize_code_cell(self, pending: _PendingCodeCellStart, source_item_id: str | None) -> None:
        if pending.codex_turn_id is None:
            raise RolloutTraceError(f"code cell start {pending.code_cell_id} missing codex_turn_id")
        self._require_turn(pending.codex_turn_id, pending.thread_id)
        out_items = self._find_model_visible_items(
            pending.thread_id,
            pending.model_visible_call_id,
            {"custom_tool_call_output", "function_call_output"},
        )
        nested = [
            tc.tool_call_id
            for tc in self.rollout.tool_calls.values()
            if tc.requester == {"type": "code_cell", "code_cell_id": pending.code_cell_id}
        ]
        self.rollout.code_cells[pending.code_cell_id] = CodeCell(
            code_cell_id=pending.code_cell_id,
            model_visible_call_id=pending.model_visible_call_id,
            thread_id=pending.thread_id,
            codex_turn_id=pending.codex_turn_id,
            source_item_id=source_item_id,
            output_item_ids=out_items,
            runtime_cell_id=pending.runtime_cell_id,
            execution=ExecutionWindow(
                started_at_unix_ms=pending.wall_time_unix_ms,
                started_seq=pending.seq,
                status=ExecutionStatus.RUNNING,
            ),
            runtime_status=CodeCellRuntimeStatus.STARTING,
            source_js=pending.source_js,
            nested_tool_call_ids=nested,
        )
        for lifecycle in self.pending_code_cell_lifecycle.pop(pending.code_cell_id, []):
            self._apply_code_cell_lifecycle(pending.code_cell_id, lifecycle)

    def _flush_pending_code_cells(self) -> None:
        ready = []
        for code_cell_id, pending in self.pending_code_cell_starts.items():
            sources = self._find_model_visible_items(
                pending.thread_id,
                pending.model_visible_call_id,
                {"custom_tool_call", "function_call"},
            )
            if sources:
                ready.append((code_cell_id, sources[0]))
        for code_cell_id, source_item_id in ready:
            pending = self.pending_code_cell_starts.pop(code_cell_id)
            self._materialize_code_cell(pending, source_item_id)

    def _resolve_code_cell_id_for_event(self, event: RawTraceEvent, runtime_cell_id: str) -> str:
        thread_id = event.thread_id
        if thread_id is None and event.codex_turn_id in self.rollout.codex_turns:
            thread_id = self.rollout.codex_turns[event.codex_turn_id].thread_id
        if not thread_id:
            raise RolloutTraceError(f"code cell event {runtime_cell_id} missing thread_id")
        code_cell_id = self.code_cell_ids_by_runtime.get((thread_id, runtime_cell_id))
        if code_cell_id is None:
            raise RolloutTraceError(f"unknown runtime code cell {runtime_cell_id} on thread {thread_id}")
        return code_cell_id

    def _apply_code_cell_lifecycle(self, code_cell_id: str, lifecycle: _PendingCodeCellLifecycle) -> None:
        cell = self.rollout.code_cells[code_cell_id]
        if lifecycle.kind == "initial_response":
            cell.initial_response_at_unix_ms = lifecycle.wall_time_unix_ms
            cell.initial_response_seq = lifecycle.seq
            cell.initial_response_status = lifecycle.status
            cell.runtime_status = lifecycle.status
            if lifecycle.response_payload is not None:
                cell.raw_initial_response_payload_id = lifecycle.response_payload.raw_payload_id
            if lifecycle.status is CodeCellRuntimeStatus.YIELDED:
                cell.yielded_at_unix_ms = lifecycle.wall_time_unix_ms
                cell.yielded_seq = lifecycle.seq
            elif lifecycle.status in {
                CodeCellRuntimeStatus.COMPLETED,
                CodeCellRuntimeStatus.FAILED,
                CodeCellRuntimeStatus.TERMINATED,
            }:
                cell.execution.ended_at_unix_ms = lifecycle.wall_time_unix_ms
                cell.execution.ended_seq = lifecycle.seq
                cell.execution.status = (
                    ExecutionStatus.COMPLETED
                    if lifecycle.status is CodeCellRuntimeStatus.COMPLETED
                    else (
                        ExecutionStatus.FAILED
                        if lifecycle.status is CodeCellRuntimeStatus.FAILED
                        else ExecutionStatus.ABORTED
                    )
                )
        else:
            cell.runtime_status = lifecycle.status
            cell.execution.ended_at_unix_ms = lifecycle.wall_time_unix_ms
            cell.execution.ended_seq = lifecycle.seq
            cell.execution.status = (
                ExecutionStatus.COMPLETED
                if lifecycle.status is CodeCellRuntimeStatus.COMPLETED
                else (
                    ExecutionStatus.FAILED
                    if lifecycle.status is CodeCellRuntimeStatus.FAILED
                    else ExecutionStatus.ABORTED
                )
            )
            if lifecycle.response_payload is not None:
                cell.raw_result_payload_id = lifecycle.response_payload.raw_payload_id

    def _code_cell_initial_response(self, event: RawTraceEvent) -> None:
        runtime_cell_id = str(event.payload["runtime_cell_id"])
        code_cell_id = self._resolve_code_cell_id_for_event(event, runtime_cell_id)
        lifecycle = _PendingCodeCellLifecycle(
            seq=event.seq,
            wall_time_unix_ms=event.wall_time_unix_ms,
            kind="initial_response",
            runtime_cell_id=runtime_cell_id,
            status=CodeCellRuntimeStatus.parse(event.payload["status"]),
            response_payload=(
                RawPayloadRef.from_dict(event.payload["response_payload"])
                if event.payload.get("response_payload") is not None
                else None
            ),
        )
        if code_cell_id in self.rollout.code_cells:
            self._apply_code_cell_lifecycle(code_cell_id, lifecycle)
        else:
            self.pending_code_cell_lifecycle.setdefault(code_cell_id, []).append(lifecycle)

    def _code_cell_ended(self, event: RawTraceEvent) -> None:
        runtime_cell_id = str(event.payload["runtime_cell_id"])
        code_cell_id = self._resolve_code_cell_id_for_event(event, runtime_cell_id)
        lifecycle = _PendingCodeCellLifecycle(
            seq=event.seq,
            wall_time_unix_ms=event.wall_time_unix_ms,
            kind="ended",
            runtime_cell_id=runtime_cell_id,
            status=CodeCellRuntimeStatus.parse(event.payload["status"]),
            response_payload=(
                RawPayloadRef.from_dict(event.payload["response_payload"])
                if event.payload.get("response_payload") is not None
                else None
            ),
        )
        if code_cell_id in self.rollout.code_cells:
            self._apply_code_cell_lifecycle(code_cell_id, lifecycle)
        else:
            self.pending_code_cell_lifecycle.setdefault(code_cell_id, []).append(lifecycle)

    def _start_compaction_request(self, event: RawTraceEvent) -> None:
        payload = event.payload
        req_id = str(payload["compaction_request_id"])
        if req_id in self.rollout.compaction_requests:
            raise RolloutTraceError(f"duplicate compaction request start for {req_id}")
        thread_id = str(payload["thread_id"])
        turn_id = str(payload["codex_turn_id"])
        self._require_thread(thread_id)
        self._require_turn(turn_id, thread_id)
        req_ref = RawPayloadRef.from_dict(payload["request_payload"])
        self.rollout.compaction_requests[req_id] = CompactionRequest(
            compaction_request_id=req_id,
            compaction_id=str(payload["compaction_id"]),
            thread_id=thread_id,
            codex_turn_id=turn_id,
            execution=ExecutionWindow(
                started_at_unix_ms=event.wall_time_unix_ms,
                started_seq=event.seq,
                status=ExecutionStatus.RUNNING,
            ),
            model=str(payload["model"]),
            provider_name=str(payload["provider_name"]),
            raw_request_payload_id=req_ref.raw_payload_id,
        )

    def _complete_compaction_request(self, event: RawTraceEvent) -> None:
        payload = event.payload
        req_id = str(payload["compaction_request_id"])
        compaction_id = str(payload["compaction_id"])
        req = self.rollout.compaction_requests.get(req_id)
        if req is None:
            raise RolloutTraceError(f"compaction request completion referenced unknown request {req_id}")
        if req.compaction_id != compaction_id:
            raise RolloutTraceError(
                f"compaction request {req_id} compaction_id mismatch: {compaction_id} != {req.compaction_id}"
            )
        req.execution.ended_at_unix_ms = event.wall_time_unix_ms
        req.execution.ended_seq = event.seq
        if payload["type"] == "compaction_request_completed":
            req.execution.status = ExecutionStatus.COMPLETED
            resp_ref = RawPayloadRef.from_dict(payload["response_payload"])
            req.raw_response_payload_id = resp_ref.raw_payload_id
        else:
            req.execution.status = ExecutionStatus.FAILED

    def _install_compaction(self, event: RawTraceEvent) -> None:
        payload = event.payload
        compaction_id = str(payload["compaction_id"])
        if compaction_id in self.rollout.compactions:
            raise RolloutTraceError(f"duplicate compaction install for {compaction_id}")
        thread_id = event.thread_id
        turn_id = event.codex_turn_id
        if not thread_id or not turn_id:
            raise RolloutTraceError(f"compaction install {compaction_id} missing thread_id or codex_turn_id")
        self._require_thread(thread_id)
        self._require_turn(turn_id, thread_id)
        cp_ref = RawPayloadRef.from_dict(payload["checkpoint_payload"])
        cp_body = self._read_payload_json(cp_ref)
        raw_input = cp_body.get("input_items", []) if isinstance(cp_body, dict) else []
        raw_replacement = cp_body.get("replacement_items", []) if isinstance(cp_body, dict) else []

        input_item_ids = self._reconcile_input_items(
            thread_id=thread_id,
            codex_turn_id=turn_id,
            wall_time_unix_ms=event.wall_time_unix_ms,
            raw_inputs=raw_input if isinstance(raw_input, list) else [],
        )
        marker = self._normalize_item(
            {"type": "compaction_marker", "compaction_id": compaction_id},
            thread_id=thread_id,
            codex_turn_id=turn_id,
            wall_time_unix_ms=event.wall_time_unix_ms,
            producer={"type": "compaction", "compaction_id": compaction_id},
        )
        replacement_item_ids: list[str] = []
        replacement_snapshot: list[tuple[str, str]] = []
        for raw_rep in (raw_replacement if isinstance(raw_replacement, list) else []):
            rep_item = self._normalize_item(
                raw_rep,
                thread_id=thread_id,
                codex_turn_id=turn_id,
                wall_time_unix_ms=event.wall_time_unix_ms,
                producer={"type": "compaction", "compaction_id": compaction_id},
            )
            replacement_item_ids.append(rep_item.item_id)
            replacement_snapshot.append((_canonical_fingerprint(raw_rep), rep_item.item_id))

        self.pending_compaction_replacements[thread_id] = replacement_snapshot
        request_ids = sorted(
            req.compaction_request_id
            for req in self.rollout.compaction_requests.values()
            if req.compaction_id == compaction_id
        )
        self.rollout.compactions[compaction_id] = Compaction(
            compaction_id=compaction_id,
            thread_id=thread_id,
            codex_turn_id=turn_id,
            installed_at_unix_ms=event.wall_time_unix_ms,
            marker_item_id=marker.item_id,
            request_ids=request_ids,
            input_item_ids=input_item_ids,
            replacement_item_ids=replacement_item_ids,
        )

    def _record_agent_result(self, event: RawTraceEvent) -> None:
        payload = event.payload
        edge_id = str(payload["edge_id"])
        child_tid = str(payload["child_thread_id"])
        parent_tid = str(payload["parent_thread_id"])
        self._require_thread(child_tid)
        self._require_thread(parent_tid)
        carried_ref = (
            RawPayloadRef.from_dict(payload["carried_payload"])
            if payload.get("carried_payload") is not None
            else None
        )
        self.rollout.interaction_edges[edge_id] = InteractionEdge(
            edge_id=edge_id,
            kind="agent_result",
            source={"type": "thread", "thread_id": child_tid},
            target={"type": "thread", "thread_id": parent_tid},
            started_at_unix_ms=event.wall_time_unix_ms,
            ended_at_unix_ms=event.wall_time_unix_ms,
            carried_raw_payload_ids=[carried_ref.raw_payload_id] if carried_ref is not None else [],
        )

    def finalize(self) -> RolloutTrace:
        # Verify every referenced raw payload file exists and is valid UTF-8 JSON.
        for payload_ref in self.rollout.raw_payloads.values():
            self._read_payload_json(payload_ref)

        # Link outer model exec tool calls to materialized code cells.
        for tc in self.rollout.tool_calls.values():
            if (
                tc.requester == {"type": "model"}
                and tc.kind.get("type") == "other"
                and tc.kind.get("name") in CODE_MODE_PUBLIC_TOOL_NAMES
                and tc.model_visible_call_id
            ):
                cell = self.rollout.code_cells.get(_code_cell_id_for_call(tc.model_visible_call_id))
                if cell is not None and cell.thread_id == tc.thread_id and (
                    tc.started_by_codex_turn_id is None or tc.started_by_codex_turn_id == cell.codex_turn_id
                ):
                    tc.started_code_cell_id = cell.code_cell_id

        # Link spawn edges for spawned child threads if not already present.
        for thread in self.rollout.threads.values():
            if thread.origin.get("type") == "spawned":
                edge_id = str(thread.origin["spawn_edge_id"])
                parent_tid = str(thread.origin["parent_thread_id"])
                if edge_id not in self.rollout.interaction_edges:
                    self.rollout.interaction_edges[edge_id] = InteractionEdge(
                        edge_id=edge_id,
                        kind="spawn_agent",
                        source={"type": "thread", "thread_id": parent_tid},
                        target={"type": "thread", "thread_id": thread.thread_id},
                        started_at_unix_ms=thread.execution.started_at_unix_ms,
                    )

        # Apply deferred history acceptance timestamps and filter thread-visible history.
        for item in self.rollout.conversation_items.values():
            if item.responses_item_id:
                accepted = self.first_acceptances.get(item.thread_id, {}).get(item.responses_item_id)
                if accepted is not None:
                    item.accepted_at_unix_ms, item.accepted_seq = accepted

        context_item_ids: set[str] = set()
        for inf in self.rollout.inference_calls.values():
            context_item_ids.update(inf.request_item_ids)
        for comp in self.rollout.compactions.values():
            context_item_ids.update(comp.input_item_ids)
            context_item_ids.update(comp.replacement_item_ids)
            context_item_ids.add(comp.marker_item_id)

        for thread in self.rollout.threads.values():
            accepted_map = self.first_acceptances.get(thread.thread_id, {})
            if accepted_map:
                thread.conversation_item_ids = [
                    iid
                    for iid in thread.conversation_item_ids
                    if iid in context_item_ids
                    or (
                        self.rollout.conversation_items[iid].responses_item_id is not None
                        and self.rollout.conversation_items[iid].responses_item_id in accepted_map
                    )
                ]
        return self.rollout


def write_reduced_state(bundle_dir: Path | str, rollout: RolloutTrace) -> Path:
    """Atomically write the reduced `RolloutTrace` cache to `state.json` (`REDUCED_STATE_FILE_NAME`)."""
    resolved = Path(bundle_dir).expanduser().resolve()
    target = resolved / REDUCED_STATE_FILE_NAME
    atomic_write_text(
        target,
        json.dumps(rollout.to_dict(), indent=2, sort_keys=True, ensure_ascii=False) + "\n",
    )
    return target


def read_reduced_state(bundle_dir: Path | str) -> dict[str, Any] | None:
    """Read cached `state.json` if present."""
    target = Path(bundle_dir).expanduser().resolve() / REDUCED_STATE_FILE_NAME
    if not target.exists():
        return None
    try:
        parsed = json.loads(target.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise RolloutTraceError(f"failed to read reduced state {target}: {exc}") from exc
    if not isinstance(parsed, dict):
        raise RolloutTraceError(f"invalid reduced state in {target}")
    return parsed


def replay_bundle(
    bundle_dir: Path | str,
    *,
    write_state_cache: bool = False,
) -> RolloutTrace:
    """Deterministically replay a local rollout trace bundle (`manifest.json` + `trace.jsonl` + `payloads/`).

    Mirrors Codex `rollout_trace::replay_bundle`:
    - Validates manifest `schema_version == 2`.
    - Validates contiguous event `seq == 1..N`, event `schema_version == 2`, and `rollout_id`.
    - Rejects any events after `recording_completed`.
    - Treats a `recording_completed` line without trailing `\\n` as incomplete closure.
    - Verifies every referenced payload file exists and contains valid UTF-8 JSON.
    - Optionally persists the reduced graph cache to `REDUCED_STATE_FILE_NAME` (`state.json`).
    """
    resolved = Path(bundle_dir).expanduser().resolve()
    manifest_path = resolved / MANIFEST_FILE_NAME
    if not manifest_path.exists():
        raise RolloutTraceError(f"trace bundle manifest not found: {manifest_path}")
    try:
        manifest_raw = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise RolloutTraceError(f"failed to read manifest {manifest_path}: {exc}") from exc
    manifest = TraceBundleManifest.from_dict(manifest_raw)
    if manifest.schema_version != TRACE_MANIFEST_SCHEMA_VERSION:
        raise RolloutTraceError(
            f"trace schema {manifest.schema_version} cannot establish accepted history; expected {TRACE_MANIFEST_SCHEMA_VERSION}"
        )

    event_log_path = resolved / manifest.raw_event_log
    if not event_log_path.exists():
        raise RolloutTraceError(f"trace event log not found: {event_log_path}")

    reducer = _TraceReducer(resolved, manifest)
    event_count = 0
    with open(event_log_path, "r", encoding="utf-8") as handle:
        for line_number, line in enumerate(handle, start=1):
            if not line.strip():
                continue
            if reducer.rollout.recording_complete:
                raise RolloutTraceError(f"trace event after recording completed at line {line_number}")
            try:
                raw_obj = json.loads(line)
            except json.JSONDecodeError as exc:
                raise RolloutTraceError(f"parse trace event line {line_number}: {exc}") from exc
            event = RawTraceEvent.from_dict(raw_obj)
            if event.schema_version != RAW_TRACE_EVENT_SCHEMA_VERSION:
                raise RolloutTraceError(
                    f"unsupported trace event schema {event.schema_version} at line {line_number}"
                )
            event_count += 1
            if event.seq != event_count:
                raise RolloutTraceError(
                    f"missing or reordered trace event {event_count} (got seq {event.seq} at line {line_number})"
                )
            if event.rollout_id != reducer.rollout.rollout_id:
                raise RolloutTraceError(
                    f"trace event at line {line_number} belongs to rollout {event.rollout_id}, expected {reducer.rollout.rollout_id}"
                )
            if event.payload.get("type") == "recording_completed" and not line.endswith("\n"):
                break
            reducer.apply_event(event)

    rollout = reducer.finalize()
    if write_state_cache:
        write_reduced_state(resolved, rollout)
    return rollout
