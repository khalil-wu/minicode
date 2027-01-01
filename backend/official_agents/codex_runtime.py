"""Native Codex app-server threads and turns.

Protocol verified against codex-cli 0.167.1 generated JSON schemas. MiniCode
never receives or repackages the official agent's authentication credentials.
"""
from __future__ import annotations

import asyncio
from contextlib import suppress
import re
from typing import Any

from backend.agent.message import AgentEvent
from backend.secret_redaction import redact_secrets
from .codex_pool import acquire_codex_session
from .transport import AgentProtocolError, ServerRequestResolved, await_client_response


_RECONNECT_PROGRESS_RE = re.compile(r"^Reconnecting(?:\.\.\.|…)?\s+(\d+)\/(\d+)")
_COMMAND_ACTION_TYPES = {"read", "search", "listFiles", "unknown"}


def _normalize_plan_status(raw_status: Any) -> str:
    value = str(raw_status or "").strip().lower()
    if value in {"inprogress", "in_progress"}:
        return "in_progress"
    if value in {"completed", "done"}:
        return "completed"
    return "pending"


def _sanitize_command_actions(raw_actions: Any) -> list[dict[str, Any]] | None:
    if not isinstance(raw_actions, (list, tuple)) or not raw_actions:
        return None
    sanitized: list[dict[str, Any]] = []
    for action in raw_actions:
        if not isinstance(action, dict):
            continue
        kind = str(action.get("type") or "").strip()
        command = action.get("command")
        if kind not in _COMMAND_ACTION_TYPES or not isinstance(command, str):
            continue
        item: dict[str, Any] = {"type": kind, "command": command}
        if kind == "read":
            name = action.get("name")
            path = action.get("path")
            if not isinstance(name, str) or not isinstance(path, str) or not path.strip():
                continue
            item["name"] = name
            item["path"] = path
        elif kind == "search":
            for opt in ("query", "path"):
                if opt in action and isinstance(action[opt], str):
                    item[opt] = action[opt]
        elif kind == "listFiles":
            if "path" in action and isinstance(action["path"], str):
                item["path"] = action["path"]
        sanitized.append(item)
    return sanitized or None


def _codex_retry_progress_event(turn_id: str, retry_seq: int, data: dict[str, Any]) -> AgentEvent:
    err = data.get("error") if isinstance(data.get("error"), dict) else {}
    raw_message = str(err.get("message") or "").strip()
    additional = str(err.get("additionalDetails") or "").strip()
    attempt: int | None = None
    max_retries: int | None = None
    match = _RECONNECT_PROGRESS_RE.match(raw_message)
    if match:
        attempt = int(match.group(1))
        max_retries = max(attempt, int(match.group(2)))
    error_info = err.get("codexErrorInfo")
    status_code: int | None = None
    provider_error_code = ""
    if isinstance(error_info, str):
        if error_info == "serverOverloaded":
            provider_error_code = "server_is_overloaded"
        else:
            provider_error_code = error_info[:128]
    elif isinstance(error_info, dict):
        disconnected = error_info.get("responseStreamDisconnected")
        if isinstance(disconnected, dict) and isinstance(disconnected.get("httpStatusCode"), int):
            code = disconnected["httpStatusCode"]
            if 100 <= code <= 599:
                status_code = code
    detail_parts = [part for part in (raw_message, additional) if part]
    detail = redact_secrets("\n".join(detail_parts)) or "正在重新连接 Codex 服务"
    summary_text = (
        f"正在重新连接 {attempt}/{max_retries}"
        if attempt is not None and max_retries is not None
        else "正在重新连接"
    )
    return AgentEvent.progress(
        summary_text,
        stage="status",
        status="info",
        id=f"provider:codex:{turn_id}:error:{retry_seq}:reconnecting",
        operation_id=f"provider:codex:{turn_id}",
        phase="recover",
        label="provider",
        provider_state="reconnecting",
        error_message=detail,
        retry_attempt=attempt,
        max_retries=max_retries,
        status_code=status_code,
        provider_error_code=provider_error_code,
        visibility="timeline",
    )


