"""Iteration-boundary delivery for subagent and parent mailboxes."""

from __future__ import annotations

import hashlib
import json
import logging
from collections.abc import Mapping, Sequence
from typing import Any, Callable

from backend.agent.context import ContextBuilder
from backend.agent.run_context import RunContext
from backend.agent.runtime import AgentRuntime
from backend.agent.runtime_records import source_agent_status_value
from backend.agent.state import AgentState
from backend.agent.agent_identity import AgentPath, coordination_agent_id
from backend.llm.native_compaction import native_compaction_windows
from backend.llm.responses_input import agent_message_response_item
from backend.tools.base import truncate_tool_result
from backend.permissions.checker import normalize_permission_mode_token


logger = logging.getLogger(__name__)


def _canonical_agent_item_fingerprint(item: Mapping[str, Any]) -> str:
    payload = {
        "type": "agent_message",
        "author": item.get("author"),
        "recipient": item.get("recipient"),
        "content": item.get("content"),
    }
    encoded = json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return "agent:" + hashlib.sha256(encoded).hexdigest()


def _text_delivery_fingerprint(text: str) -> str:
    normalized = str(text or "").strip().encode("utf-8")
    return "text:" + hashlib.sha256(normalized).hexdigest()


def delivery_evidence_fingerprint(model_input: Mapping[str, Any]) -> str:
    """Stable delivery fingerprint for a mailbox or parent notification payload."""
    provider_items = model_input.get("provider_items")
    if isinstance(provider_items, list) and provider_items:
        first = provider_items[0]
        if isinstance(first, Mapping) and first.get("type") == "agent_message":
            return _canonical_agent_item_fingerprint(first)
    return _text_delivery_fingerprint(str(model_input.get("content") or ""))


def collect_message_delivery_fingerprints(messages: Sequence[Any]) -> set[str]:
    """Collect fingerprints of all agent/user delivery payloads visible in messages."""
    found: set[str] = set()
    for message in messages:
        windows = native_compaction_windows(message)
        if windows:
            for window in windows:
                for item in window.get("output") or ():
                    if not isinstance(item, Mapping):
                        continue
                    if item.get("type") == "agent_message":
                        found.add(_canonical_agent_item_fingerprint(item))
                    elif item.get("role") == "user":
                        raw_content = item.get("content")
                        if isinstance(raw_content, str):
                            if raw_content.strip():
                                found.add(_text_delivery_fingerprint(raw_content))
                        elif isinstance(raw_content, list):
                            parts: list[str] = []
                            for part in raw_content:
                                if isinstance(part, Mapping) and part.get("type") in {"input_text", "text"}:
                                    text = str(part.get("text") or "")
                                    if text.strip():
                                        found.add(_text_delivery_fingerprint(text))
                                        parts.append(text)
                            if parts:
                                found.add(_text_delivery_fingerprint("\n".join(parts)))
            continue
        for item in (getattr(message, "provider_items", None) or ()):
            if isinstance(item, Mapping) and item.get("type") == "agent_message":
                found.add(_canonical_agent_item_fingerprint(item))
        content = str(getattr(message, "content", "") or "")
        if content.strip():
            found.add(_text_delivery_fingerprint(content))
        if getattr(message, "runtime_context", ""):
            stripped = ContextBuilder._strip_trusted_runtime_context(message)
            if stripped.strip():
                found.add(_text_delivery_fingerprint(stripped))
        user_parts = getattr(message, "user_text_parts", None)
        if callable(user_parts) and getattr(message, "role", "") == "user":
            try:
                for part in user_parts():
                    if str(part or "").strip():
                        found.add(_text_delivery_fingerprint(str(part)))
            except Exception:
                pass
    return found


def checkpoint_parent_notification_deliveries(
    state: AgentState,
    *,
    history: Sequence[Any],
    sampled_through: int,
    run_id: str,
    conversation_id: str,
    session_id: str,
) -> dict[str, Any]:
    """Bind existing pending delivery IDs to the exact unsampled snapshot.

    This records context membership, never sampling or acknowledgement. Keep it
    with canonical checkpoint context rather than bounded diagnostic metadata.
    """
    prompt_context = state.prompt_context
    if not isinstance(prompt_context, dict):
        return {}
    ids = prompt_context.get("delivered_parent_notification_ids")
    evidence = prompt_context.get("delivered_parent_notification_evidence")
    if not isinstance(ids, list) or not isinstance(evidence, dict):
        return {}
    available: dict[str, list[int]] = {}
    for message in history:
        sequence = getattr(message, "timestamp_ms", None)
        if type(sequence) is not int or sequence <= sampled_through:
            continue
        for fingerprint in collect_message_delivery_fingerprints([message]):
            available.setdefault(fingerprint, []).append(sequence)
    candidates: list[tuple[str, str]] = []
    seen_ids: set[str] = set()
    for notification_id in ids:
        if (
            not isinstance(notification_id, str)
            or not notification_id
            or notification_id != notification_id.strip()
            or notification_id in seen_ids
        ):
            continue
        fingerprint = evidence.get(notification_id)
        if not isinstance(fingerprint, str):
            continue
        seen_ids.add(notification_id)
        candidates.append((notification_id, fingerprint))
    ids_by_fingerprint: dict[str, list[str]] = {}
    for notification_id, fingerprint in candidates:
        ids_by_fingerprint.setdefault(fingerprint, []).append(notification_id)
    entries = []
    for fingerprint, notification_ids in ids_by_fingerprint.items():
        sequences = available.get(fingerprint, ())
        # Repeated payloads can legitimately represent independent messages.
        # Bind them only when the canonical unsampled history contains exactly
        # one message per delivered identity; a partial or extra match cannot
        # prove which notification was retained, so keep the whole group
        # replayable instead of minting an ambiguous receipt.
        if len(notification_ids) != len(sequences):
            continue
        entries.extend({
            "notification_id": notification_id,
            "fingerprint": fingerprint,
            "message_timestamp_ms": sequence,
        } for notification_id, sequence in zip(notification_ids, sequences))
    if not entries:
        return {}
    return {
        "schema_version": 1,
        "run_id": run_id,
        "conversation_id": conversation_id,
        "session_id": session_id,
        "delivery_count": len(entries),
        "deliveries": entries,
    }


