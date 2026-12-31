from __future__ import annotations

from collections.abc import Callable
from copy import deepcopy
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any
from urllib.parse import urlparse

from backend.agent.provider_protocol import provider_raw_for_projection
from backend.agent.state import ToolCallRecord
from backend.conversations.public_projection import project_public_tool_call, merge_delegation_facts
from backend.secret_redaction import redact_secrets


COMMAND_OUTPUT_PREVIEW_LIMIT = 60_000
FINAL_TEXT_SOURCES = {'model_final', 'reply', 'partial'}
_TEXT_PARTS = '_text_parts'
_GUARDIAN_ASSESSMENT_KEYS = (
    'id',
    'target_item_id',
    'turn_id',
    'started_at_ms',
    'completed_at_ms',
    'status',
    'action',
    'risk_level',
    'user_authorization',
    'rationale',
    'decision_source',
    'review_reason',
    'strict_auto_review',
)


def materialize_content_block(block: dict[str, Any]) -> dict[str, Any]:
    """Publish the original protocol shape from an internal streaming block."""
    result = {key: value for key, value in block.items() if key != _TEXT_PARTS}
    if _TEXT_PARTS in block:
        result['content'] = ''.join(block[_TEXT_PARTS])
    return result


def append_process_delta(blocks: list[dict[str, Any]], item_id: str, delta: str) -> None:
    for block in reversed(blocks):
        if block.get('type') == 'process' and block.get('id') == item_id:
            if _TEXT_PARTS not in block:
                block[_TEXT_PARTS] = [str(block.get('content') or '')]
                block['content'] = ''
            block[_TEXT_PARTS].append(delta)
            return


def project_context_compaction_item(blocks: list[dict[str, Any]], item: dict[str, Any]) -> None:
    """Reduce the real lifecycle with its producer-owned clock and identity."""
    block = {"type": "process", "id": item["id"], "itemKind": "context_compaction",
             "content": "", "source": item["source"],
             "status": "running" if item["status"] == "in_progress" else item["status"],
             "startedAt": item["started_at"], "timestamp": item["started_at"]}
    if "finished_at" in item:
        block["finishedAt"] = item["finished_at"]
    for index, existing in enumerate(blocks):
        if existing.get("type") == "process" and existing.get("id") == item["id"]:
            blocks[index] = block
            return
    blocks.append(block)


def is_sleep_item_event(event_type: str, data: dict[str, Any]) -> bool:
    return (event_type in {"item.started", "item.completed"} and isinstance(data.get("item"), dict)
            and data["item"].get("type") == "sleep")


def project_sleep_item(blocks: list[dict[str, Any]], data: dict[str, Any]) -> dict[str, Any]:
    """Upsert the extension item by ID as in thread_history.rs:732-822."""
    item = data["item"]
    projected = {"id": item["id"], "type": "sleep", "durationMs": item["duration_ms"],
                 "startedAtMs": data.get("started_at_ms"), "completedAtMs": data.get("completed_at_ms")}
    for block in blocks:
        previous = block.get("item") if block.get("type") == "thread_item" else None
        if not isinstance(previous, dict) or previous.get("type") != "sleep" or previous.get("id") != item["id"]:
            continue
        # Codex thread_history.rs:1954–1963 fills each missing boundary
        # independently. The latest payload keeps the first recorded times.
        for key in ("startedAtMs", "completedAtMs"):
            if previous.get(key) is not None:
                projected[key] = previous[key]
        block["item"] = projected
        return projected
    blocks.append({"type": "thread_item", "item": projected})
    return projected


def _int_or(value: Any, fallback: int) -> int:
    try:
        return int(value)
    except (TypeError, ValueError):
        return fallback


def _is_answer_text_block(block: dict[str, Any]) -> bool:
    if block.get('type') != 'text' or block.get('isStreaming') is True:
        return False
    source = str(block.get('source') or '').strip().lower()
    if source:
        status = block.get('status')
        return source in FINAL_TEXT_SOURCES and (status is None or status in {'completed', 'partial'})
    # Pre-phase transcripts did not carry a source. Preserve their completed
    # answer semantics, but never let explicitly typed commentary into the
    # copyable/persisted answer merely because its lifecycle completed.
    return str(block.get('status') or '') in {'completed', 'partial'}


def start_agent_message_block(
    blocks: list[dict[str, Any]],
    item_id: str,
    metadata: dict[str, Any] | None = None,
) -> None:
    blocks[:] = [
        block for block in blocks
        if not (block.get('type') == 'text' and block.get('itemId') == item_id)
    ]
    block = {
        'type': 'text',
        'itemId': item_id,
        'content': '',
        'status': 'in_progress',
        'isStreaming': True,
        _TEXT_PARTS: [],
    }
    block.update({
        key: value
        for key, value in dict(metadata or {}).items()
        if key in {'source', 'phase', 'visibility'} and value is not None
    })
    blocks.append(block)