def _build_turn_input(prompt: str, attachments: Any) -> list[dict[str, Any]]:
    """Build Codex v2 turn/start input items from text prompt and attachments."""
    items: list[dict[str, Any]] = [{"type": "text", "text": prompt}]
    if not isinstance(attachments, (list, tuple)):
        return items
    for attachment in attachments:
        if not isinstance(attachment, dict):
            continue
        kind = str(attachment.get("type") or "")
        if kind == "localImage" and attachment.get("path"):
            items.append({"type": "localImage", "path": str(attachment["path"])})
        elif kind == "image" and (attachment.get("url") or attachment.get("data_url")):
            items.append({"type": "image", "url": str(attachment.get("url") or attachment.get("data_url"))})
        elif attachment.get("path"):
            items.append({"type": "localImage", "path": str(attachment["path"])})
        elif attachment.get("url") or attachment.get("data_url"):
            items.append({"type": "image", "url": str(attachment.get("url") or attachment.get("data_url"))})
    return items


def _format_approval_decision(response: dict[str, Any] | None) -> dict[str, Any]:
    """Map MiniCode or Codex approval decisions to Codex v2 externally-tagged approval format."""
    if not isinstance(response, dict):
        return {"decision": "decline"}
    decision = response.get("decision")
    if isinstance(decision, dict):
        return {"decision": decision}
    execpolicy_amendment = response.get("execpolicy_amendment")
    if execpolicy_amendment is None:
        execpolicy_amendment = response.get("execpolicyAmendment")
    network_amendment = response.get("network_policy_amendment")
    if network_amendment is None:
        network_amendment = response.get("networkPolicyAmendment")
    if isinstance(decision, str):
        if decision == "acceptWithExecpolicyAmendment":
            if execpolicy_amendment is not None:
                return {
                    "decision": {
                        "acceptWithExecpolicyAmendment": {
                            "execpolicy_amendment": execpolicy_amendment,
                        }
                    }
                }
            return {"decision": "accept"}
        if decision == "applyNetworkPolicyAmendment":
            if network_amendment is not None:
                return {
                    "decision": {
                        "applyNetworkPolicyAmendment": {
                            "network_policy_amendment": network_amendment,
                        }
                    }
                }
            return {"decision": "accept"}
        if decision in {"accept", "acceptForSession", "decline", "cancel"}:
            return {"decision": decision}
    action = str(response.get("action") or "").strip()
    if action == "approve":
        if execpolicy_amendment is not None:
            return {
                "decision": {
                    "acceptWithExecpolicyAmendment": {
                        "execpolicy_amendment": execpolicy_amendment,
                    }
                }
            }
        if network_amendment is not None:
            return {
                "decision": {
                    "applyNetworkPolicyAmendment": {
                        "network_policy_amendment": network_amendment,
                    }
                }
            }
        if response.get("persist") or response.get("scope") == "session" or response.get("for_session"):
            return {"decision": "acceptForSession"}
        return {"decision": "accept"}
    if action == "cancel":
        return {"decision": "cancel"}
    return {"decision": "decline"}


def _format_permissions_approval(
    requested: dict[str, Any],
    response: dict[str, Any] | None,
) -> dict[str, Any]:
    """Format Codex v2 item/permissions/requestApproval response payload."""
    if not isinstance(response, dict):
        return {"permissions": {}, "scope": "turn"}
    perms = response.get("permissions")
    action = str(response.get("action") or "").strip()
    decision = str(response.get("decision") or "").strip()
    approved = (
        action == "approve"
        or decision in {"accept", "acceptForSession"}
        or (
            isinstance(perms, dict)
            and bool(perms)
            and action != "reject"
            and decision not in {"decline", "cancel"}
        )
    )
    if not approved:
        return {"permissions": {}, "scope": "turn"}
    granted = dict(perms) if isinstance(perms, dict) and perms else dict(requested or {})
    default_scope = "session" if decision == "acceptForSession" or response.get("persist") else "turn"
    return {
        "permissions": granted,
        "scope": str(response.get("scope") or default_scope),
    }