def reconcile_delivered_mail_after_compaction(
    state: AgentState | None,
    *,
    pre_history: Sequence[Any],
    post_history: Sequence[Any],
    sampled_through: int = 0,
) -> None:
    """Drop un-sampled pending delivery IDs/claims whose payload did not survive compaction.

    Never acknowledges dropped notifications or claims so they remain replayable
    instead of being falsely acknowledged after the next ordinary inference.
    """
    if state is None or not isinstance(state.prompt_context, dict):
        return
    prompt_context = state.prompt_context
    present = collect_message_delivery_fingerprints(post_history)

    pre_unsampled_agent_fps: set[str] = set()
    for message in pre_history:
        seq = getattr(message, "timestamp_ms", None)
        is_unsampled = seq is None or int(seq or 0) > sampled_through
        if not is_unsampled:
            continue
        for item in (getattr(message, "provider_items", None) or ()):
            if isinstance(item, Mapping) and item.get("type") == "agent_message":
                pre_unsampled_agent_fps.add(_canonical_agent_item_fingerprint(item))

    all_unsampled_agents_dropped = bool(
        pre_unsampled_agent_fps and not (pre_unsampled_agent_fps & present)
    )

    parent_evidence = prompt_context.get("delivered_parent_notification_evidence")
    raw_parent_ids = prompt_context.get("delivered_parent_notification_ids")
    if isinstance(raw_parent_ids, list) and raw_parent_ids:
        if isinstance(parent_evidence, dict) and parent_evidence:
            kept_ids: list[str] = []
            for nid in raw_parent_ids:
                key = str(nid or "").strip()
                if not key:
                    continue
                fp = parent_evidence.get(key)
                if fp is None or fp in present:
                    kept_ids.append(key)
                else:
                    parent_evidence.pop(key, None)
            if kept_ids:
                prompt_context["delivered_parent_notification_ids"] = kept_ids
            else:
                prompt_context.pop("delivered_parent_notification_ids", None)
            if not parent_evidence:
                prompt_context.pop("delivered_parent_notification_evidence", None)
        elif all_unsampled_agents_dropped:
            prompt_context.pop("delivered_parent_notification_ids", None)

    claim_evidence = prompt_context.get("delivered_swarm_claim_evidence")
    raw_claims = prompt_context.get("delivered_swarm_message_claims")
    if isinstance(raw_claims, list) and raw_claims:
        if isinstance(claim_evidence, dict) and claim_evidence:
            kept_claims = []
            for claim in raw_claims:
                token = str(getattr(claim, "claim_token", "") or "")
                fp = claim_evidence.get(token)
                if fp is None or fp in present:
                    kept_claims.append(claim)
                else:
                    claim_evidence.pop(token, None)
            if kept_claims:
                prompt_context["delivered_swarm_message_claims"] = kept_claims
            else:
                prompt_context.pop("delivered_swarm_message_claims", None)
            if not claim_evidence:
                prompt_context.pop("delivered_swarm_claim_evidence", None)
        elif all_unsampled_agents_dropped:
            prompt_context.pop("delivered_swarm_message_claims", None)
    state.prompt_context = prompt_context


def _run_is_conversation_leader(
    runtime: AgentRuntime,
    run_id: Any,
    conversation_id: str,
) -> bool:
    """Whether ``run_id`` is the leader lineage of ``conversation_id``.

    The leader's run id is query-run scoped, so it differs on every leader
    turn; a teammate is spawned under one of them. Every such turn is a root
    run of the same conversation, so recognizing the leader by its conversation
    (not by a captured run id) keeps shutdown and plan coordination working
    across turns. A sibling teammate resolves to a subagent, never a root run.
    """
    candidate = str(run_id or "").strip()
    if not candidate:
        return False
    record = runtime.get_run(candidate)
    return (
        record is not None
        and not record.parent_run_id
        and record.role == "main"
        and str(getattr(record, "conversation_id", "") or "") == str(conversation_id or "")
    )


def _plan_approval_request(message: Any) -> dict[str, Any] | None:
    try:
        payload = json.loads(str(getattr(message, "content", "") or ""))
    except (TypeError, ValueError):
        return None
    if not isinstance(payload, dict) or payload.get("type") != "plan_approval_request":
        return None
    required = ("from", "timestamp", "plan_file_path", "plan_content", "request_id")
    if any(not isinstance(payload.get(key), str) or not payload[key].strip() for key in required):
        return None
    return payload


def _plan_approval_response(message: Any) -> dict[str, Any] | None:
    try:
        payload = json.loads(str(getattr(message, "content", "") or ""))
    except (TypeError, ValueError):
        return None
    if not isinstance(payload, dict) or payload.get("type") != "plan_approval_response":
        return None
    request_id = str(payload.get("request_id") or "").strip()
    if not request_id or not isinstance(payload.get("approved"), bool):
        return None
    return payload


