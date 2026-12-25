from __future__ import annotations

import asyncio
import json
import hashlib
import logging
import math
import time
from collections.abc import Awaitable
from typing import Any

from backend.agent.message import AgentEvent
from backend.tools.base import PermissionLevel
from backend.ws.stream_state import get_stream_content_blocks
from backend.ws.stream_resume_pages import stream_resume_pages
from backend.ws.turn_wait_state import ApprovalNotificationClaim, TurnWaitState

APPROVAL_INLINE_PATCH_LIMIT_BYTES = 100_000
APPROVAL_INLINE_FILE_LIMIT = 10
APPROVAL_INLINE_ARGS_LIMIT_BYTES = 200_000
APPROVAL_INLINE_ARG_STRING_LIMIT = 65_536
APPROVAL_ARGUMENT_MAX_DEPTH = 12
APPROVAL_ARGUMENT_MAX_NODES = 4_096
APPROVAL_ARGUMENT_MAX_COLLECTION_ITEMS = 1_024
logger = logging.getLogger(__name__)


class SessionApprovalRuntimeMixin:
    """Mixin providing approval request lifecycle + session-level approval caching."""

    def permission_grants_for_conversation(self, conversation_id: str):
        from backend.permissions.grants import PermissionGrantStore

        stores = self.__dict__.setdefault("_conversation_permission_grants", {})
        if conversation_id not in stores:
            stores[conversation_id] = PermissionGrantStore()
        return stores[conversation_id]

    def guardian_host_for_conversation(self, conversation_id: str, *, evidence_checkpoint: dict | None = None):
        from backend.agent.guardian.host import GuardianHostState

        states = self.__dict__.setdefault("_conversation_guardian_hosts", {})
        if conversation_id not in states:
            states[conversation_id] = GuardianHostState(conversation_id, evidence_checkpoint=evidence_checkpoint)
        return states[conversation_id]

    def mcp_approvals_for_conversation(self, conversation_id: str):
        from backend.mcp.approval import MCPApprovalStore

        stores = self.__dict__.setdefault("_conversation_mcp_tool_approvals", {})
        if conversation_id not in stores:
            stores[conversation_id] = MCPApprovalStore()
        return stores[conversation_id]

    @property
    def turn_wait_state(self) -> TurnWaitState:
        state = self.__dict__.get("_turn_wait_state")
        if state is None:
            state = TurnWaitState()
            self.__dict__["_turn_wait_state"] = state
        return state

    @turn_wait_state.setter
    def turn_wait_state(self, value: TurnWaitState) -> None:
        self.__dict__["_turn_wait_state"] = value

    @staticmethod
    def _pending_request_digest(payload: dict[str, Any] | None) -> str:
        source = payload if isinstance(payload, dict) else {}
        request = source.get("request")
        return str(
            source.get("request_digest")
            or (
                request.get("request_digest")
                if isinstance(request, dict)
                else ""
            )
            or ""
        ).strip()

    def _approval_timeout_seconds(self) -> float | None:
        configured = getattr(
            getattr(getattr(self, "config", None), "agent", None),
            "approval_timeout_seconds",
            None,
        )
        try:
            return max(1.0, float(configured)) if configured is not None else None
        except (TypeError, ValueError):
            return None

    def _init_approval_cache(self) -> None:
        """Initialize session approval cache if not already present."""
        if not hasattr(self, "_session_approval_cache"):
            from collections import OrderedDict
            self._session_approval_cache: OrderedDict[str, None] = OrderedDict()
            self._approval_cache_max = 500

    async def emit_approval_cancelled_once(
        self,
        request_ids: list[str],
        *,
        reason: str,
        conversation_id: str = "",
        notification_claims: dict[str, ApprovalNotificationClaim] | None = None,
    ) -> list[str]:
        """Claim a terminal notification for its live request, not the session lifetime."""
        claims: dict[str, ApprovalNotificationClaim] = {}
        for request_id in dict.fromkeys(request_ids):
            claim = (notification_claims or {}).get(request_id)
            if claim is None:
                claim = self.turn_wait_state.approval_notification_claims.get(request_id)
            if claim is None and request_id in self.turn_wait_state.pending_approval_payloads:
                claim = self.turn_wait_state.approval_notification_claim(request_id)
            if claim is not None and not claim.claimed:
                claims[request_id] = claim
        fresh = list(claims)
        if not fresh:
            return []

        # A session-wide interrupt can settle approvals belonging to several
        # conversations.  Never collapse those IDs into one unowned event:
        # the frontend would have no safe owner to use during replay and could
        # clear a prompt from the wrong conversation.  Pending approval
        # payloads are the authoritative owner map captured at request time.
        owner = str(conversation_id or "").strip()
        grouped: dict[str, list[str]] = {}
        if owner:
            grouped[owner] = list(fresh)
        else:
            pending_payloads = self.turn_wait_state.pending_approval_payloads
            for request_id in fresh:
                payload = pending_payloads.get(request_id)
                payload_owner = str((payload or {}).get("conversation_id") or "").strip()
                if not payload_owner:
                    logger.warning(
                        "Skipping unowned approval cancellation: request_id=%s session=%s",
                        request_id,
                        getattr(self, "session_id", ""),
                    )
                    continue
                grouped.setdefault(payload_owner, []).append(request_id)

        emitted: list[str] = []
        for payload_owner, payload_request_ids in grouped.items():
            if not payload_request_ids:
                continue
            for request_id in payload_request_ids:
                claims[request_id].claimed = True
            event = AgentEvent.approval_cancelled(
                payload_request_ids,
                reason=reason,
                conversation_id=payload_owner,
            )
            try:
                await self.send_event(event)
            except Exception as exc:
                logger.debug("approval cancellation emit failed: %s", exc)
            emitted.extend(payload_request_ids)
        return emitted

    def _approval_cache_key(
        self,
        tool_name: str,
        args: dict[str, Any],
        *,
        payload: dict[str, Any] | None = None,
    ) -> str:
        """Build a policy-scoped key from the immutable approval request."""
        from backend.permissions.approval_store import canonicalize_command_for_approval

        request_payload = payload or {}
        nested_req = request_payload.get("request") if isinstance(request_payload.get("request"), dict) else {}
        captured_identity = str(request_payload.get("policy_identity") or nested_req.get("policy_identity") or tool_name)
        request_digest = str(
            request_payload.get("request_digest")
            or nested_req.get("request_digest")
            or ""
        ).strip()
        args_map = dict(args or {})
        raw_sandbox_perms = str(args_map.get("sandbox_permissions") or "").strip().lower()
        raw_escalation = args_map.get("with_escalated_permissions")
        legacy_escalated = raw_escalation is True or (
            isinstance(raw_escalation, str)
            and raw_escalation.strip().lower() in {"1", "true", "yes", "on"}
        )
        if raw_sandbox_perms:
            sandbox_permissions = raw_sandbox_perms
        elif legacy_escalated:
            sandbox_permissions = "require_escalated"
        else:
            sandbox_permissions = "use_default"
        additional_permissions = args_map.get("additional_permissions")
        tty = bool(args_map.get("tty", False))
        environment_id = str(
            request_payload.get("environment_id")
            or nested_req.get("environment_id")
            or "local"
        ).strip() or "local"
        policy_fingerprint = str(
            request_payload.get("policy_fingerprint")
            or nested_req.get("policy_fingerprint")
            or ""
        ).strip()
        canonical_cmd: list[str] | None = None
        if tool_name == "run_command":
            raw_cmd = nested_req.get("command") or args_map.get("command")
            if isinstance(raw_cmd, (list, tuple)) and raw_cmd:
                canonical_cmd = list(canonicalize_command_for_approval(raw_cmd))
            elif isinstance(raw_cmd, str) and raw_cmd.strip():
                canonical_cmd = list(canonicalize_command_for_approval(raw_cmd))
        args_envelope: dict[str, Any] = {
            "args": args_map,
            "sandbox_permissions": sandbox_permissions,
            "additional_permissions": additional_permissions,
            "tty": tty,
        }
        if canonical_cmd is not None:
            args_envelope["canonical_command"] = canonical_cmd
        args_str = json.dumps(args_envelope, sort_keys=True, ensure_ascii=False, separators=(",", ":"), default=str)
        args_digest = hashlib.sha256(args_str.encode("utf-8")).hexdigest()
        session_id = str(getattr(self, "session_id", "") or "").strip()
        if not request_digest:
            canonical = json.dumps(
                {
                    "tool_name": captured_identity,
                    "arguments": args_map,
                },
                ensure_ascii=False,
                sort_keys=True,
                separators=(",", ":"),
                default=str,
            )
            request_digest = hashlib.sha256(
                canonical.encode("utf-8")
            ).hexdigest()
        conversation_id = str(
            request_payload.get("conversation_id")
            or getattr(self, "active_conversation_id", "")
            or ""
        ).strip()
        workspace_root = str(request_payload.get("workspace_root") or "").strip()
        permission_mode = str(request_payload.get("permission_mode") or "").strip()
        workspace_scope = str(request_payload.get("workspace_scope") or "").strip()
        return (
            f"{session_id}::{conversation_id}::{workspace_root}::{permission_mode}::"
            f"{workspace_scope}::{environment_id}::{sandbox_permissions}::{policy_fingerprint}::"
            f"{captured_identity}::{request_digest}::{args_digest}"
        )

    def _is_session_approved(self, tool_name: str, args: dict[str, Any], *, payload: dict[str, Any] | None = None) -> bool:
        """Check if this tool+args was already approved for the session."""
        self._init_approval_cache()
        return self._approval_cache_key(tool_name, args, payload=payload) in self._session_approval_cache

    def _mark_session_approved(self, tool_name: str, args: dict[str, Any], *, payload: dict[str, Any] | None = None) -> None:
        """Remember this tool+args as approved for the session."""
        self._init_approval_cache()
        key = self._approval_cache_key(tool_name, args, payload=payload)
        self._session_approval_cache[key] = None
        self._session_approval_cache.move_to_end(key)
        # Evict oldest if over limit
        while len(self._session_approval_cache) > self._approval_cache_max:
            self._session_approval_cache.popitem(last=False)

    def _diff_review_file_keys(self, payload: dict[str, Any] | None = None) -> tuple[str, ...]:
        """Build per-file approval keys `(session, conversation, env, normalized_path)` for subset matching."""
        from backend.permissions.approval_store import (
            extract_file_change_target_paths,
            normalize_approval_file_path,
        )

        request_payload = payload or {}
        nested_req = request_payload.get("request") if isinstance(request_payload.get("request"), dict) else {}
        tool_name = str(nested_req.get("tool_name") or request_payload.get("tool_name") or "").strip()
        args = nested_req.get("input") if isinstance(nested_req.get("input"), dict) else {}
        diff = nested_req.get("diff") if isinstance(nested_req.get("diff"), dict) else (
            request_payload.get("diff") if isinstance(request_payload.get("diff"), dict) else {}
        )
        workspace_root = str(request_payload.get("workspace_root") or "").strip()
        target_paths = extract_file_change_target_paths(tool_name, args, diff=diff)
        if not target_paths:
            return ()
        session_id = str(getattr(self, "session_id", "") or "").strip()
        conversation_id = str(
            request_payload.get("conversation_id")
            or getattr(self, "active_conversation_id", "")
            or ""
        ).strip()
        permission_mode = str(request_payload.get("permission_mode") or "").strip()
        workspace_scope = str(request_payload.get("workspace_scope") or "").strip()
        environment_id = str(
            request_payload.get("environment_id")
            or nested_req.get("environment_id")
            or "local"
        ).strip() or "local"
        keys: list[str] = []
        seen: set[str] = set()
        for raw_path in target_paths:
            norm_path = normalize_approval_file_path(raw_path, workspace_root=workspace_root or None)
            if not norm_path:
                continue
            key = (
                f"diff_review_file::{session_id}::{conversation_id}::{workspace_root}::"
                f"{permission_mode}::{workspace_scope}::{environment_id}::{norm_path}"
            )
            if key not in seen:
                seen.add(key)
                keys.append(key)
        return tuple(keys)

    def _is_diff_review_session_approved(self, payload: dict[str, Any] | None = None) -> bool:
        self._init_approval_cache()
        file_keys = self._diff_review_file_keys(payload)
        if not file_keys:
            return False
        return all(key in self._session_approval_cache for key in file_keys)

    def _mark_diff_review_session_approved(self, payload: dict[str, Any] | None = None) -> None:
        self._init_approval_cache()
        for key in self._diff_review_file_keys(payload):
            self._session_approval_cache[key] = None
            self._session_approval_cache.move_to_end(key)
        while len(self._session_approval_cache) > self._approval_cache_max:
            self._session_approval_cache.popitem(last=False)

    def _resolve_pending_approval(
        self,
        request_id: str,
        payload: dict[str, Any],
    ) -> bool:
        request_key = str(request_id or "").strip()
        if not request_key:
            return False
        pending_payload = self.turn_wait_state.pending_approval_payloads.get(request_key, {})
        pending_request = pending_payload.get("request") if isinstance(pending_payload, dict) else None
        tool_name = str(
            (pending_request.get("tool_name") if isinstance(pending_request, dict) else "") or ""
        ).strip()
        if tool_name == "exit_plan_mode":
            action = str(payload.get("action") or "").strip().lower()
            # ExitPlanMode is a one-shot human approval. It cannot inherit the
            # generic session cache/remember semantics or be resolved by bulk
            # auto-approval payloads.
            if payload.get("auto_approved") or payload.get("session_approved"):
                return False
            payload = dict(payload)
            payload.pop("remember_for_session", None)
            if action not in {"approve", "reject"}:
                return False
            if action == "approve":
                raw_allowed_prompts = payload.get("command_prompts")
                normalized_prompts: list[str] = []
                if raw_allowed_prompts is not None:
                    if not isinstance(raw_allowed_prompts, list):
                        return False
                    for item in raw_allowed_prompts:
                        if not isinstance(item, dict) or set(item) != {"tool", "prompt"}:
                            return False
                        prompt = str(item.get("prompt") or "").strip()
                        if item.get("tool") != "run_command" or not prompt:
                            return False
                        normalized_prompts.append(prompt)
                if normalized_prompts:
                    payload["command_prompts"] = [
                        {"tool": "run_command", "prompt": prompt}
                        for prompt in normalized_prompts
                    ]
        if isinstance(pending_request, dict) and pending_request.get("subtype") == "request_user_input":
            answers = payload.get("answers")
            if payload.get("action") not in {"cancel", "reject", "decline", "deny"} and (
                not isinstance(answers, dict) or any(
                    not isinstance(key, str) or not isinstance(value, dict)
                    or not isinstance(value.get("answers"), list)
                    or any(not isinstance(answer, str) for answer in value["answers"])
                    for key, value in answers.items()
                )
            ):
                return False
        if isinstance(pending_request, dict) and pending_request.get("subtype") == "request_permissions":
            # This response is a permission profile, not a cached approval of
            # the request_permissions invocation. Core intersects it with the
            # immutable request in its originating environment.
            if payload.get("auto_approved") or payload.get("session_approved"):
                return False
            if payload.get("action") in {"reject", "cancel"}:
                payload = {**payload, "permissions": {}, "scope": "turn", "strict_auto_review": False}
            scope = payload.get("scope", "turn")
            if scope not in {"turn", "session"} or not isinstance(payload.get("permissions"), dict):
                return False
            if not isinstance(payload.get("strict_auto_review", False), bool):
                return False
            if scope == "session" and payload.get("strict_auto_review"):
                payload = {**payload, "permissions": {}, "scope": "turn", "strict_auto_review": False}
            payload = dict(payload)
            payload.pop("remember_for_session", None)
        if isinstance(pending_request, dict) and pending_request.get("subtype") == "write_stdin":
            if payload.get("auto_approved") or payload.get("session_approved"):
                return False
            if payload.get("action") not in {"approve", "reject"}:
                return False
            payload = dict(payload)
            payload.pop("remember_for_session", None)
        if isinstance(pending_request, dict) and "mcp_approval" in pending_request:
            if payload.get("auto_approved") or payload.get("session_approved"):
                return False
        if isinstance(pending_request, dict) and "network_approval_context" in pending_request:
            decision = payload.get("decision")
            if decision not in pending_request["available_decisions"]:
                return False
            if any(key in payload for key in ("remember_for_session", "remember_for_future", "auto_approved", "session_approved")):
                return False
            denied = decision == "abort" or (
                isinstance(decision, dict)
                and decision["network_policy_amendment"]["network_policy_amendment"]["action"] == "deny"
            )
            if payload.get("action") != ("reject" if denied else "approve"):
                return False
        elif isinstance(pending_request, dict) and "command" in pending_request:
            decision = payload.get("decision")
            available = pending_request["available_decisions"]
            if payload.get("remember_for_session") or payload.get("remember_for_future") or payload.get("auto_approved") or payload.get("session_approved"):
                return False
            if decision is None:
                decision = "approved" if payload.get("action") == "approve" else "abort"
            if decision not in available or (decision != "abort" and payload.get("action") != "approve"):
                return False
            if isinstance(decision, dict):
                payload = dict(payload)
                payload.pop("remember_for_session", None)
        expected_digest = self._pending_request_digest(pending_payload)
        payload = dict(payload)
        if expected_digest:
            supplied_digest = str(payload.get("request_digest") or "").strip()
            if supplied_digest and supplied_digest != expected_digest:
                return False
            payload["request_digest"] = expected_digest
        self.approval_diff_cache.pop(request_key, None)
        # The consumer's finally owns removal. Keeping its settled future here
        # distinguishes a duplicate decision from a response arriving before
        # waiter registration, without a second approval registry.
        state = self.turn_wait_state
        future = (
            state.pending_approvals.get(request_key)
            or state.pending_user_input.get(request_key)
            or state.pending_elicitations.get(request_key)
            or state.provider_oauth_pending.get(request_key)
        )
        if future is not None:
            if future.done():
                return False
            if isinstance(pending_request, dict) and pending_request.get("subtype") == "request_user_input":
                owner = self.guardian_host_for_conversation(pending_payload["conversation_id"]).evidence
                payload["_guardian_acceptance_order"] = owner.reserve_order()
            future.set_result(payload)
            return True
        # The request is emitted before the waiter is registered. Keep a valid
        # response that races with that hand-off instead of dropping it.
        if request_key in state.pending_approval_payloads and request_key not in state.pending_approval_responses:
            if isinstance(pending_request, dict) and pending_request.get("subtype") == "request_user_input":
                owner = self.guardian_host_for_conversation(pending_payload["conversation_id"]).evidence
                payload["_guardian_acceptance_order"] = owner.reserve_order()
            self.turn_wait_state.pending_approval_responses[request_key] = payload
            return True
        return False

    def approval_response_owner_error(
        self,
        request_id: str,
        response: dict[str, Any],
    ) -> str:
        """Validate the response against the pending thread/turn/item owner."""

        request_key = str(request_id or "").strip()
        pending = self.turn_wait_state.pending_approval_payloads.get(request_key)
        if not isinstance(pending, dict):
            return f"Approval request '{request_key}' is stale or no longer pending"

        expected_conversation_id = str(pending.get("conversation_id") or "").strip()
        supplied_conversation_id = str(
            response.get("conversation_id") or ""
        ).strip()
        if expected_conversation_id and supplied_conversation_id != expected_conversation_id:
            return "Approval response does not belong to the pending conversation"

        expected_turn_id = str(pending.get("turn_id") or "").strip()
        supplied_turn_id = str(
            response.get("turn_id") or ""
        ).strip()
        if expected_turn_id and supplied_turn_id != expected_turn_id:
            return "Approval response does not belong to the pending turn"
        expected_message_id = str(pending.get("message_id") or "").strip()
        supplied_message_id = str(
            response.get("message_id") or ""
        ).strip()
        if expected_message_id and supplied_message_id != expected_message_id:
            return "Approval response does not belong to the pending message"
        expected_digest = self._pending_request_digest(pending)
        supplied_digest = str(response.get("request_digest") or "").strip()
        if supplied_digest and supplied_digest != expected_digest:
            return "Approval response does not match the pending tool request"
        return ""

    async def auto_approve_pending_tool_approvals(
        self,
        *,
        reason: str,
        conversation_id: str | None = None,
    ) -> list[str]:
        """Approve pending tool calls that the current policy now allows.

        A session default change can settle ordinary local prompts. Source
        command and MCP requests retain their issuing step's captured authority.
        """
        pending_payloads = self.turn_wait_state.pending_approval_payloads
        target_conversation_id = str(conversation_id or "").strip()
        approved_ids: list[str] = []

        for request_id, payload in list(pending_payloads.items()):
            payload_conversation_id = str(payload.get("conversation_id") or "").strip()
            if target_conversation_id and payload_conversation_id != target_conversation_id:
                continue

            request = payload.get("request")
            # Every pending prompt is stored as one ``control_request``; only the
            # tool-approval subtype can be auto-approved.
            if str(payload.get("type") or "").strip() != "control_request":
                continue
            if not isinstance(request, dict):
                continue
            if str(request.get("subtype") or "").strip() != "can_use_tool":
                continue
            tool_name = str(request.get("tool_name") or "").strip()
            if (
                tool_name == "exit_plan_mode"
                or request.get("strict_auto_review")
                or request.get("requires_human_approval")
                or request.get("is_retry")
            ):
                continue
            if not self._pending_tool_payload_is_auto_allowed(payload):
                continue

            resolved = self._resolve_pending_approval(
                request_id,
                {
                    "action": "approve",
                    "auto_approved": True,
                    "reason": reason,
                },
            )
            if resolved:
                approved_ids.append(request_id)

        if approved_ids:
            await self.emit_approval_cancelled_once(
                approved_ids,
                reason=reason,
                conversation_id=target_conversation_id,
            )

        return approved_ids

    def _pending_tool_payload_is_auto_allowed(self, payload: dict[str, Any]) -> bool:
        request = payload.get("request")
        if not isinstance(request, dict):
            return False
        # Source pending_approvals hold the issuing StepContext's one-shot
        # response. Changing session defaults never reauthorizes that request.
        if (
            "available_decisions" in request
            or "mcp_approval" in request
            or request.get("requires_human_approval")
            or request.get("is_retry")
        ):
            return False
        tool_name = str(request.get("tool_name") or "").strip()
        args = self.turn_wait_state.pending_approval_inputs.get(str(payload.get("request_id") or ""))
        if not tool_name:
            return False
        if not isinstance(args, dict):
            return False
        checker = getattr(self, "permission_checker", None)
        context = getattr(self, "permission_context", None)
        if checker is None:
            return False
        registry = getattr(self, "tool_registry", None)
        tool = None
        if registry is not None:
            tool = registry.get_tool(tool_name)
        captured_identity = str(payload.get("policy_identity") or request.get("policy_identity") or "")
        if captured_identity and (tool is None or tool.policy_identity != captured_identity):
            return False
        try:
            from backend.permissions.checker import evaluate_permission_decision

            decision = evaluate_permission_decision(
                checker,
                tool_name,
                args,
                context=context,
                tool=tool,
            )
            return (
                decision.permission_level == PermissionLevel.AUTO
                and decision.decision == "allow"
                and decision.capability_allowed
            )
        except Exception as exc:
            logger.debug("pending approval auto-check failed for %s: %s", tool_name, exc)
            return False

    def _normalize_control_response(
        self,
        data: dict[str, Any],
    ) -> tuple[str, dict[str, Any]]:
        request_id = str(data.get("request_id") or "").strip()
        response = data.get("response")
        if not isinstance(response, dict):
            payload = dict(data)
            payload.pop("request_id", None)
            payload.pop("requestId", None)
            payload.pop("response", None)
            return request_id, payload

        request_id = str(response.get("request_id") or request_id).strip()
        subtype = str(response.get("subtype", "success")).strip().lower()
        payload_raw = response.get("response")
        payload = dict(payload_raw) if isinstance(payload_raw, dict) else {}

        if subtype == "error":
            guidance = str(response.get("error") or "control response rejected").strip()
            payload = {"action": "reject", "guidance": guidance}

        pending = self.turn_wait_state.pending_approval_payloads.get(request_id, {})
        if pending.get("request", {}).get("subtype") in {"request_user_input", "elicitation", "request_permissions"}:
            for key in ("conversation_id", "turn_id", "message_id"):
                if key in data:
                    payload[key] = data[key]
            return request_id, payload

        action_raw = payload.get("action")
        if isinstance(action_raw, bool):
            payload["action"] = "approve" if action_raw else "reject"
        action = str(payload.get("action") or "").strip().lower()
        if action in {"accept", "approve", "allow", "yes"}:
            payload["action"] = "approve"
        elif action in {"decline", "deny", "reject", "cancel", "no"}:
            payload["action"] = "reject"

        content = payload.get("content")
        if "answer" not in payload and isinstance(content, str) and content.strip():
            payload["answer"] = content.strip()

        message = payload.get("message")
        if "guidance" not in payload and isinstance(message, str) and message.strip():
            payload["guidance"] = message.strip()

        # Tab-to-amend: user-supplied feedback on approve/reject becomes the
        # model-facing guidance (mirrors cc's PermissionPrompt feedback).
        feedback = payload.get("feedback")
        if "guidance" not in payload and isinstance(feedback, str) and feedback.strip():
            payload["guidance"] = feedback.strip()

        for key in ("conversation_id", "turn_id", "message_id"):
            value = data.get(key)
            if value not in (None, ""):
                payload.setdefault(key, value)

        return request_id, payload

    @staticmethod
    def _is_session_cacheable_diff_review(request: dict[str, Any]) -> bool:
        """Identify file diff-review control requests eligible for session-wide approval.

        Production file-change diff approvals arrive with ``subtype == "can_use_tool"``
        and a non-empty ``diff`` payload (``tool_batch_execution.py:1892-1900`` /
        ``approval_runtime.py:1196``). Keep ``subtype == "diff_review"`` accepted for
        backward compatibility while excluding strict auto-review, MCP approvals,
        explicit decision menus, and ``exit_plan_mode``.
        """
        subtype = str(request.get("subtype") or "").strip()
        tool_name = str(request.get("tool_name") or "").strip()
        is_diff_payload = subtype == "diff_review" or (
            subtype == "can_use_tool" and bool(request.get("diff"))
        )
        return (
            is_diff_payload
            and tool_name != "exit_plan_mode"
            and not request.get("strict_auto_review")
            and not request.get("requires_human_approval")
            and not request.get("is_retry")
            and "mcp_approval" not in request
            and "available_decisions" not in request
        )

    async def approval_handler(self, tool_call_id: str) -> dict[str, Any]:
        # Check session cache first
        notification_claim = self.turn_wait_state.approval_notification_claim(tool_call_id)
        payload = self.turn_wait_state.pending_approval_payloads.get(tool_call_id, {})
        request = payload.get("request")
        request = request if isinstance(request, dict) else {}
        tool_name = str(request.get("tool_name") or "").strip()
        args = self.turn_wait_state.pending_approval_inputs.get(tool_call_id)
        try:
            # Native MCP approvals are remembered by the thread's issuing
            # execution owner, not this generic request/argument cache.
            subtype = str(request.get("subtype") or "").strip()
            is_diff_review = self._is_session_cacheable_diff_review(request)
            cacheable = (
                args is not None
                and subtype == "can_use_tool"
                and tool_name != "exit_plan_mode"
                and not request.get("strict_auto_review")
                and not request.get("requires_human_approval")
                and not request.get("is_retry")
                and "mcp_approval" not in request
                and "available_decisions" not in request
            )
            if is_diff_review and self._is_diff_review_session_approved(payload):
                logger.debug("Session-approved diff_review: %s %s", tool_name, tool_call_id)
                await self.emit_approval_cancelled_once(
                    [tool_call_id],
                    reason="session_approved",
                    conversation_id=str(payload.get("conversation_id") or "").strip(),
                    notification_claims={tool_call_id: notification_claim},
                )
                return {
                    "action": "approve",
                    "session_approved": True,
                    "request_digest": self._pending_request_digest(payload),
                }
            if cacheable and tool_name and self._is_session_approved(tool_name, args, payload=payload):
                logger.debug("Session-approved: %s %s", tool_name, tool_call_id)
                return {
                    "action": "approve",
                    "session_approved": True,
                    "request_digest": self._pending_request_digest(payload),
                }

            queued_response = self.turn_wait_state.pending_approval_responses.pop(tool_call_id, None)
            if queued_response is None:
                future: asyncio.Future = asyncio.get_running_loop().create_future()
                self.turn_wait_state.register_waiter(
                    tool_call_id,
                    future,
                    kind=(
                        "user_input"
                        if request.get("subtype") == "request_user_input"
                        else "elicitation"
                        if str(request.get("subtype") or "").strip() == "elicitation"
                        else "approval"
                    ),
                )
                timeout_seconds = None if (request.get("subtype") == "request_user_input"
                    or request.get("_meta", {}).get("codex_approval_kind") == "tool_suggestion") else self._approval_timeout_seconds()
                result = await asyncio.wait_for(future, timeout=timeout_seconds)
            else:
                result = queued_response
            # Remember approval for session if user opted in
            if isinstance(result, dict) and result.get("action") == "approve":
                if result.get("remember_for_session"):
                    if is_diff_review:
                        self._mark_diff_review_session_approved(payload)
                        await self._approve_pending_diff_reviews_for_session(
                            conversation_id=str(payload.get("conversation_id") or "").strip(),
                            exclude_request_id=tool_call_id,
                        )
                    elif tool_name and cacheable:
                        self._mark_session_approved(tool_name, args, payload=payload)
            # Codex multi-window parity (WSSTREAM-01): notify all windows whenever this
            # control_request was observed or resolved across windows, even if the observer
            # already switched away or disconnected immediately after resolving.
            resolved_conversation_id = str(payload.get("conversation_id") or "").strip()
            manager = getattr(self, "ws_manager", None)
            multi_window_set = self.__dict__.get("_multi_window_control_requests")
            was_multi_window = isinstance(multi_window_set, set) and tool_call_id in multi_window_set
            has_live_observer = (
                bool(resolved_conversation_id)
                and manager is not None
                and any(
                    obs is not self and resolved_conversation_id in subs
                    for obs, subs in tuple(getattr(manager, "_conversation_observers", {}).items())
                )
            )
            if resolved_conversation_id and (was_multi_window or has_live_observer):
                await self.emit_approval_cancelled_once(
                    [tool_call_id],
                    reason="resolved",
                    conversation_id=resolved_conversation_id,
                    notification_claims={tool_call_id: notification_claim},
                )
            return result
        except asyncio.TimeoutError:
            if not future.done():
                future.cancel()
            conversation_id = str(payload.get("conversation_id") or "").strip()
            await self.emit_approval_cancelled_once(
                [tool_call_id],
                reason="approval_timeout",
                conversation_id=conversation_id,
                notification_claims={tool_call_id: notification_claim},
            )
            return {
                "action": "reject",
                "guidance": f"approval timed out after {timeout_seconds:g} seconds",
            }
        except asyncio.CancelledError:
            if not future.done():
                future.cancel()
            await self.emit_approval_cancelled_once(
                [tool_call_id],
                reason="approval_wait_cancelled",
                conversation_id=str(payload.get("conversation_id") or "").strip(),
                notification_claims={tool_call_id: notification_claim},
            )
            raise
        finally:
            self.turn_wait_state.remove_waiter(tool_call_id)
            self.turn_wait_state.pending_approval_payloads.pop(tool_call_id, None)
            self.turn_wait_state.pending_approval_responses.pop(tool_call_id, None)
            self.approval_diff_cache.pop(tool_call_id, None)
            multi_window_set = self.__dict__.get("_multi_window_control_requests")
            if isinstance(multi_window_set, set):
                multi_window_set.discard(tool_call_id)

    def _cancel_pending_approvals(
        self,
        *,
        reason: str = "run_cancelled",
        conversation_id: str | None = None,
    ) -> Awaitable[list[str]]:
        pending_payloads = self.turn_wait_state.pending_approval_payloads
        target_conversation_id = str(conversation_id or "").strip()
        if target_conversation_id:
            request_ids = [
                request_id for request_id, payload in pending_payloads.items()
                if str(payload.get("conversation_id") or "").strip() == target_conversation_id
            ]
        else:
            request_ids = list(dict.fromkeys([
            *self.turn_wait_state.waiter_ids(),
            ]))
        # Capture owners and settle concrete waiters before yielding. A new
        # run may register its approvals while the old run's notice is sent.
        grouped: dict[str, list[str]] = {}
        notification_claims = {
            request_id: self.turn_wait_state.approval_notification_claim(request_id)
            for request_id in request_ids
        }
        for request_id in request_ids:
            owner = target_conversation_id or str(
                pending_payloads.get(request_id, {}).get("conversation_id") or ""
            ).strip()
            grouped.setdefault(owner, []).append(request_id)
            future = self.turn_wait_state.pending_approvals.get(request_id)
            if future is None:
                future = self.turn_wait_state.pending_user_input.get(request_id)
            if future is None:
                future = self.turn_wait_state.pending_elicitations.get(request_id)
            if future is None:
                future = self.turn_wait_state.provider_oauth_pending.get(request_id)
            if future and not future.done():
                future.cancel()
            self.turn_wait_state.remove_waiter(request_id)
            pending_payloads.pop(request_id, None)
            self.turn_wait_state.pending_approval_responses.pop(request_id, None)
            self.approval_diff_cache.pop(request_id, None)

        async def notify_cancelled() -> list[str]:
            for owner, owned_request_ids in grouped.items():
                await self.emit_approval_cancelled_once(
                    owned_request_ids,
                    reason=reason,
                    conversation_id=owner,
                    notification_claims=notification_claims,
                )
            return request_ids

        return notify_cancelled()

    async def _reject_pending_approvals(
        self,
        *,
        reason: str,
        guidance: str,
        conversation_id: str | None = None,
    ) -> list[str]:
        """Resolve approval waits without cancelling the owning agent task.

        A user steer supersedes the action that is waiting for approval, but it
        must not propagate ``CancelledError`` through the tool batch and abort
        the entire run. Resolve the waiters as explicit rejections so the
        current batch can finish and the turn-local input is consumed at the
        normal tool boundary.
        """
        pending_payloads = self.turn_wait_state.pending_approval_payloads
        target_conversation_id = str(conversation_id or "").strip()
        request_ids: list[str] = []
        for request_id, payload in list(pending_payloads.items()):
            payload_conversation_id = str(payload.get("conversation_id") or "").strip()
            if target_conversation_id and payload_conversation_id != target_conversation_id:
                continue
            if self._resolve_pending_approval(
                request_id,
                {
                    "action": "reject",
                    "guidance": guidance,
                    "reason": reason,
                    "superseded": True,
                    **({"decision": "abort"} if "network_approval_context" in payload.get("request", {}) else {}),
                },
            ):
                request_ids.append(request_id)

        if request_ids:
            await self.emit_approval_cancelled_once(
                request_ids,
                reason=reason,
                conversation_id=target_conversation_id,
            )
        return request_ids

    async def _approve_pending_diff_reviews_for_session(
        self,
        *,
        conversation_id: str,
        exclude_request_id: str = "",
    ) -> list[str]:
        """Release queued concurrent diff_review requests when the user allows all edits for the session."""
        target_conv = str(conversation_id or "").strip()
        pending_payloads = self.turn_wait_state.pending_approval_payloads
        approved_ids: list[str] = []
        for request_id, pending_payload in list(pending_payloads.items()):
            if request_id == exclude_request_id:
                continue
            if target_conv and str(pending_payload.get("conversation_id") or "").strip() != target_conv:
                continue
            req = pending_payload.get("request")
            if not isinstance(req, dict):
                continue
            if not self._is_session_cacheable_diff_review(req):
                continue
            if not self._is_diff_review_session_approved(pending_payload):
                continue
            if self._resolve_pending_approval(
                request_id,
                {
                    "action": "approve",
                    "session_approved": True,
                    "request_digest": self._pending_request_digest(pending_payload),
                },
            ):
                approved_ids.append(request_id)
        if approved_ids:
            await self.emit_approval_cancelled_once(
                approved_ids,
                reason="session_approved",
                conversation_id=target_conv,
            )
        return approved_ids

    async def reemit_pending_state(
        self,
        conversation_id: str | None = None,
        *,
        observe: bool = True,
        send_observed_snapshot: bool = True,
        exclude_conversation_id: str | None = None,
    ) -> None:
        from contextlib import nullcontext

        target_conversation_id = str(conversation_id or "").strip()
        excluded_conversation_id = str(exclude_conversation_id or "").strip()
        manager = getattr(self, "ws_manager", None)
        if observe and manager is not None:
            observed = target_conversation_id or self.active_conversation_id
            if observed and observed != excluded_conversation_id:
                await manager.observe_conversation_stream(
                    self,
                    observed,
                    send_snapshot=send_observed_snapshot,
                )
        emitted_approval_ids: set[str] = set()
        stream_states = getattr(self, "_conversation_streams", {})
        for stream_conversation_id, task in list(self.run_manager.run_tasks.items()):
            if not stream_conversation_id or task is None or task.done():
                continue
            if target_conversation_id and stream_conversation_id != target_conversation_id:
                continue
            if excluded_conversation_id and stream_conversation_id == excluded_conversation_id:
                continue
            boundary = (
                manager.conversation_stream_lock(stream_conversation_id)
                if manager is not None
                else nullcontext()
            )
            async with boundary:
                stream_state = stream_states.get(stream_conversation_id)
                # The stream slot is owned by the current turn. An older replayed
                # done for this conversation cannot decide whether that turn is
                # still running; only the slot's own terminal fence can.
                if stream_state and not stream_state.get("terminal_fenced"):
                    tool_calls = stream_state.get("tool_calls")
                    all_tool_states = list(tool_calls.values()) if isinstance(tool_calls, dict) else []
                    pending_tool_calls = [
                        item
                        for item in all_tool_states
                        if str(item.get("status") or "running").lower()
                        not in {
                            "success",
                            "completed",
                            "failed",
                            "error",
                            "blocked",
                            "cancelled",
                            "timeout",
                            "timed_out",
                            "partial",
                        }
                    ]
                    snapshot = self._clone_json_dict({
                        "message_id": stream_state.get("message_id") or None,
                        "tool_calls_pending": pending_tool_calls,
                        "tool_states": all_tool_states,
                        "content_blocks": get_stream_content_blocks(stream_state),
                        "turn_id": str(stream_state.get("turn_id") or ""),
                        "phase": str(stream_state.get("phase") or ""),
                        "stream_status": str(stream_state.get("status") or "running"),
                        "event_seq": int(stream_state.get("event_seq") or 0),
                        "started_at": stream_state.get("started_at"),
                        "requested_reasoning_effort": stream_state.get("requested_reasoning_effort"),
                        "last_event_type": str(stream_state.get("last_event_type") or ""),
                    })
                    # Freeze and enqueue all pages under conversation_stream_lock so newer live
                    # deltas cannot interleave ahead of this snapshot in the FIFO outbox.
                    for page in stream_resume_pages(stream_conversation_id, snapshot):
                        if getattr(self, "event_outbox", None) is not None:
                            await self.send_payload(
                                page.to_ws_message(),
                                log_context="reemit:stream_resume",
                                wait_for_delivery=False,
                            )
                        else:
                            await self.send_event(page)
                # Emit pending control_requests for this conversation inside the same
                # stream boundary right after stream_resume (matching observe_conversation_stream).
                for request_id, payload in list(self.turn_wait_state.pending_approval_payloads.items()):
                    payload_conversation_id = str(payload.get("conversation_id") or "").strip()
                    if payload_conversation_id != stream_conversation_id:
                        continue
                    emitted_approval_ids.add(request_id)
                    try:
                        await self.send_payload(payload, log_context="reemit:approval", wait_for_delivery=False)
                    except Exception as exc:
                        logger.debug("reemit approval failed: %s", exc)

        for request_id, payload in list(self.turn_wait_state.pending_approval_payloads.items()):
            if request_id in emitted_approval_ids:
                continue
            payload_conversation_id = str(payload.get("conversation_id") or "").strip()
            if target_conversation_id and payload_conversation_id != target_conversation_id:
                continue
            if excluded_conversation_id and payload_conversation_id == excluded_conversation_id:
                continue
            try:
                await self.send_payload(payload, log_context="reemit:approval")
            except Exception as exc:
                logger.debug("reemit approval failed: %s", exc)
        # Legacy fallback removed: only per-conversation stream state is authoritative

    def _clone_json_dict(self, payload: dict[str, Any]) -> dict[str, Any]:
        return json.loads(json.dumps(payload))

    @staticmethod
    def _approval_arg_summary(value: Any) -> dict[str, Any]:
        summary: dict[str, Any] = {
            "projection_omitted": True,
            "kind": type(value).__name__,
        }
        if isinstance(value, str):
            summary["characters"] = len(value)
        elif isinstance(value, (list, tuple)):
            summary["items"] = len(value)
        elif isinstance(value, dict):
            summary["fields"] = len(value)
        return summary

    def _sanitize_approval_args_for_client(self, args: dict[str, Any]) -> dict[str, Any]:
        """Keep approval evidence useful without shipping unbounded tool input."""

        cloned_args = self._clone_json_dict(args)
        nodes = 0
        invalid_field_count = 0

        def project(value: Any, depth: int) -> Any:
            nonlocal nodes, invalid_field_count
            nodes += 1
            if nodes > APPROVAL_ARGUMENT_MAX_NODES:
                return {
                    "projection_omitted": True,
                    "kind": "node_budget",
                }
            if depth >= APPROVAL_ARGUMENT_MAX_DEPTH and isinstance(value, (dict, list)):
                return "[Nested value omitted from approval projection]"
            if isinstance(value, str):
                if len(value) <= APPROVAL_INLINE_ARG_STRING_LIMIT:
                    return value
                marker = (
                    f"\n[... {len(value) - APPROVAL_INLINE_ARG_STRING_LIMIT} "
                    "characters omitted from approval projection ...]\n"
                )
                available = max(0, APPROVAL_INLINE_ARG_STRING_LIMIT - len(marker))
                head = available // 2
                tail = available - head
                return value[:head] + marker + (value[-tail:] if tail else "")
            if value is None or isinstance(value, (bool, int)):
                return value
            if isinstance(value, float):
                return value if math.isfinite(value) else self._approval_arg_summary(value)
            if isinstance(value, list):
                limit = min(
                    len(value),
                    APPROVAL_ARGUMENT_MAX_COLLECTION_ITEMS,
                    max(0, APPROVAL_ARGUMENT_MAX_NODES - nodes),
                )
                projected_items = [project(item, depth + 1) for item in value[:limit]]
                if limit < len(value):
                    projected_items.append({
                        "projection_omitted": True,
                        "kind": "items",
                        "omitted_items": len(value) - limit,
                    })
                return projected_items
            if isinstance(value, dict):
                projected_fields: dict[str, Any] = {}
                omitted_fields = 0
                for key, item in value.items():
                    if (
                        len(projected_fields) >= APPROVAL_ARGUMENT_MAX_COLLECTION_ITEMS - 1
                        or nodes >= APPROVAL_ARGUMENT_MAX_NODES
                    ):
                        omitted_fields += 1
                        continue
                    if not isinstance(key, str) or not key.strip() or len(key) > 1_024:
                        invalid_field_count += 1
                        omitted_fields += 1
                        continue
                    projected_fields[key] = project(item, depth + 1)
                if omitted_fields:
                    marker_key = "_projection" if "_projection" not in projected_fields else "_minicode_projection"
                    projected_fields[marker_key] = {
                        "truncated": True,
                        "omitted_field_count": omitted_fields,
                    }
                return projected_fields
            return self._approval_arg_summary(value)

        projected_args = project(cloned_args, 0)
        client_args = projected_args if isinstance(projected_args, dict) else {
            "value": projected_args,
        }

        if invalid_field_count:
            marker = client_args.get("_projection")
            if not isinstance(marker, dict):
                marker = {"truncated": True}
                client_args["_projection"] = marker
            marker["invalid_field_count"] = invalid_field_count

        encoded = json.dumps(client_args, ensure_ascii=False, separators=(",", ":"))
        if len(encoded) <= APPROVAL_INLINE_ARGS_LIMIT_BYTES:
            return client_args

        projected: dict[str, Any] = {}
        used = 2
        preferred = (
            "command",
            "cwd",
            "path",
            "file_path",
            "url",
            "query",
            "pattern",
            "name",
        )
        ordered_keys = [key for key in preferred if key in client_args]
        ordered_keys.extend(key for key in client_args if key not in ordered_keys)
        omitted_fields: list[str] = []
        omitted_field_count = 0
        for index, key in enumerate(ordered_keys):
            if index >= 1_023:
                omitted_field_count += len(ordered_keys) - index
                omitted_fields.extend(ordered_keys[index : index + 256])
                break
            value = client_args[key]
            candidate = json.dumps({key: value}, ensure_ascii=False, separators=(",", ":"))
            cost = max(0, len(candidate) - 2) + (1 if projected else 0)
            if used + cost <= APPROVAL_INLINE_ARGS_LIMIT_BYTES:
                projected[key] = value
                used += cost
                continue
            projected[key] = self._approval_arg_summary(args.get(key))
            omitted_fields.append(key)
            omitted_field_count += 1
        projected["_projection"] = {
            "truncated": True,
            "omitted_fields": omitted_fields[:256],
            "omitted_field_count": omitted_field_count,
            "invalid_field_count": invalid_field_count,
            "original_characters": len(encoded),
        }
        return projected

    def _sanitize_approval_diff_for_client(
        self,
        tool_call_id: str,
        diff: Any,
        *,
        conversation_id: str = "",
        turn_id: str = "",
        workspace_root: str = "",
    ) -> Any:
        if not isinstance(diff, dict) or diff.get("format") != "structured":
            return diff

        files = diff.get("files")
        if not isinstance(files, list):
            return diff

        cached_diff = self._clone_json_dict(diff)
        cached_diff["_owner"] = {
            "conversation_id": str(conversation_id or "").strip(),
            "turn_id": str(turn_id or "").strip(),
            "workspace_root": str(workspace_root or "").strip(),
        }
        self.approval_diff_cache[tool_call_id] = cached_diff
        total_patch_bytes = sum(
            len(item.get("patch", ""))
            for item in files
            if isinstance(item, dict) and isinstance(item.get("patch"), str)
        )
        should_defer_patch = (
            len(files) > APPROVAL_INLINE_FILE_LIMIT
            or total_patch_bytes > APPROVAL_INLINE_PATCH_LIMIT_BYTES
        )
        client_diff = self._clone_json_dict(diff)
        if not should_defer_patch:
            return client_diff

        for item in client_diff.get("files", []):
            if isinstance(item, dict) and isinstance(item.get("patch"), str) and item.get("patch"):
                item["patch"] = None
                item["is_large"] = True

        return client_diff

    def build_approval_request_payload(self, event: AgentEvent) -> dict[str, Any]:
        request_id = str(event.data.get("request_id") or event.data.get("tool_call_id", "")).strip()
        conversation_id = str(event.data.get("conversation_id") or "").strip()
        original_args = self._clone_json_dict(dict(event.data.get("args") or {}))
        # Scratch space for the fields the control request is assembled from;
        # the wire payload is the ``control_request`` built at the end.
        payload: dict[str, Any] = {
            "tool_name": str(event.data.get("tool_name", "")).strip(),
            "args": self._sanitize_approval_args_for_client(original_args),
        }
        request_digest = str(event.data.get("request_digest") or "").strip()
        policy_identity = str(event.data.get("policy_identity") or "").strip()
        if policy_identity:
            payload["policy_identity"] = policy_identity
        if request_digest:
            payload["request_digest"] = request_digest
        timeout_seconds = self._approval_timeout_seconds()
        if timeout_seconds is not None:
            payload["timeout_seconds"] = timeout_seconds
            payload["expires_at"] = int(time.time() * 1000 + timeout_seconds * 1000)
        for key in ("source_agent", "source_thread", "source_tool"):
            value = str(event.data.get(key) or "").strip()
            if value:
                payload[key] = value
        if conversation_id:
            payload["conversation_id"] = conversation_id
        for key in ("turn_id", "message_id"):
            value = str(event.data.get(key) or "").strip()
            if value:
                payload[key] = value
        conversation = None
        repository = getattr(self, "conversation_repo", None)
        if conversation_id and repository is not None:
            conversation = repository.get_conversation(conversation_id)
        workspace_root = str(
            getattr(conversation, "worktree_path", "")
            or getattr(conversation, "workspace_root", "")
            or ""
        ).strip()
        if workspace_root:
            payload["workspace_root"] = workspace_root
        permission_mode = str(
            getattr(conversation, "permission_mode", "")
            or getattr(getattr(self, "permission_context", None), "mode", "")
        ).strip()
        if permission_mode:
            payload["permission_mode"] = permission_mode
        workspace_scope = str(
            getattr(getattr(self, "permission_context", None), "workspace_scope", "")
        ).strip()
        if workspace_scope:
            payload["workspace_scope"] = workspace_scope
        diff = self._sanitize_approval_diff_for_client(
            request_id,
            event.data.get("diff"),
            conversation_id=conversation_id,
            turn_id=str(event.data.get("turn_id") or ""),
            workspace_root=workspace_root,
        )
        if isinstance(diff, str) and diff.strip():
            payload["diff"] = diff
        elif isinstance(diff, dict) and diff:
            payload["diff"] = diff

        subtype = str(event.data.get("subtype") or "can_use_tool")
        request: dict[str, Any] = {
            "subtype": subtype,
            "tool_name": payload["tool_name"],
            "input": payload["args"],
            "tool_use_id": request_id,
        }
        if subtype == "request_permissions":
            request["permissions"] = self._clone_json_dict(event.data["permissions"])
            for key in ("reason", "cwd", "environment_id"):
                if event.data.get(key) is not None:
                    request[key] = event.data[key]
        elif subtype == "write_stdin":
            request["stdin_action"] = self._clone_json_dict(event.data["stdin_action"])
        if event.data.get("network_unisolated") is True:
            request["network_unisolated"] = True
        if event.data.get("strict_auto_review") is True:
            request["strict_auto_review"] = True
        if "mcp_approval" in event.data:
            request["mcp_approval"] = self._clone_json_dict(event.data["mcp_approval"])
        for key in (
            "command",
            "cwd",
            "proposed_execpolicy_amendment",
            "available_decisions",
            "network_approval_context",
            "proposed_network_policy_amendments",
            "approval_kind",
            "requires_human_approval",
            "approval_id",
            "is_retry",
            "retry_reason",
        ):
            if key in event.data:
                request[key] = event.data[key]
        if "command" in event.data:
            request["display_command"] = event.data["display_command"]
            request["reason"] = event.data["reason"]
        if request_digest:
            request["request_digest"] = request_digest
        if policy_identity:
            request["policy_identity"] = policy_identity
        if "diff" in payload:
            request["diff"] = payload["diff"]
        for key in ("source_agent", "source_thread", "source_tool"):
            if key in payload:
                request[key] = payload[key]
        control_payload = {
            "type": "control_request",
            "request_id": request_id,
            "request": request,
        }
        for key in ("timeout_seconds", "expires_at"):
            if key in payload:
                control_payload[key] = payload[key]
        if conversation_id:
            control_payload["conversation_id"] = conversation_id
        for key in ("turn_id", "message_id", "workspace_root", "permission_mode", "workspace_scope"):
            if key in payload:
                control_payload[key] = payload[key]
        self.turn_wait_state.pending_approval_inputs[request_id] = original_args
        self.turn_wait_state.pending_approval_payloads[request_id] = control_payload
        return control_payload