async def _invalidate_lease(lease: Any, *, force: bool = False) -> None:
    invalidate = getattr(lease, "invalidate", None)
    if not callable(invalidate):
        return
    try:
        await invalidate(force=force)
    except TypeError:
        await invalidate()


def codex_thread_params(spec, model):
    full_access = spec.get("permission_mode") in {"bypass", "full_access", "bypassPermissions"}
    mode = {"approvalPolicy": "never" if full_access else "on-request",
            "sandbox": "read-only" if spec.get("permission_mode") == "plan" else "danger-full-access" if full_access else "workspace-write"}
    return {"cwd": spec["cwd"], **mode, **({"model": model} if model else {})}


async def run_codex(spec, *, prompt, model, session_id, emit, approve, save_session):
    async with acquire_codex_session(spec) as lease:
        client = lease.client
        params = codex_thread_params(spec, model)
        if session_id:
            result = await client.request("thread/resume", {**params, "threadId": session_id})
        else:
            result = await client.request("thread/start", {**params, "ephemeral": False})
        thread = result.get("thread") if isinstance(result, dict) else None
        native_id = thread.get("id") if isinstance(thread, dict) else None
        if not isinstance(native_id, str) or not native_id.strip() or (session_id and native_id != session_id):
            raise AgentProtocolError("Invalid or mismatched Codex thread")
        await save_session(native_id)
        turn_input = _build_turn_input(prompt, spec.get("attachments"))
        result = await client.request("turn/start", {"threadId": native_id,
            "input": turn_input, **({"model": model} if model else {}),
            **({"effort": spec["reasoning_effort"]} if spec.get("reasoning_effort") is not None else {})})
        turn_id = result["turn"]["id"]
        bind_turn = getattr(lease, "bind_turn", None)
        if callable(bind_turn):
            bind_turn(native_id, turn_id)
        active_text = {}
        finished_text = set()
        tools = set()
        tool_types: dict[str, str] = {}
        usage = {}
        retry_seq = 0
        diff_revision = 0
        try:
            while True:
                message = await lease.notifications.get()
                method, data = message.get("method", ""), message.get("params") or {}
                if method == "_transport/closed":
                    await _invalidate_lease(lease, force=True)
                    raise AgentProtocolError("Codex exited before the turn completed")
                msg_thread_id = data.get("threadId")
                msg_turn_id = data.get("turnId")
                if "id" in message:
                    # Server requests on a shared pooled daemon must strictly match
                    # this turn's threadId/turnId (or be sole active turn when omitted)
                    # so concurrent turns never race to reply to the same JSON-RPC id.
                    if msg_thread_id is not None and msg_thread_id != native_id:
                        continue
                    if msg_turn_id is not None and msg_turn_id != turn_id:
                        continue
                    active_turns_fn = getattr(lease, "active_turn_count", None)
                    active_turns = active_turns_fn() if callable(active_turns_fn) else 1
                    if lease.pooled and (msg_thread_id is None and msg_turn_id is None) and active_turns > 1:
                        continue
                else:
                    if msg_thread_id is not None and msg_thread_id != native_id:
                        continue
                    if msg_turn_id is not None and msg_turn_id != turn_id:
                        continue
                if "id" in message:
                    request_lifetime = getattr(client, "server_request_lifetime", None)
                    resolved = request_lifetime(message) if callable(request_lifetime) else None
                    try:
                        if resolved is not None and resolved.done():
                            raise ServerRequestResolved("Native server request was resolved")
                        if method in {"item/commandExecution/requestApproval", "item/fileChange/requestApproval"}:
                            tool = "shell" if "commandExecution" in method else "file_change"
                            approval_args = {
                                k: v
                                for k, v in data.items()
                                if k in {
                                    "command",
                                    "cwd",
                                    "reason",
                                    "itemId",
                                    "grantRoot",
                                    "changes",
                                    "proposedExecpolicyAmendment",
                                    "proposedNetworkPolicyAmendments",
                                    "networkApprovalContext",
                                    "availableDecisions",
                                }
                            }
                            response = await await_client_response(client, approve(tool, approval_args), resolved=resolved)
                            await client.respond(message["id"], _format_approval_decision(response))
                        elif method == "item/tool/requestUserInput":
                            response = await await_client_response(client, approve("request_user_input", {"questions": data.get("questions", [])}), resolved=resolved)
                            await client.respond(message["id"], {"answers": response.get("answers", {})})
                        elif method == "item/permissions/requestApproval":
                            requested_perms = data.get("permissions") or {}
                            response = await await_client_response(
                                client,
                                approve(
                                    "permissions",
                                    {
                                        "reason": data.get("reason", ""),
                                        "permissions": requested_perms,
                                        "itemId": data.get("itemId", ""),
                                    },
                                ),
                                resolved=resolved,
                            )
                            await client.respond(message["id"], _format_permissions_approval(requested_perms, response))
                        else:
                            await client.respond(message["id"], error={"code": -32601, "message": "Unsupported client request"})
                    except ServerRequestResolved:
                        pass
                    finally:
                        release = getattr(client, "release_server_request", None)
                        if callable(release):
                            release(message)
                    continue
                item = data.get("item") or {}
                item_id = str(data.get("itemId") or item.get("id") or "agent-message")
                if method == "item/started" and item.get("type") == "agentMessage":
                    active_text[item_id] = ""
                    await emit(AgentEvent.agent_message_started(item_id=item_id, source="model"))
                elif method == "item/agentMessage/delta":
                    delta = data.get("delta", "")
                    if not delta:
                        continue
                    if item_id not in active_text:
                        active_text[item_id] = ""
                        await emit(AgentEvent.agent_message_started(item_id=item_id, source="model"))
                    active_text[item_id] += delta
                    await emit(AgentEvent.agent_message_delta(delta, item_id=item_id, source="model"))
                elif method == "item/completed" and item.get("type") == "agentMessage":
                    text = item.get("text", active_text.get(item_id, ""))
                    event = AgentEvent.agent_message_completed(text, item_id=item_id,
                        source="commentary" if item.get("phase") == "commentary" else "model_final")
                    if item.get("phase"):
                        event.data["item"]["phase"] = item["phase"]
                    await emit(event)
                    finished_text.add(item_id)
                elif method == "item/reasoning/summaryTextDelta" and data.get("delta"):
                    await emit(AgentEvent.thinking_chunk(
                        data["delta"],
                        item_id=item_id,
                        source="provider",
                        provider_reasoning_type="reasoning_summary_text",
                    ))
                elif method == "item/reasoning/textDelta" and data.get("delta"):
                    await emit(AgentEvent.thinking_chunk(
                        data["delta"],
                        item_id=item_id,
                        source="reasoning",
                    ))
                elif method == "item/started" and item.get("type") in {"commandExecution", "fileChange", "mcpToolCall", "webSearch"}:
                    tools.add(item_id)
                    tool_type = str(item["type"])
                    tool_types[item_id] = tool_type
                    args = {k: v for k, v in item.items() if k in {"command", "cwd", "changes", "server", "tool", "arguments", "query"}}
                    command_actions = _sanitize_command_actions(item.get("commandActions"))
                    await emit(AgentEvent.tool_call(
                        item_id,
                        tool_type,
                        args,
                        activity_kind=tool_type,
                        command_actions=command_actions,
                    ))
                elif method == "item/commandExecution/outputDelta" and data.get("delta"):
                    await emit(AgentEvent.tool_output_delta(item_id, data["delta"]))
                elif method == "item/completed" and item_id in tools:
                    output = item.get("aggregatedOutput") or item.get("result") or item.get("status") or ""
                    tool_type = tool_types.get(item_id) or str(item.get("type") or "")
                    command_actions = _sanitize_command_actions(item.get("commandActions"))
                    duration_ms = item.get("durationMs")
                    valid_duration = duration_ms if isinstance(duration_ms, int) and not isinstance(duration_ms, bool) and duration_ms >= 0 else None
                    result_event = AgentEvent.tool_result(
                        item_id,
                        str(output)[:60000],
                        is_error=item.get("status") in {"failed", "declined"} or item.get("exitCode", 0) not in (0, None),
                        tool_name=tool_type,
                        activity_kind=tool_type,
                        command_actions=command_actions,
                        duration_ms=valid_duration,
                    )
                    exit_code = item.get("exitCode")
                    if isinstance(exit_code, int) and not isinstance(exit_code, bool):
                        result_event.data["exit_code"] = exit_code
                    await emit(result_event)
                elif method == "turn/plan/updated":
                    raw_plan = data.get("plan") if isinstance(data.get("plan"), list) else []
                    normalized_plan = [
                        {
                            "step": str(entry.get("step") or ""),
                            "status": _normalize_plan_status(entry.get("status")),
                        }
                        for entry in raw_plan
                        if isinstance(entry, dict)
                    ]
                    explanation = data.get("explanation")
                    await emit(AgentEvent.turn_plan_updated(
                        thread_id="",
                        turn_id="",
                        plan=normalized_plan,
                        explanation=str(explanation) if isinstance(explanation, str) else None,
                    ))
                elif method == "turn/diff/updated":
                    diff_text = data.get("diff")
                    if isinstance(diff_text, str) or diff_text is None:
                        diff_revision += 1
                        await emit(AgentEvent.turn_diff_updated(
                            thread_id="",
                            turn_id="",
                            diff=diff_text,
                            revision=diff_revision,
                        ))
                elif method == "thread/tokenUsage/updated":
                    token_usage = data.get("tokenUsage") or {}
                    total = token_usage.get("last") or {}
                    input_tokens = int(total.get("inputTokens") or 0)
                    output_tokens = int(total.get("outputTokens") or 0)
                    cached_tokens = int(total.get("cachedInputTokens") or 0)
                    reasoning_tokens = int(total.get("reasoningOutputTokens") or 0)
                    usage = {
                        "input_tokens": input_tokens,
                        "output_tokens": output_tokens,
                        "cache_read_input_tokens": cached_tokens,
                        **({"reasoning_output_tokens": reasoning_tokens} if reasoning_tokens > 0 else {}),
                    }
                    limit = int(token_usage.get("modelContextWindow") or 0)
                    used = int(total.get("totalTokens") or (input_tokens + output_tokens))
                    if limit > 0 and used >= 0:
                        await emit(AgentEvent("context_usage", {"used": used, "limit": limit}))
                elif method == "turn/completed":
                    turn = data.get("turn", {})
                    if turn.get("id", turn_id) != turn_id:
                        continue
                    for key, value in active_text.items():
                        if key not in finished_text:
                            await emit(AgentEvent.agent_message_completed(value, item_id=key))
                    status = turn.get("status")
                    error = turn.get("error") or {}
                    if status == "failed":
                        raise AgentProtocolError(str(error.get("message") or "Codex turn failed"))
                    if status not in {"completed", "interrupted"}:
                        raise AgentProtocolError("Codex returned an unrecognized turn outcome")
                    return {"status": "cancelled" if status == "interrupted" else "completed", "usage": usage}
                elif method == "error":
                    if data.get("willRetry", False):
                        retry_seq += 1
                        await emit(_codex_retry_progress_event(turn_id, retry_seq, data))
                        continue
                    err = data.get("error") or {}
                    message_text = str(err.get("message") or "Codex request failed").strip()
                    additional = str(err.get("additionalDetails") or "").strip()
                    if additional and additional not in message_text:
                        message_text = f"{message_text} ({additional})"
                    raise AgentProtocolError(redact_secrets(message_text))
        except asyncio.CancelledError:
            interrupted = False
            try:
                await asyncio.shield(
                    client.request(
                        "turn/interrupt",
                        {"threadId": native_id, "turnId": turn_id},
                        timeout=3,
                    )
                )
                interrupted = True
            except (asyncio.CancelledError, Exception):
                interrupted = False
            if not lease.pooled or not interrupted:
                with suppress(asyncio.CancelledError, Exception):
                    await asyncio.shield(_invalidate_lease(lease, force=False))
            raise