async def _handle_teammate_plan_approval_responses(
    *,
    runtime: AgentRuntime,
    participant_id: str,
    mailbox_epoch: int,
    agent_path: str,
    conversation_id: str,
    metadata: dict[str, Any],
    run_context: RunContext,
) -> int:
    record = runtime.get_subagent(participant_id)
    if (
        record is None
        or not bool(getattr(record, "plan_mode_required", False))
        or not bool(getattr(record, "awaiting_plan_approval", False))
    ):
        return 0
    active_request_id = str(getattr(record, "active_plan_request_id", "") or "")
    if not active_request_id:
        return 0
    team_name = str(getattr(record, "team_name", "") or "")
    messages = runtime.list_swarm_messages(
        participant_id=participant_id,
        conversation_id=conversation_id,
        since_seq=0,
        limit=1,
        mailbox_epoch=mailbox_epoch,
        message_kind="plan_approval_response",
        correlation_id=active_request_id,
    )
    for message in messages:
        response = _plan_approval_response(message)
        if response is None or response.get("request_id") != active_request_id:
            continue
        if not _run_is_conversation_leader(
            runtime, getattr(message, "sender_id", ""), conversation_id,
        ):
            continue
        if str(getattr(message, "team_name", "") or "") != team_name:
            continue
        if int(getattr(message, "recipient_mailbox_epoch", 0) or 0) != mailbox_epoch:
            continue
        if bool(response.get("approved")):
            # Reject an unsupported mode instead of silently weakening it to
            # The parent ceiling is applied by the setter downstream.
            target_mode = normalize_permission_mode_token(
                response.get("permission_mode")
            )
            setter = run_context.permission_mode_setter
            if callable(setter):
                result = setter(target_mode, source="teammate.plan_approved")
                if hasattr(result, "__await__"):
                    await result
            metadata["awaiting_plan_approval"] = False
            metadata["active_plan_request_id"] = ""
            runtime.update_subagent_lifecycle(
                participant_id,
                awaiting_plan_approval=False,
                active_plan_request_id="",
                current_activity="approved",
                agent_path=agent_path,
                mailbox_epoch=mailbox_epoch,
            )
        else:
            metadata["awaiting_plan_approval"] = False
            metadata["active_plan_request_id"] = ""
            runtime.update_subagent_lifecycle(
                participant_id,
                awaiting_plan_approval=False,
                active_plan_request_id="",
                current_activity="plan_rejected",
                agent_path=agent_path,
                mailbox_epoch=mailbox_epoch,
            )
        consumed_ids = metadata.get("_consumed_lifecycle_message_ids")
        if not isinstance(consumed_ids, list):
            consumed_ids = []
        message_id = str(getattr(message, "message_id", "") or "").strip()
        if message_id and message_id not in consumed_ids:
            consumed_ids.append(message_id)
        metadata["_consumed_lifecycle_message_ids"] = consumed_ids[-256:]
        return 1
    return 0


_PLAN_APPROVAL_AUTO_MODES = {"bypass"}
_PLAN_APPROVAL_GRANTABLE_MODES = {"confirm", "auto", "bypass", "plan"}


def _leader_plan_review_required(
    metadata: dict[str, Any] | None,
    run_context: RunContext,
) -> bool:
    """Approval belongs to the user unless the session pre-authorized it.

    ``bypass`` sessions already grant broad execution without
    per-action confirmation, so the leader may answer teammate plan requests
    directly.  Every other mode must surface the request to the client and
    wait for an explicit ``subagent.plan_review`` decision.
    """

    provider = run_context.permission_context_provider
    mode = ""
    if callable(provider):
        context = provider()
        mode = str(getattr(context, "mode", "") or "").strip().lower()
    if not mode:
        mode = str(
            (metadata or {}).get("prompt_mode")
            or (metadata or {}).get("permission_mode")
            or ""
        ).strip().lower()
    return mode not in _PLAN_APPROVAL_AUTO_MODES