def append_agent_message_delta(
    blocks: list[dict[str, Any]],
    item_id: str,
    delta: str,
    metadata: dict[str, Any] | None = None,
) -> None:
    if not delta:
        return
    for index in range(len(blocks) - 1, -1, -1):
        block = blocks[index]
        if block.get('type') == 'text' and block.get('itemId') == item_id:
            if _TEXT_PARTS not in block:
                block[_TEXT_PARTS] = [str(block.get('content') or '')]
                block['content'] = ''
            block[_TEXT_PARTS].append(delta)
            block.update(status='in_progress', isStreaming=True)
            block.update({key: value for key, value in dict(metadata or {}).items()
                          if key in {'source', 'phase', 'visibility'} and value is not None})
            return
    start_agent_message_block(blocks, item_id, metadata)
    blocks[-1][_TEXT_PARTS].append(delta)


def complete_agent_message_block(
    blocks: list[dict[str, Any]],
    item: dict[str, Any],
    *,
    finish_reason: str = '',
    provider_raw: dict[str, Any] | None = None,
) -> None:
    item_id = str(item.get('id') or 'agent-message')
    block: dict[str, Any] = {
        'type': 'text',
        'itemId': item_id,
        'content': str(item.get('text') or ''),
        'source': str(item.get('source') or 'model_final'),
        'status': str(item.get('status') or 'completed'),
        'isStreaming': False,
    }
    if finish_reason:
        block['finishReason'] = finish_reason
    for key in ('delivery', 'questions', 'phase'):
        if key in item:
            block[key] = item[key]
    safe_provider_raw = provider_raw_for_projection(provider_raw)
    if safe_provider_raw:
        block['providerRaw'] = safe_provider_raw
    for index in range(len(blocks) - 1, -1, -1):
        existing = blocks[index]
        if existing.get('type') == 'text' and existing.get('itemId') == item_id:
            blocks[index] = block
            return
    blocks.append(block)


def append_thinking_block(
    blocks: list[dict[str, Any]],
    content: str,
    metadata: dict[str, Any] | None = None,
) -> None:
    if not content:
        return
    normalized = dict(metadata or {})
    if blocks and blocks[-1].get('type') == 'thinking':
        previous_metadata = {
            key: blocks[-1].get(key)
            for key in (
                'source',
                'visibility',
                'phase',
                'provider_reasoning_type',
                'item_id',
                'content_index',
            )
            if key in blocks[-1]
        }
        incoming_metadata = {
            key: normalized.get(key)
            for key in (
                'source',
                'visibility',
                'phase',
                'provider_reasoning_type',
                'item_id',
                'content_index',
            )
            if key in normalized
        }
        if previous_metadata == incoming_metadata:
            block = blocks[-1]
            if _TEXT_PARTS not in block:
                block[_TEXT_PARTS] = [str(block.get('content') or '')]
                block['content'] = ''
            block[_TEXT_PARTS].append(content)
            return
    block: dict[str, Any] = {'type': 'thinking', 'content': '', _TEXT_PARTS: [content]}
    block.update(normalized)
    blocks.append(block)


def record_user_input_block(blocks: list[dict[str, Any]], user_message_id: str) -> None:
    """Keep an admitted user item at its real position within the running turn."""
    if any(block.get('type') == 'user_input' and block['userMessageId'] == user_message_id for block in blocks):
        return
    blocks.append({'type': 'user_input', 'userMessageId': user_message_id})


def content_from_blocks(blocks: list[dict[str, Any]]) -> str:
    # Parts of one item already share one block. Distinct completed messages
    # remain visible records, while only the latest owns the accepted answer.
    for block in reversed(blocks):
        if _is_answer_text_block(block):
            content = str(materialize_content_block(block).get('content') or '')
            if content.strip():
                return content
    return ''


@dataclass(slots=True)
class AgentTurnSnapshot:
    content: str = ''
    blocks: list[dict[str, Any]] = field(default_factory=list)
    tool_calls: list[dict[str, Any]] = field(default_factory=list)
    citations: list[dict[str, Any]] = field(default_factory=list)
    usage: dict[str, int] = field(default_factory=dict)
    run_failed_message: str = ''