async def _handle_parent_plan_approval_requests(
    *,
    runtime: AgentRuntime,
    parent_run_id: str,
    conversation_id: str,
    emit_event: Any | None,
    metadata: dict[str, Any] | None = None,
    run_context: RunContext,
) -> int:
    """Leader-side handling of required-plan teammate requests.

    The mailbox record and sender epoch remain authoritative; a sealed/stale
    sender cannot submit a request.  Approval is the user's decision: only
    sessions that pre-authorize broad execution (bypass) are
    answered by the leader directly; every other request is surfaced to the
    client as ``subagent.plan_approval_requested`` and stays pending until
    the user decides via ``subagent.plan_review`` (or the requester's own
    deadline converts it into an explicit rejection).
    """

    if not parent_run_id:
        return 0
    review_required = _leader_plan_review_required(metadata, run_context)
    surfaced_ids: list[str] = []
    if isinstance(metadata, dict):
        raw_surfaced = metadata.get("_surfaced_plan_request_ids")
        if isinstance(raw_surfaced, list):
            surfaced_ids = [str(item) for item in raw_surfaced if str(item).strip()]
    messages = runtime.list_swarm_messages(
        # The leader is addressed through Claude's stable virtual mailbox;
        # ``parent_run_id`` is an ownership fence, never the recipient id.
        participant_id="parent",
        conversation_id=conversation_id,
        since_seq=0,
        limit=1000,
        message_kind="plan_approval_request",
    )

    handled = 0
    for message in messages:
        if str(getattr(message, "recipient_id", "") or "") != "parent":
            continue
        request = _plan_approval_request(message)
        if request is None:
            continue
        request_id = request["request_id"].strip()
        sender_id = str(getattr(message, "sender_id", "") or "").strip()
        sender = runtime.get_subagent(sender_id)
        if sender is None or str(sender.status or "") != "running":
            continue
        # The teammate was spawned under some leader turn of this conversation;
        # the current leader turn has a different run id. Confirm ownership by
        # the conversation lineage, not by the captured spawn-turn run id.
        if not _run_is_conversation_leader(
            runtime, getattr(sender, "parent_run_id", ""), conversation_id,
        ):
            continue
        parent_run = runtime.get_run(parent_run_id)
        if (
            parent_run is None
            or str(getattr(parent_run, "conversation_id", "") or "") != conversation_id
        ):
            continue
        sender_team = str(getattr(sender, "team_name", "") or "")
        message_team = str(getattr(message, "team_name", "") or "")
        if not sender_team or sender_team != message_team:
            continue
        if str(request.get("from") or "") != str(
            getattr(sender, "teammate_name", "") or ""
        ):
            continue
        if int(getattr(message, "sender_mailbox_epoch", 0) or 0) != int(
            sender.mailbox_epoch or 0
        ):
            continue
        sender_epoch = int(sender.mailbox_epoch or 0)
        if review_required:
            # The user decides.  Surface the pending request once and leave
            # it unanswered; the requester's deadline converts silence into
            # an explicit rejection on its own.
            if request_id not in surfaced_ids:
                if emit_event is not None:
                    await emit_event(
                        "subagent.plan_approval_requested",
                        {
                            "conversation_id": conversation_id,
                            "subagent_id": sender_id,
                            "request_id": request_id,
                            "teammate_name": str(
                                getattr(sender, "teammate_name", "") or ""
                            ),
                            "team_name": str(getattr(message, "team_name", "") or ""),
                            "plan_file_path": str(request.get("plan_file_path") or ""),
                            "plan_content": str(request.get("plan_content") or ""),
                        },
                    )
                    surfaced_ids.append(request_id)
                    if isinstance(metadata, dict):
                        metadata["_surfaced_plan_request_ids"] = surfaced_ids[-256:]
                else:
                    logger.warning(
                        "Teammate plan request %s from %s awaits user review; no client channel available.",
                        request_id,
                        sender_id,
                    )
            continue
        response = runtime.respond_to_teammate_plan(
            leader_run_id=parent_run_id, subagent_id=sender_id,
            conversation_id=conversation_id, request_id=request_id,
            mailbox_epoch=sender_epoch, approved=True,
        )
        if response is None:
            continue
        handled += 1
        if emit_event is not None:
            try:
                await emit_event(
                    "subagent.event",
                    {
                        "conversation_id": conversation_id,
                        "subagent_id": sender_id,
                        "event": {
                            "type": "message",
                            "message": message.public_dict(),
                        },
                    },
                )
                # Structured evidence: a teammate plan was approved without
                # user review. This must be visible, never silent.
                await emit_event(
                    "system_notice",
                    {
                        "title": "Teammate plan auto-approved",
                        "message": (
                            f"Plan request {request_id} from teammate "
                            f"'{request.get('from')}' was approved by the leader "
                            "without user review (granted mode: confirm)."
                        ),
                        "severity": "warning",
                        "plan_approval_auto": True,
                        "request_id": request_id,
                        "teammate_id": sender_id,
                        "granted_permission_mode": "confirm",
                        "plan_file_path": str(request.get("plan_file_path") or ""),
                    },
                )
            except Exception as exc:
                logger.warning("plan approval request event failed: %s", exc)
        logger.warning(
            "Leader auto-approved teammate plan request %s from %s; granted mode 'confirm' without user review.",
            request_id,
            sender_id,
        )
    return handled


def _mailbox_deliverable(metadata: dict[str, Any], run_context: RunContext) -> bool:
    owner = run_context.turn_input_queue
    predicate = getattr(owner, "mailbox_deliverable", None)
    if not callable(predicate):
        return True
    run_id = str(metadata.get("run_id") or "").strip()
    try:
        return bool(predicate(run_id))
    except Exception as exc:
        logger.debug("turn mailbox phase check failed: %s", exc)
        return False


def subagent_mailbox_participant_id(metadata: dict[str, Any]) -> str:
    if str(metadata.get("agent_mode") or "").strip().lower() != "subagent":
        return "parent" if str(metadata.get("run_id") or "").strip() else ""
    return coordination_agent_id(metadata)


# Mailbox payloads that belong to lifecycle handlers, never to the model.
_STRUCTURED_PROTOCOL_TYPES = frozenset({
    "shutdown_request",
    "shutdown_response",
    "plan_approval_request",
    "plan_approval_response",
    "permission_request",
    "permission_response",
})


def _structured_payload(message: Any) -> dict[str, Any] | None:
    content = str(getattr(message, "content", "") or "").strip()
    if not content.startswith("{"):
        return None
    try:
        payload = json.loads(content)
    except (TypeError, ValueError):
        return None
    return payload if isinstance(payload, dict) and payload.get("type") else None


def is_structured_protocol_message(message: Any) -> bool:
    payload = _structured_payload(message)
    return payload is not None and str(payload.get("type")) in _STRUCTURED_PROTOCOL_TYPES


def select_model_visible_messages(messages: list[Any]) -> list[Any]:
    """Drop protocol payloads and keep only the latest idle notice per teammate."""
    latest_idle: dict[str, int] = {}
    idle_index: dict[int, str] = {}
    for index, message in enumerate(messages):
        payload = _structured_payload(message)
        if payload is not None and payload.get("type") == "idle_notification":
            sender = str(payload.get("from") or getattr(message, "sender_id", "") or "")
            idle_index[index] = sender
            latest_idle[sender] = index
    visible: list[Any] = []
    for index, message in enumerate(messages):
        if is_structured_protocol_message(message):
            continue
        if index in idle_index and latest_idle.get(idle_index[index]) != index:
            continue
        visible.append(message)
    return visible


def _render_mailbox_line(message: Any) -> str:
    seq = int(getattr(message, "seq", 0) or 0)
    sender = str(getattr(message, "sender_id", "") or "unknown")
    recipient = str(getattr(message, "recipient_id", "") or "")
    task_id = str(getattr(message, "task_id", "") or "")
    task_suffix = f" task={task_id}" if task_id else ""
    payload = _structured_payload(message)
    if payload is not None and payload.get("type") == "idle_notification":
        teammate = str(payload.get("from") or sender)
        summary = str(payload.get("summary") or "").strip()
        body = f"teammate {teammate} is idle and available"
        if summary:
            body += f". Last turn: {summary}"
        return f"- seq={seq} from={sender} to={recipient}{task_suffix}: {body}"
    content = str(getattr(message, "content", "") or "").strip()
    return f"- seq={seq} from={sender} to={recipient}{task_suffix}: {content}"


def format_subagent_mailbox_injection(messages: list[Any]) -> str:
    lines = [
        "<subagent_mailbox>",
        "New coordination messages addressed to this agent arrived while it was running. Treat them as current parent/teammate instructions and adjust the next step accordingly.",
    ]
    lines.extend(_render_mailbox_line(message) for message in messages)
    lines.append("</subagent_mailbox>")
    return "\n".join(lines)


def mailbox_agent_input_messages(messages: list[Any]) -> list[dict[str, Any]]:
    """Keep Source agent inputs native and legacy mailbox text in delivery order."""
    inputs = []
    legacy = []
    for message in messages:
        if getattr(message, "content_kind", "") == "agent_message_board.notification":
            if legacy:
                inputs.append({"content": format_subagent_mailbox_injection(legacy), "provider_items": []})
                legacy = []
            inputs.append({
                "content": message.content,
                "provider_items": [],
                "content_kind": "agent_message_board.notification",
            })
            continue
        if getattr(message, "author_agent_path", ""):
            if legacy:
                inputs.append({"content": format_subagent_mailbox_injection(legacy), "provider_items": []})
                legacy = []
            item = agent_message_response_item(author=message.author_agent_path,
                recipient=message.recipient_agent_path, content=message.content,
                encrypted_content=message.encrypted_content,
                trigger_turn=message.delivery_mode == "trigger_turn")
            inputs.append({"content": "", "provider_items": [item]})
        else:
            legacy.append(message)
    if legacy:
        inputs.append({"content": format_subagent_mailbox_injection(legacy), "provider_items": []})
    return inputs