class AgentTurnState:
    def __init__(self, *, now_ms: Callable[[], int]) -> None:
        self._now_ms = now_ms
        self._blocks: list[dict[str, Any]] = []
        self._sleep_starts: dict[str, int] = {}
        self._citations: list[dict[str, Any]] = []
        self._usage: dict[str, int] = {}
        self._run_failed_message = ''

    def start_agent_message(
        self,
        item_id: str,
        metadata: dict[str, Any] | None = None,
    ) -> None:
        start_agent_message_block(self._blocks, item_id, metadata)

    def record_context_compaction_item(self, item: dict[str, Any]) -> None:
        project_context_compaction_item(self._blocks, item)

    def record_sleep_item(self, data: dict[str, Any], *, completed: bool) -> None:
        # Codex core/src/session/mod.rs:3050–3106 consumes each live start
        # on completion. A later invocation may reuse the same history ID.
        item_id = data["item"]["id"]
        if completed:
            data.setdefault("completed_at_ms", self._now_ms())
            data.setdefault("started_at_ms", self._sleep_starts.pop(item_id, None))
            # rollout/src/policy.rs:215,231–245 only persists completed sleeps.
            # The live stream still projects starts, including a reused ID.
            project_sleep_item(self._blocks, data)
        else:
            start = data.setdefault("started_at_ms", self._now_ms())
            data["started_at_ms"] = self._sleep_starts.setdefault(item_id, start)

    def append_agent_message_delta(
        self,
        item_id: str,
        delta: str,
        metadata: dict[str, Any] | None = None,
    ) -> None:
        append_agent_message_delta(self._blocks, item_id, delta, metadata)

    def complete_agent_message(
        self,
        item: dict[str, Any],
        *,
        finish_reason: str = '',
        provider_raw: dict[str, Any] | None = None,
    ) -> None:
        complete_agent_message_block(
            self._blocks,
            item,
            finish_reason=finish_reason,
            provider_raw=provider_raw,
        )
        if isinstance(provider_raw, dict):
            self.record_provider_citations(provider_raw.get('citations'))

    def append_thinking(self, content: str, metadata: dict[str, Any] | None = None) -> None:
        append_thinking_block(self._blocks, content, metadata)

    def record_user_input(self, user_message_id: str) -> None:
        record_user_input_block(self._blocks, user_message_id)

    def content(self) -> str:
        return content_from_blocks(self._blocks)

    def _tool_call_record_matches(self, record: dict[str, Any], incoming: dict[str, Any]) -> bool:
        # AgentTurnState is already scoped to one assistant turn. Provider
        # tool-use IDs therefore own the whole start -> result lifecycle.
        return record.get('id') == incoming.get('id')

    def _event_matches_tool_call_record(self, record: dict[str, Any], tool_id: str, data: dict[str, Any]) -> bool:
        return record.get('id') == tool_id

    def _replace_tool_call_record(self, record: dict[str, Any]) -> None:
        for block in self._blocks:
            if block.get('type') == 'tool_call' and isinstance(block.get('record'), dict):
                if self._tool_call_record_matches(block['record'], record):
                    block['record'] = record
                    return
        self._blocks.append({'type': 'tool_call', 'record': record})

    def _find_tool_call_record(self, tool_id: str, data: dict[str, Any] | None = None) -> dict[str, Any] | None:
        data = data or {}
        for block in self._blocks:
            if block.get('type') == 'tool_call' and isinstance(block.get('record'), dict):
                if self._event_matches_tool_call_record(block['record'], tool_id, data):
                    return block['record']
        return None

    def _upsert_progress(self, progress: dict[str, Any]) -> None:
        progress_id = str(progress.get('id') or '').strip()
        if not progress_id:
            return
        for index, block in enumerate(self._blocks):
            if block.get('type') == 'progress' and block.get('id') == progress_id:
                self._blocks[index] = progress
                return
        self._blocks.append(progress)

    def tool_call_records(self) -> list[dict[str, Any]]:
        records: list[dict[str, Any]] = []
        for block in self._blocks:
            if block.get('type') == 'tool_call' and isinstance(block.get('record'), dict):
                records.append(dict(block['record']))
        return records

    def pending_tool_call_record(self, record: dict[str, Any]) -> dict[str, Any]:
        resume = {
            'id': record.get('id', ''),
            'name': record.get('name', ''),
            'args': record.get('args', {}),
            'status': record.get('status', 'running'),
            'started_at': record.get('startedAt', 0),
            'display_hint': record.get('displayHint', ''),
            'input_summary': record.get('inputSummary', ''),
            'result_kind': record.get('resultKind', ''),
            'activity_kind': record.get('activityKind', ''),
            'visibility': record.get('visibility', 'timeline'),
            'group_id': record.get('groupId', ''),
            'step_id': record.get('stepId', ''),
            'turn_id': record.get('turnId', ''),
            'iteration_id': record.get('iterationId', ''),
            'phase': record.get('phase', ''),
        }
        for source_key, target_key in (
            ('streamingAnnouncement', 'streaming_announcement'),
            ('commandPresentation', 'command_presentation'),
            ('executionStartedAt', 'execution_started_at'),
            ('commandActions', 'command_actions'),
        ):
            if source_key in record:
                resume[target_key] = deepcopy(record[source_key])
        return resume

    def record_tool_call(self, data: dict[str, Any]) -> dict[str, Any] | None:
        tool_id = str(data.get('id') or '').strip()
        tool_name = str(data.get('name') or '').strip()
        if not tool_id or not tool_name:
            return None
        tool_args = data.get('args') if isinstance(data.get('args'), dict) else {}
        record: dict[str, Any] = {
            'id': tool_id,
            'name': tool_name,
            'args': tool_args,
            'status': str(data.get('status') or 'running'),
            'startedAt': int(data.get('started_at') or self._now_ms()),
            'displayHint': str(data.get('display_hint') or ''),
            'inputSummary': str(data.get('input_summary') or ''),
            'callSource': data.get('call_source'),
        }
        for source_key, target_key in (
            ('result_kind', 'resultKind'),
            ('activity_kind', 'activityKind'),
            ('visibility', 'visibility'),
            ('group_id', 'groupId'),
            ('step_id', 'stepId'),
            ('turn_id', 'turnId'),
            ('iteration_id', 'iterationId'),
            ('phase', 'phase'),
        ):
            if data.get(source_key):
                record[target_key] = str(data.get(source_key) or '')
        existing = self._find_tool_call_record(tool_id, data)
        for source_key, target_key in (
            ('mcp_source', 'mcpSource'),
            ('streaming_announcement', 'streamingAnnouncement'),
            ('command_presentation', 'commandPresentation'),
            ('execution_started_at', 'executionStartedAt'),
            ('command_actions', 'commandActions'),
        ):
            if source_key in data:
                record[target_key] = deepcopy(data[source_key])
            elif existing is not None and target_key in existing:
                record[target_key] = deepcopy(existing[target_key])
        record = project_public_tool_call(record)
        self._replace_tool_call_record(record)
        return record

    def record_tool_execution_started(self, data: dict[str, Any]) -> bool:
        """Keep the real native execution clock separate from planned display."""
        record = self._find_tool_call_record(str(data['tool_call_id']), data)
        if (record is None or 'commandPresentation' not in record
                or record.get('status') not in {'pending', 'running', 'pending_approval'}):
            return False
        updated = dict(record)
        updated.update(status='running', executionStartedAt=data['started_at'], streamingAnnouncement=False)
        self._replace_tool_call_record(project_public_tool_call(updated))
        return True

    def record_progress(self, data: dict[str, Any]) -> dict[str, Any] | None:
        message = str(data.get('message') or '').strip()
        fallback_id = str(data.get('stage') or 'status') + ':' + message
        progress_id = str(data.get('id') or fallback_id).strip()
        if not progress_id or not message:
            return None
        if str(data.get('visibility') or '').strip().lower() == 'debug':
            self._remove_progress(progress_id)
            return None
        progress: dict[str, Any] = {
            'type': 'progress',
            'id': progress_id,
            'stage': str(data.get('stage') or 'status'),
            'status': str(data.get('status') or 'info'),
            'message': message,
            'timestamp': (
                int(datetime.fromisoformat(str(data['timestamp'])).timestamp() * 1000)
                if data.get('subagent_id') and data.get('timestamp')
                else self._now_ms()
            ),
        }
        for source_key, target_key in (
            ('phase', 'phase'),
            ('label', 'label'),
            ('summary', 'summary'),
            ('visibility', 'visibility'),
            ('tool_call_id', 'toolCallId'),
            ('tool_name', 'toolName'),
            ('group_id', 'groupId'),
            ('step_id', 'stepId'),
            ('iteration_id', 'iterationId'),
            ('subagent_id', 'subagentId'),
            ('subagent_name', 'subagentName'),
            ('subagent_identity', 'subagentIdentity'),
            ('subagent_status', 'subagentStatus'),
            ('provider_error_code', 'providerErrorCode'),
        ):
            if data.get(source_key):
                progress[target_key] = str(data.get(source_key) or '')
        if data.get('detail'):
            progress['detail'] = str(data.get('detail') or '')
        if data.get('count') is not None:
            progress['count'] = max(0, _int_or(data.get('count'), 0))
        for source_key, target_key in (
            ('retry_attempt', 'retryAttempt'),
            ('max_retries', 'maxRetries'),
            ('retry_after_ms', 'retryAfterMs'),
        ):
            if data.get(source_key) is not None:
                progress[target_key] = max(0, _int_or(data.get(source_key), 0))
        if data.get('provider_state') is not None:
            progress['providerState'] = str(data.get('provider_state') or '').strip()
        if data.get('status_code') is not None:
            progress['statusCode'] = data['status_code']
        if data.get('error_message'):
            progress['errorMessage'] = str(data.get('error_message') or '')
        if data.get('operation_id'):
            progress['operationId'] = str(data.get('operation_id') or '')
        if data.get('ephemeral'):
            progress['ephemeral'] = True
        # Ephemeral progress with the same group_id replaces any previous
        # ephemeral progress in that group (cc pattern: avoid message list
        # bloat from high-frequency sleep/bash progress ticks).
        if data.get('ephemeral') and data.get('group_id'):
            self._replace_ephemeral_progress(progress)
            return progress
        self._upsert_progress(progress)
        return progress

    def _replace_ephemeral_progress(self, progress: dict[str, Any]) -> None:
        """Replace the last ephemeral progress block in the same group."""
        group_id = str(progress.get('groupId') or '').strip()
        if not group_id:
            self._upsert_progress(progress)
            return
        # Walk blocks in reverse; replace the last ephemeral progress in
        # the same group, or fall back to upsert by id.
        for index in range(len(self._blocks) - 1, -1, -1):
            block = self._blocks[index]
            if (
                block.get('type') == 'progress'
                and block.get('groupId') == group_id
                and block.get('ephemeral')
            ):
                self._blocks[index] = progress
                return
        self._blocks.append(progress)

    def _remove_progress(self, progress_id: str) -> None:
        target_id = str(progress_id or '').strip()
        if not target_id:
            return
        self._blocks[:] = [
            block
            for block in self._blocks
            if not (
                block.get('type') == 'progress'
                and str(block.get('id') or '').strip() == target_id
            )
        ]

    def record_process_item(self, data: dict[str, Any]) -> dict[str, Any] | None:
        item_id = str(data.get('item_id') or data.get('id') or '').strip()
        if not item_id:
            return None
        if (
            str(data.get('status') or '').strip().lower() == 'retracted'
            or data.get('visibility') == 'debug'
        ):
            self._remove_process(item_id)
            return None
        content = str(data.get('content') or data.get('summary') or '').strip()
        if not content:
            return None
        process: dict[str, Any] = {
            'type': 'process',
            'id': item_id,
            'itemKind': str(data.get('kind') or 'process_text'),
            'content': content,
            'timestamp': _int_or(data.get('created_at'), self._now_ms()),
        }
        for source_key, target_key in (
            ('title', 'title'),
            ('summary', 'summary'),
            ('source', 'source'),
            ('status', 'status'),
            ('role', 'role'),
            ('visibility', 'visibility'),
            ('loop_id', 'loopId'),
            ('iteration_id', 'iterationId'),
            ('parent_id', 'parentId'),
            ('group_id', 'groupId'),
            ('step_id', 'stepId'),
        ):
            if data.get(source_key):
                process[target_key] = str(data.get(source_key) or '')
        tool_call_ids = data.get('tool_call_ids')
        if isinstance(tool_call_ids, list):
            process['toolCallIds'] = [
                str(item)
                for item in tool_call_ids
                if str(item or '').strip()
            ]
        for source_key, target_key in (
            ('default_collapsed', 'defaultCollapsed'),
        ):
            if isinstance(data.get(source_key), bool):
                process[target_key] = data[source_key]
        for key in ('seq', 'order'):
            if data.get(key) is not None:
                process[key] = _int_or(data.get(key), 0)
        for source_key, target_key in (
            ('skill_name', 'skillName'),
            ('skillName', 'skillName'),
            ('trigger_mode', 'triggerMode'),
            ('triggerMode', 'triggerMode'),
            ('source_level', 'sourceLevel'),
            ('sourceLevel', 'sourceLevel'),
            ('reason', 'reason'),
        ):
            if data.get(source_key):
                process[target_key] = str(data.get(source_key) or '')
        token_estimate = data.get('token_estimate', data.get('tokenEstimate'))
        if token_estimate is not None:
            process['tokenEstimate'] = _int_or(token_estimate, 0)
        self._upsert_process(process)
        return process

    def record_process_delta(self, data: dict[str, Any]) -> None:
        append_process_delta(self._blocks, str(data.get('item_id') or ''), str(data.get('delta') or ''))

    def _remove_process(self, process_id: str) -> None:
        target_id = str(process_id or '').strip()
        if not target_id:
            return
        self._blocks[:] = [
            block
            for block in self._blocks
            if not (
                block.get('type') == 'process'
                and str(block.get('id') or '').strip() == target_id
            )
        ]

    def _upsert_process(self, process: dict[str, Any]) -> None:
        process_id = str(process.get('id') or '').strip()
        if not process_id:
            return
        for index, block in enumerate(self._blocks):
            if block.get('type') == 'process' and block.get('id') == process_id:
                self._blocks[index] = process
                return
        self._blocks.append(process)

    def record_tool_output_delta(self, data: dict[str, Any]) -> None:
        tool_id = str(data.get('id') or '').strip()
        output = str(data.get('output') or '')
        if not tool_id or not output:
            return
        existing_record = self._find_tool_call_record(tool_id, data)
        if existing_record is None:
            return
        updated_record = dict(existing_record)
        updated_record['outputPreview'] = _append_bounded_output(
            str(updated_record.get('outputPreview') or ''),
            output,
        )
        stream = str(data.get('stream') or 'stdout').strip().lower()
        preview_key = 'stderrPreview' if stream == 'stderr' else 'stdoutPreview'
        updated_record[preview_key] = _append_bounded_output(
            str(updated_record.get(preview_key) or ''),
            output,
        )
        self._replace_tool_call_record(project_public_tool_call(updated_record))

    def record_subagent_lifecycle(self, data: dict[str, Any]) -> bool:
        parent_call_id = str(data.get('parent_tool_call_id') or '')
        delegation = data.get('delegation')
        if not parent_call_id or delegation is None:
            return False
        record = self._find_tool_call_record(parent_call_id, {})
        if record is None:
            return False
        updated = dict(record)
        updated['delegations'] = merge_delegation_facts(record.get('delegations', []), [delegation])
        self._replace_tool_call_record(project_public_tool_call(updated))
        return True

    def record_tool_result(self, data: dict[str, Any]) -> dict[str, Any] | None:
        tool_id = str(data.get('id') or '').strip()
        if not tool_id:
            return None
        existing_record = self._find_tool_call_record(tool_id, data)
        if existing_record is None:
            return None
        updated_record = dict(existing_record)
        updated_record['status'] = str(data.get('status') or '') or (
            'failed' if bool(data.get('is_error')) else 'success'
        )
        updated_record['summary'] = redact_secrets(str(data.get('summary') or ''))
        for source_key, target_key in (
            ('streaming_announcement', 'streamingAnnouncement'),
            ('command_presentation', 'commandPresentation'),
            ('execution_started_at', 'executionStartedAt'),
            ('command_actions', 'commandActions'),
            ('stdout_preview', 'stdoutPreview'),
            ('stderr_preview', 'stderrPreview'),
            ('exit_code', 'exitCode'),
            ('recipient_id', 'recipientId'),
            ('recipient_ids', 'recipientIds'),
            ('external_context', 'externalContext'),
        ):
            if source_key in data:
                updated_record[target_key] = deepcopy(data[source_key])
        if 'delegations' in data:
            updated_record['delegations'] = merge_delegation_facts(existing_record.get('delegations', []), data['delegations'])
        if data.get('duration_ms') is not None:
            updated_record['durationMs'] = int(data.get('duration_ms') or 0)
        if data.get('artifact_id'):
            updated_record['artifactId'] = data.get('artifact_id')
        for source_key, target_key in (
            ('artifact_kind', 'artifactKind'),
            ('artifact_media_type', 'artifactMediaType'),
            ('mcp_app_resource_uri', 'mcpAppResourceUri'),
        ):
            if data.get(source_key):
                updated_record[target_key] = str(data.get(source_key) or '')
        for source_key, target_key in (('native_web_search', 'webSearch'), ('mcp_source', 'mcpSource'), ('mcp_result', 'mcpResult'), ('mcp_app', 'mcpApp'), ('mcp_app_ui', 'mcpAppUi')):
            if source_key in data:
                updated_record[target_key] = deepcopy(data[source_key])
        if data.get('artifact_bytes') is not None:
            updated_record['artifactBytes'] = max(0, _int_or(data.get('artifact_bytes'), 0))
        if data.get('diff') is not None:
            updated_record['diff'] = data.get('diff')
        output_files = data.get('output_files')
        if isinstance(output_files, list):
            normalized_output_files: list[dict[str, Any]] = []
            for item in output_files:
                if not isinstance(item, dict):
                    continue
                path = str(item.get('path') or '').strip()
                if not path:
                    continue
                normalized_item: dict[str, Any] = {
                    'path': path,
                    'size': max(0, _int_or(item.get('size'), 0)),
                }
                for source_key, target_key in (
                    ('name', 'name'),
                    ('mime_type', 'mimeType'),
                    ('mimeType', 'mimeType'),
                ):
                    if item.get(source_key):
                        normalized_item[target_key] = str(item[source_key])
                if item.get('purpose') == 'output':
                    normalized_item['purpose'] = 'output'
                is_image = item.get('is_image', item.get('isImage'))
                if isinstance(is_image, bool):
                    normalized_item['isImage'] = is_image
                normalized_output_files.append(normalized_item)
            if normalized_output_files:
                updated_record['outputFiles'] = normalized_output_files
        for source_key, target_key in (
            ('display_summary', 'displaySummary'),
            ('result_kind', 'resultKind'),
            ('activity_kind', 'activityKind'),
            ('visibility', 'visibility'),
            ('group_id', 'groupId'),
            ('step_id', 'stepId'),
            ('turn_id', 'turnId'),
            ('limitation', 'limitation'),
            ('provider', 'provider'),
            ('provider_error_type', 'providerErrorType'),
            ('error_kind', 'errorKind'),
            ('user_summary', 'userSummary'),
            ('developer_detail', 'developerDetail'),
            ('projection', 'projection'),
            ('iteration_id', 'iterationId'),
            ('phase', 'phase'),
        ):
            if data.get(source_key):
                updated_record[target_key] = str(data.get(source_key) or '')
        if isinstance(data.get('error_info'), dict):
            updated_record['errorInfo'] = data.get('error_info')
        if isinstance(data.get('recoverable'), bool):
            updated_record['recoverable'] = data.get('recoverable')
        if isinstance(data.get('cleanup_receipt'), dict):
            updated_record['cleanupReceipt'] = dict(data['cleanup_receipt'])
        for source_key, target_key in (
            ('source_url', 'sourceUrl'),
            ('extraction_status', 'extractionStatus'),
            ('content_preview', 'contentPreview'),
            ('evidence_type', 'evidenceType'),
        ):
            if data.get(source_key):
                updated_record[target_key] = data.get(source_key)
        updated_record['finishedAt'] = data.get('completed_at_ms') or self._now_ms()
        projected = project_public_tool_call(updated_record)
        self._replace_tool_call_record(projected)

        superseded_ids = {
            str(item).strip()
            for item in (data.get('superseded_tool_call_ids') or [])
            if str(item or '').strip()
        }
        if superseded_ids:
            for block in self._blocks:
                record = block.get('record') if block.get('type') == 'tool_call' else None
                if not isinstance(record, dict) or str(record.get('id') or '') not in superseded_ids:
                    continue
                superseded_record = dict(record)
                superseded_record['temporaryRemoved'] = True
                superseded_record.pop('diff', None)
                block['record'] = superseded_record
        return projected

    def record_source_citation(self, data: dict[str, Any]) -> dict[str, Any] | None:
        if bool(data.get('is_error')):
            return None
        if str(data.get('evidence_type') or '').strip() != 'fetched':
            return None
        if str(data.get('extraction_status') or '').strip() == 'failed':
            return None
        source_url = str(data.get('source_url') or '').strip()
        if not source_url:
            return None
        if any(citation.get('source') == source_url for citation in self._citations):
            return None
        label = urlparse(source_url).netloc.lower().removeprefix('www.') or source_url
        citation = {
            'source': source_url,
            'url': source_url,
            'label': label,
            'title': label,
            # Citation projections are persisted and can be returned from the
            # repository's warm cache before a JSON round-trip normalizes
            # Python tuples. Keep the in-memory representation wire-native so
            # warm and restored conversations expose the same schema.
            'range': [0, 0],
        }
        self._citations.append(citation)
        return citation

    def reconcile_committed_tool_results(self, records: list[ToolCallRecord]) -> None:
        """Complete only this turn's known pending IDs from actual execution receipts."""
        for committed in records:
            if not committed.tool_call_id or not committed.result_payload:
                continue
            existing = self._find_tool_call_record(committed.tool_call_id)
            if existing is None or existing.get('status') not in {'running', 'pending'}:
                continue
            if (existing.get('name') != committed.tool_name
                    or not existing.get('turnId') or existing['turnId'] != committed.turn_id
                    or existing.get('iterationId', '') != committed.iteration_id):
                continue
            self.record_tool_result(committed.result_payload)

    def record_provider_citations(self, value: Any) -> list[dict[str, Any]]:
        """Promote already-sanitized provider locations to durable citations."""

        if not isinstance(value, list):
            return []
        added: list[dict[str, Any]] = []
        for raw in value:
            if not isinstance(raw, dict):
                continue
            source = str(raw.get('source') or raw.get('url') or '').strip()
            if not source:
                continue
            location_range = raw.get('range')
            if isinstance(location_range, (list, tuple)) and len(location_range) == 2:
                try:
                    normalized_range = [
                        max(0, int(location_range[0])),
                        max(0, int(location_range[1])),
                    ]
                except (TypeError, ValueError):
                    normalized_range = [0, 0]
            else:
                normalized_range = [0, 0]
            citation: dict[str, Any] = {
                'source': source,
                'range': normalized_range,
                'providerNative': True,
            }
            for key in ('url', 'title', 'label'):
                text = ' '.join(str(raw.get(key) or '').split())
                if text:
                    citation[key] = text
            location_type = str(raw.get('location_type') or '').strip()
            if location_type:
                citation['locationType'] = location_type
            if any(
                existing.get('source') == source
                and existing.get('range') == normalized_range
                for existing in self._citations
            ):
                continue
            self._citations.append(citation)
            added.append(dict(citation))
        return added

    def record_guardian_assessment(self, data: dict[str, Any]) -> None:
        review = {
            key: deepcopy(data[key]) if isinstance(data[key], (dict, list)) else data[key]
            for key in _GUARDIAN_ASSESSMENT_KEYS
            if key in data
        }
        review_id = str(review.get('id') or '').strip()
        if not review_id:
            return
        block = {'type': 'guardian_assessment', 'review': review}
        for index, existing in enumerate(self._blocks):
            if existing.get('type') != 'guardian_assessment':
                continue
            previous = existing.get('review')
            if not isinstance(previous, dict) or str(previous.get('id') or '').strip() != review_id:
                continue
            if previous.get('status') != 'in_progress' and review.get('status') == 'in_progress':
                return
            self._blocks[index] = block
            return
        self._blocks.append(block)

    def record_guardian_warning(self, data: dict[str, Any]) -> None:
        message = str(data.get('message') or '')
        turn_id = str(data.get('turn_id') or data.get('turnId') or '')
        if not message or not turn_id:
            return
        block: dict[str, Any] = {'type': 'guardian_warning', 'message': message, 'turnId': turn_id}
        if 'interruption' in data and isinstance(data.get('interruption'), bool):
            block['interruption'] = data['interruption']
        if block not in self._blocks:
            self._blocks.append(block)

    def record_done(self, data: dict[str, Any]) -> dict[str, int]:
        usage = data.get('usage') if isinstance(data.get('usage'), dict) else {}
        self._usage = dict(usage)
        return dict(self._usage)

    def record_error(self, data: dict[str, Any]) -> str:
        self._run_failed_message = (
            str(data.get('message') or '').strip()
            or str(data.get('error_type') or '').strip()
            or 'Agent run failed'
        )
        return self._run_failed_message

    def _terminalized_blocks(self, terminal_status: str, live_tool_call_ids: set[str] | frozenset[str] = frozenset()) -> list[dict[str, Any]]:
        interrupted = terminal_status in {'cancelled', 'interrupted', 'partial'}
        cancelled = terminal_status in {'cancelled', 'interrupted'}
        failed = terminal_status == 'failed'
        blocks: list[dict[str, Any]] = []
        for block in self._blocks:
            next_block = materialize_content_block(block)
            if next_block.get('type') == 'progress' and next_block.get('status') == 'running':
                next_block['status'] = 'failed' if failed else 'partial' if interrupted else 'completed'
                next_block['timestamp'] = self._now_ms()
            elif next_block.get('type') == 'process' and next_block.get('status') == 'running':
                if next_block.get('itemKind') == 'context_compaction':
                    # A terminal turn cannot manufacture a missing compaction
                    # completion, even when the replacement snapshot exists.
                    next_block['status'] = 'interrupted'
                    next_block['finishedAt'] = self._now_ms()
                else:
                    next_block['status'] = 'failed' if failed else 'partial' if interrupted else 'completed'
            elif next_block.get('type') == 'text' and next_block.get('isStreaming') is True:
                content = str(next_block.get('content') or '')
                source = str(next_block.get('source') or 'pending')
                if source in FINAL_TEXT_SOURCES or next_block.get('phase') == 'final_answer':
                    next_block['source'] = 'partial' if content.strip() else 'cancelled'
                    next_block['status'] = 'partial' if content.strip() else 'cancelled'
                else:
                    next_block['source'] = source
                    next_block['status'] = 'failed' if failed else 'cancelled' if cancelled else 'partial'
                next_block['isStreaming'] = False
            elif next_block.get('type') == 'tool_call' and isinstance(next_block.get('record'), dict):
                record = dict(next_block['record'])
                if record.get('status') in {'running', 'pending'} and record.get('id') not in live_tool_call_ids:
                    # Keep cancellation distinct from a max-output/partial
                    # completion.  The live client renders an interrupted run
                    # as ``cancelled``; durable snapshots must preserve that
                    # same status so reconnect/hydration cannot change the
                    # meaning of an unfinished tool.
                    record['status'] = (
                        'cancelled'
                        if cancelled
                        else 'partial'
                        if terminal_status == 'partial'
                        else 'failed'
                    )
                    if not interrupted:
                        record.setdefault('error', 'Tool result was not received before the run ended.')
                        record.setdefault('terminationReason', 'missing_tool_result')
                    record['finishedAt'] = self._now_ms()
                next_block['record'] = record
            elif (
                terminal_status != 'partial'
                and next_block.get('type') == 'guardian_assessment'
                and isinstance(next_block.get('review'), dict)
            ):
                review = dict(next_block['review'])
                if review.get('status') == 'in_progress':
                    review['status'] = 'aborted'
                    review.setdefault('completed_at_ms', self._now_ms())
                next_block['review'] = review
            blocks.append(next_block)
        return blocks

    def finalize(self, *, terminal_status: str, live_tool_call_ids: set[str] | frozenset[str] = frozenset()) -> AgentTurnSnapshot:
        blocks = self._terminalized_blocks(terminal_status, live_tool_call_ids)
        tool_calls = [
            dict(block['record'])
            for block in blocks
            if block.get('type') == 'tool_call' and isinstance(block.get('record'), dict)
        ]
        return AgentTurnSnapshot(
            content=content_from_blocks(blocks),
            blocks=blocks,
            tool_calls=tool_calls,
            citations=[dict(citation) for citation in self._citations],
            usage=dict(self._usage),
            run_failed_message=self._run_failed_message,
        )


def _append_bounded_output(current: str, chunk: str) -> str:
    next_output = current + chunk
    if len(next_output) <= COMMAND_OUTPUT_PREVIEW_LIMIT:
        return next_output
    return (
        f'[output truncated: showing latest {COMMAND_OUTPUT_PREVIEW_LIMIT} chars]\n'
        + next_output[-COMMAND_OUTPUT_PREVIEW_LIMIT:]
    )