async def inject_subagent_mailbox_updates(
    *,
    ctx: ContextBuilder,
    state: AgentState,
    metadata: dict[str, Any],
    conversation_id: str,
    emit_event: Any | None = None,
    run_context: RunContext | None = None,
    before_inject: Callable[[], None] | None = None,
) -> int:
    """Pull addressed messages into a subagent at an iteration boundary."""
    if run_context is None or not _mailbox_deliverable(metadata, run_context):
        return 0
    participant_id = subagent_mailbox_participant_id(metadata)
    runtime = run_context.agent_runtime
    list_messages = getattr(runtime, "list_swarm_messages", None)
    if not participant_id or not callable(list_messages):
        return 0

    prompt_context = state.prompt_context if isinstance(state.prompt_context, dict) else {}
    highwater_key = f"subagent_mailbox_highwater:{participant_id}"
    try:
        since_seq = int(prompt_context.get(highwater_key) or 0)
    except (TypeError, ValueError):
        since_seq = 0
    participant_record = getattr(runtime, "get_subagent", lambda _id: None)(participant_id)
    current_epoch = int(getattr(participant_record, "mailbox_epoch", 0) or 0)
    current_agent_path = str(getattr(participant_record, "agent_path", "") or "")
    current_started_at = int(getattr(participant_record, "started_at", 0) or 0)
    if participant_record is not None:
        await _handle_teammate_plan_approval_responses(
            runtime=runtime,
            participant_id=participant_id,
            mailbox_epoch=current_epoch,
            agent_path=current_agent_path,
            conversation_id=conversation_id,
            metadata=metadata,
            run_context=run_context,
        )

    def belongs_to_current_incarnation(message: Any) -> bool:
        recipient = str(getattr(message, "recipient_id", "") or "")
        if recipient in {"all", "*"}:
            recipient_epochs = getattr(message, "recipient_mailbox_epochs", None)
            if recipient_epochs:
                return participant_id in recipient_epochs and int(recipient_epochs[participant_id]) == current_epoch
            created_at = int(getattr(message, "created_at", 0) or 0)
            return current_epoch <= 1 and (not current_started_at or created_at >= current_started_at)
        target_epoch = int(getattr(message, "recipient_mailbox_epoch", 0) or 0)
        return target_epoch == current_epoch or (target_epoch == 0 and current_epoch <= 1)

    # Claims remain the only delivery authority. The read-only history scan is
    # solely for recording old-incarnation messages once, so operators can see
    # that they were fenced instead of silently disappearing.
    addressed_messages = [
        message
        for message in list_messages(
            participant_id=participant_id,
            conversation_id=conversation_id,
            since_seq=since_seq,
            limit=100,
        )
        if str(getattr(message, "recipient_id", "") or "") in {participant_id, "all", "*"}
    ]
    stale_messages = [
        message for message in addressed_messages
        if not belongs_to_current_incarnation(message)
    ]
    stale_count = len(stale_messages)
    observed_highwater = max(
        (int(getattr(message, "seq", 0) or 0) for message in addressed_messages),
        default=since_seq,
    )

    claim_messages = getattr(runtime, "claim_swarm_messages", None)
    claims: list[Any] = []
    if callable(claim_messages):
        # The durable delivery ledger is authoritative. Do not filter claims by
        # the in-memory high-water: an unacked lease may expire behind a newer
        # sequence and must remain replayable after a crash.
        claims = claim_messages(
            participant_id=participant_id,
            mailbox_epoch=current_epoch,
            conversation_id=conversation_id,
            since_seq=0,
            limit=100,
        )
        consumed_ids = {
            str(item).strip()
            for item in (metadata.get("_consumed_lifecycle_message_ids") or [])
            if str(item).strip()
        }
        lifecycle_claims = []
        messages = []
        for claim in claims:
            if (
                str(getattr(claim.message, "message_id", "") or "").strip() in consumed_ids
                or is_structured_protocol_message(claim.message)
            ):
                # Lifecycle payloads are handled by their own consumers (plan
                # approval, shutdown). They are never model instructions.
                lifecycle_claims.append(claim)
            else:
                messages.append(claim.message)
        if lifecycle_claims:
            runtime.ack_swarm_message_claims(lifecycle_claims)
            claims = [claim for claim in claims if claim not in lifecycle_claims]
        visible_messages = select_model_visible_messages(messages)
        superseded_ids = {
            str(getattr(message, "message_id", "") or "")
            for message in messages
        } - {str(getattr(message, "message_id", "") or "") for message in visible_messages}
        if superseded_ids:
            superseded_claims = [
                claim for claim in claims
                if str(getattr(claim.message, "message_id", "") or "") in superseded_ids
            ]
            if superseded_claims:
                runtime.ack_swarm_message_claims(superseded_claims)
                claims = [claim for claim in claims if claim not in superseded_claims]
        messages = visible_messages
    else:
        if not addressed_messages:
            return 0
        messages = [message for message in addressed_messages if belongs_to_current_incarnation(message)]
    if not messages:
        if stale_count:
            prompt_context[highwater_key] = max(since_seq, observed_highwater)
            state.prompt_context = prompt_context
            state.mark_transition(
                "subagent_mailbox_stale_sealed",
                stale_count=stale_count,
                mailbox_epoch=current_epoch,
                high_water=observed_highwater,
            )
        return 0

    max_seq = max(int(getattr(message, "seq", 0) or 0) for message in messages)

    injected_inputs: list[tuple[list[Any], dict[str, Any]]] = []
    try:
        if before_inject is not None:
            before_inject()
        legacy_batch: list[Any] = []
        for message in messages:
            if getattr(message, "content_kind", "") == "agent_message_board.notification":
                if legacy_batch:
                    legacy_input = {"content": format_subagent_mailbox_injection(legacy_batch), "provider_items": []}
                    ctx.append_user(legacy_input["content"])
                    injected_inputs.append((list(legacy_batch), legacy_input))
                    legacy_batch.clear()
                board_input = {
                    "content": message.content,
                    "provider_items": [],
                    "content_kind": "agent_message_board.notification",
                }
                ctx.append_message_board_notification(board_input["content"])
                injected_inputs.append(([message], board_input))
            elif getattr(message, "author_agent_path", ""):
                if legacy_batch:
                    legacy_input = {"content": format_subagent_mailbox_injection(legacy_batch), "provider_items": []}
                    ctx.append_user(legacy_input["content"])
                    injected_inputs.append((list(legacy_batch), legacy_input))
                    legacy_batch.clear()
                item = agent_message_response_item(
                    author=message.author_agent_path,
                    recipient=message.recipient_agent_path,
                    content=message.content,
                    encrypted_content=message.encrypted_content,
                    trigger_turn=message.delivery_mode == "trigger_turn",
                )
                native_input = {"content": "", "provider_items": [item]}
                ctx.append_agent_input_messages([native_input])
                injected_inputs.append(([message], native_input))
            else:
                legacy_batch.append(message)
        if legacy_batch:
            legacy_input = {"content": format_subagent_mailbox_injection(legacy_batch), "provider_items": []}
            ctx.append_user(legacy_input["content"])
            injected_inputs.append((list(legacy_batch), legacy_input))
    except Exception:
        release_claims = getattr(runtime, "release_swarm_message_claims", None)
        if claims and callable(release_claims):
            release_claims(claims)
        raise
    if claims:
        message_fingerprints: dict[str, str] = {}
        for batch_messages, model_input in injected_inputs:
            fp = delivery_evidence_fingerprint(model_input)
            for msg in batch_messages:
                msg_id = str(getattr(msg, "message_id", "") or "")
                if msg_id:
                    message_fingerprints[msg_id] = fp
        pending_claims = prompt_context.get("delivered_swarm_message_claims")
        if not isinstance(pending_claims, list):
            pending_claims = []
        claim_evidence = prompt_context.get("delivered_swarm_claim_evidence")
        if not isinstance(claim_evidence, dict):
            claim_evidence = {}
        known_tokens = {
            str(getattr(claim, "claim_token", "") or "")
            for claim in pending_claims
        }
        for claim in claims:
            token = str(getattr(claim, "claim_token", "") or "")
            if token not in known_tokens:
                pending_claims.append(claim)
                known_tokens.add(token)
            msg_id = str(getattr(getattr(claim, "message", None), "message_id", "") or "")
            if token and msg_id in message_fingerprints:
                claim_evidence[token] = message_fingerprints[msg_id]
        prompt_context["delivered_swarm_message_claims"] = pending_claims
        if claim_evidence:
            prompt_context["delivered_swarm_claim_evidence"] = claim_evidence
    high_water = max(since_seq, max_seq, observed_highwater)
    prompt_context[highwater_key] = high_water
    state.prompt_context = prompt_context
    if stale_count:
        state.mark_transition(
            "subagent_mailbox_stale_sealed",
            stale_count=stale_count,
            mailbox_epoch=current_epoch,
            high_water=high_water,
        )
    state.mark_transition(
        "subagent_mailbox_update",
        message_count=len(messages),
        high_water=high_water,
    )
    if emit_event is not None:
        try:
            await emit_event(
                "subagent.mailbox",
                {
                    "conversation_id": conversation_id,
                    "subagent_id": participant_id,
                    "count": len(messages),
                    "high_water": high_water,
                    "mailbox_epoch": current_epoch,
                    "stale_sealed": stale_count,
                },
            )
        except Exception as exc:
            logger.debug("subagent mailbox event failed: %s", exc)
    return len(messages)


def format_parent_notification_message(item: dict[str, Any]) -> str:
    payload = item.get("payload") if isinstance(item.get("payload"), dict) else {}
    subagent_id = str(item.get("subagent_id") or payload.get("subagent_id") or "").strip()
    if str(item.get("kind") or "").strip() == "async_hook":
        hook_id = str(payload.get("hook_id") or subagent_id or "unknown").strip()
        hook_event = str(payload.get("event") or "hook").strip()
        content = truncate_tool_result(
            str(payload.get("content") or payload.get("error") or "").strip()
        )
        return "\n".join(
            (
                "<hook-notification>",
                f"hook_id: {hook_id}",
                f"event: {hook_event}",
                "status: blocked",
                "message:",
                content or "Hook blocked event",
                "</hook-notification>",
            )
        )
    agent_type = str(payload.get("agent_type") or "").strip() or "subagent"
    status = str(payload.get("status") or item.get("status") or "completed").strip()
    summary = str(payload.get("content") or payload.get("error") or "").strip()
    summary = truncate_tool_result(summary)
    lines = [
        "<task-notification>",
        f"subagent_id: {subagent_id or 'unknown'}",
        f"agent_type: {agent_type}",
        f"status: {status}",
    ]
    prompt_summary = str(payload.get("prompt_summary") or "").strip()
    if prompt_summary:
        lines.append(f"task: {prompt_summary}")
    artifact_id = str(payload.get("artifact_id") or "").strip()
    if artifact_id:
        lines.append(f"artifact_id: {artifact_id}")
    for key in ("duration_ms", "iterations", "tool_call_count"):
        if payload.get(key) is not None:
            lines.append(f"{key}: {payload[key]}")
    if bool(payload.get("timed_out", False)):
        lines.append("timed_out: true")
    if bool(payload.get("detach_from_parent", False)):
        lines.append("detach_from_parent: true")
    lines.extend(("summary:", summary or "(no summary)", "</task-notification>"))
    return "\n".join(lines)


def format_v1_subagent_notification(agent_reference: str, status: Any) -> str:
    """Render Codex V1 <subagent_notification> envelope (subagent_notification.rs:37-47)."""
    import json

    envelope = json.dumps(
        {
            "agent_path": str(agent_reference or "").strip(),
            "status": status,
        },
        ensure_ascii=False,
    )
    return f"<subagent_notification>\n{envelope}\n</subagent_notification>"


def _parent_notification_model_input(item: dict[str, Any], runtime: AgentRuntime) -> dict[str, Any] | None:
    payload = item["payload"]
    if item["kind"] != "subagent_completed":
        return {"content": format_parent_notification_message(item), "provider_items": []}
    spawn_version = str(payload.get("source_spawn_version") or "").strip().lower()
    child = None
    if spawn_version == "v2":
        author, recipient = payload["author_agent_path"], payload["recipient_agent_path"]
    else:
        # Existing completion outboxes lack origin fields. Their durable child
        # record retains the actual version and path across a cold restart.
        child = runtime.get_subagent(item["subagent_id"]) or runtime.load_persisted_subagent(item["subagent_id"])
        child_version = str(
            (child.resume_config.get("source_spawn_version") if child is not None else "") or spawn_version
        ).strip().lower()
        if child_version == "v1":
            terminal_reason = payload.get("terminal_reason", "")
            if payload.get("status") == "partial" and "terminal_reason" not in payload:
                snap = runtime.get_subagent_snapshot(item["subagent_id"])
                if isinstance(snap, dict) and isinstance(snap.get("result"), dict):
                    terminal_reason = snap["result"].get("terminal_reason", "")
            guardian_denials = payload.get("codex_error_info") == "too_many_denials"
            v1_status = (
                {"errored": payload.get("error", "")}
                if guardian_denials
                else source_agent_status_value(
                    payload.get("status", "completed"),
                    content=payload.get("content", ""),
                    error=payload.get("error", ""),
                    terminal_reason=terminal_reason,
                )
            )
            reference = (
                str(getattr(child, "agent_path", "") or "").strip()
                or str(payload.get("author_agent_path") or "").strip()
                or str(item.get("subagent_id") or "").strip()
            )
            return {
                "content": format_v1_subagent_notification(reference, v1_status),
                "provider_items": [],
            }
        if child is None or child_version != "v2":
            return {"content": format_parent_notification_message(item), "provider_items": []}
        path = AgentPath.parse(child.agent_path)
        author, recipient = path.logical_name, AgentPath(path.segments[:-1]).logical_name
    terminal_reason = payload.get("terminal_reason", "")
    if payload["status"] == "partial" and "terminal_reason" not in payload:
        terminal_reason = runtime.get_subagent_snapshot(item["subagent_id"])["result"]["terminal_reason"]
    guardian_denials = payload.get("codex_error_info") == "too_many_denials"
    status = ({"errored": payload["error"]} if guardian_denials else
        source_agent_status_value(payload["status"], content=payload["content"],
            error=payload["error"], terminal_reason=terminal_reason))
    if status in ("pending_init", "running", "interrupted"):
        return None
    if isinstance(status, dict) and "completed" in status:
        content = status["completed"] or ""
    elif isinstance(status, dict):
        from backend.mcp.result_projection import _truncate_text

        error = _truncate_text(status["errored"], "tokens", 900)
        if guardian_denials:
            content = (f"Agent interrupted by Guardian: {error}\n\nTell the user this agent stopped after repeated Guardian denials. "
                "Do not resume this agent or retry its blocked work until the user explicitly confirms that it should continue.")
        else:
            content = (f"Agent errored: {error}\n\nThis agent's turn failed. If you still need this agent, "
                "use the available collaboration tools to give it another task.")
    else:
        content = {"shutdown": "Agent shut down.", "not_found": "Agent was not found."}[status]
    native = agent_message_response_item(author=author, recipient=recipient, content=content,
        trigger_turn=False, message_type="FINAL_ANSWER")
    return {"content": "", "provider_items": [native]}


async def inject_parent_notifications(
    *,
    ctx: ContextBuilder,
    state: AgentState,
    metadata: dict[str, Any],
    runtime: AgentRuntime | None,
    run_context: RunContext | None = None,
    parent_run_id: str = "",
    conversation_id: str = "",
    emit_event: Any | None = None,
    before_inject: Callable[[], None] | None = None,
) -> int:
    """Inject durable child completion notifications into a parent turn."""
    if run_context is None or not _mailbox_deliverable(metadata, run_context):
        return 0
    agent_mode = str(metadata.get("agent_mode") or "").strip().lower()
    agent_role = str(metadata.get("agent_role") or metadata.get("role") or "main").strip().lower()
    if agent_role == "side_query":
        return 0
    if runtime is None:
        return 0

    parent_run_id = str(parent_run_id or "").strip()
    if agent_mode == "subagent":
        parent_run_id = coordination_agent_id(metadata)
        if not parent_run_id:
            return 0
    conversation_id = str(conversation_id or "").strip()
    if not parent_run_id and not conversation_id:
        return 0
    await _handle_parent_plan_approval_requests(
        runtime=runtime,
        parent_run_id=parent_run_id,
        conversation_id=conversation_id,
        emit_event=emit_event,
        metadata=metadata,
        run_context=run_context,
    )

    list_notifications = getattr(runtime, "list_parent_notifications", None)
    ack_notification = getattr(runtime, "ack_parent_notification", None)
    mark_delivered = getattr(runtime, "mark_parent_notification_delivered", None)
    mark_failed = getattr(runtime, "mark_parent_notification_failed", None)
    if not callable(list_notifications) or not callable(ack_notification):
        return 0
    notifications = list_notifications(
        parent_run_id=parent_run_id,
        conversation_id=conversation_id,
    )
    prompt_context = state.prompt_context if isinstance(state.prompt_context, dict) else {}
    already_injected = {
        str(value or "").strip()
        for value in prompt_context.get("delivered_parent_notification_ids", [])
        if str(value or "").strip()
    }
    pending = [
        item for item in notifications
        if isinstance(item, dict)
        and str(item.get("status") or "pending") in {"pending", "delivered", "failed"}
        and str(item.get("notification_id") or "").strip() not in already_injected
    ]
    if not pending:
        return 0

    injected = 0
    for item in pending:
        notification_id = str(item.get("notification_id") or "").strip()
        if not notification_id:
            continue
        if str(item.get("kind") or "") == "mailbox_wake":
            # The marker only exists to start this turn; the message itself
            # was delivered through the mailbox claim above.
            ack_notification(
                notification_id,
                parent_run_id=parent_run_id,
                conversation_id=conversation_id,
            )
            continue
        subagent_id = str(item.get("subagent_id") or "").strip()
        item_epoch = int(item.get("mailbox_epoch") or 0)
        if subagent_id and item_epoch:
            accepts_notification = getattr(runtime, "accepts_parent_notification", None)
            if callable(accepts_notification):
                accepted = bool(accepts_notification(
                    subagent_id=subagent_id,
                    mailbox_epoch=item_epoch,
                    parent_run_id=parent_run_id,
                ))
            else:
                get_subagent = getattr(runtime, "get_subagent", None)
                current = get_subagent(subagent_id) if callable(get_subagent) else None
                current_epoch = int(getattr(current, "mailbox_epoch", 0) or 0) if current else 0
                accepted = not current_epoch or current_epoch == item_epoch
            if not accepted:
                ack_notification(
                    notification_id,
                    parent_run_id=parent_run_id,
                    conversation_id=conversation_id,
                )
                continue
        try:
            model_input = _parent_notification_model_input(item, runtime)
            if model_input is None:
                ack_notification(notification_id, parent_run_id=parent_run_id, conversation_id=conversation_id)
                continue
            if before_inject is not None:
                before_inject()
            if model_input["provider_items"]:
                ctx.append_agent_input_messages([model_input])
            else:
                ctx.append_user(model_input["content"])
            if subagent_id:
                raw_collected = prompt_context.get("collected_subagent_ids", [])
                collected = {
                    str(value or "").strip()
                    for value in raw_collected
                    if str(value or "").strip()
                } if isinstance(raw_collected, (list, tuple, set)) else set()
                collected.add(subagent_id)
                prompt_context["collected_subagent_ids"] = sorted(collected)
            already_injected.add(notification_id)
            prompt_context["delivered_parent_notification_ids"] = sorted(already_injected)
            parent_evidence = prompt_context.get("delivered_parent_notification_evidence")
            if not isinstance(parent_evidence, dict):
                parent_evidence = {}
            parent_evidence[notification_id] = delivery_evidence_fingerprint(model_input)
            prompt_context["delivered_parent_notification_evidence"] = parent_evidence
            state.prompt_context = prompt_context
            if callable(mark_delivered):
                mark_delivered(
                    notification_id,
                    parent_run_id=parent_run_id,
                    conversation_id=conversation_id,
                )
            else:
                # Compatibility for older/headless runtimes without the
                # delivered state. Production acknowledges only after a model
                # request has consumed the notification.
                ack_notification(
                    notification_id,
                    parent_run_id=parent_run_id,
                    conversation_id=conversation_id,
                )
            injected += 1
        except Exception as exc:
            if callable(mark_failed):
                mark_failed(
                    notification_id,
                    str(exc),
                    parent_run_id=parent_run_id,
                    conversation_id=conversation_id,
                )
            raise

    if injected:
        state.mark_transition(
            "parent_notification_inject",
            message_count=injected,
            parent_run_id=parent_run_id,
            conversation_id=conversation_id,
        )
        if emit_event is not None:
            try:
                await emit_event(
                    "parent.notifications",
                    {
                        "count": injected,
                        "parent_run_id": parent_run_id,
                        "conversation_id": conversation_id,
                    },
                )
            except Exception as exc:
                logger.debug("parent notification event failed: %s", exc)
    return injected
