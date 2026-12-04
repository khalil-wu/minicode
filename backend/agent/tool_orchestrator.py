"""Codex-parity Tool Orchestrator primitives for W10HRS-02.

Mirrors `codex-rs/core/src/tools/orchestrator.rs:243-289,389-665` and
`codex-rs/core/src/tools/approvals.rs:524-546,598-638,685-703,805-848`:
  1. Unbypassable `NeedsHumanApproval` (`HumanCommand`) guardrails.
  2. Remote executor capability verification (`linux_approved_root_write_preserves_restrictions`)
     before escalating when denied-read restrictions are active.
  3. Two-stage `SandboxDenied` escalated retry decision logic within the same `call_id`,
     supporting OS sandbox denials and managed network policy `ask` denials while
     never reusing prior Guardian receipts or session caches across escalation.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from typing import Any

from backend.permissions.approval_policy import rejected_approval_reason


HUMAN_APPROVAL_CONFLICT_MESSAGE = (
    "Managed command policy requires human approval, but this session requires automatic review."
)
DEFAULT_SANDBOX_RETRY_REASON = "command failed; retry without sandbox?"


def requires_human_approval(approval_request: Any) -> bool:
    """Return True when the captured ExecPolicy decision mandates a live human approval."""
    exec_policy = getattr(approval_request, "exec_policy", None)
    if exec_policy is None:
        return False
    return getattr(exec_policy, "kind", "") == "needs_human_approval"


def human_approval_policy_rejection(tool_ctx: Any) -> str | None:
    """Mirror `Session::check_approval_requirement` (`approvals.rs:524-546`).

    Fail closed when:
      - approval policy rejects rule-based prompts (`never` or granular `rules=false`), OR
      - session/turn requires automatic review (`strict_auto_review`, managed requirements
        forbid `ApprovalsReviewer::User`, or managed requirements require auto review for
        the issuing model).
    """
    permission = getattr(tool_ctx, "permission", None)
    if permission is not None:
        rejected = rejected_approval_reason(permission, "rules")
        if rejected is not None:
            return rejected
        if getattr(permission, "strict_auto_review", False):
            return HUMAN_APPROVAL_CONFLICT_MESSAGE
    grants = getattr(tool_ctx, "permission_grants", None)
    turn_id = getattr(tool_ctx, "turn_id", "")
    if grants is not None and hasattr(grants, "strict_auto_review_enabled"):
        if grants.strict_auto_review_enabled(turn_id):
            return HUMAN_APPROVAL_CONFLICT_MESSAGE
    model_exec = getattr(tool_ctx, "model_execution", None)
    if model_exec is not None:
        cfg = getattr(model_exec, "config", None)
        stack = getattr(cfg, "config_layer_stack", None) if cfg is not None else None
        requirements = getattr(stack, "requirements", None) if stack is not None else None
        if requirements is not None:
            if hasattr(requirements, "can_select_user_reviewer") and not requirements.can_select_user_reviewer():
                return HUMAN_APPROVAL_CONFLICT_MESSAGE
            model_info = getattr(model_exec, "model_info", None)
            model_id = (
                getattr(model_info, "id", None)
                or getattr(model_exec, "model", None)
                or ""
            )
            if (
                model_id
                and hasattr(requirements, "auto_review_required_for_model")
                and requirements.auto_review_required_for_model(model_id)
            ):
                return HUMAN_APPROVAL_CONFLICT_MESSAGE
    return None


async def verify_remote_escalated_denied_reads_capability(tool_ctx: Any, native: Any) -> str | None:
    """Mirror `orchestrator.rs:271-289`: verify remote exec-server preserves denied reads on escalation.

    Returns an error message string if escalation must be rejected fail-closed, else None.
    """
    if tool_ctx is None or native is None:
        return None
    command = getattr(native, "command", None)
    if command is None or not getattr(command, "denied_reads", False):
        return None
    turn_env = getattr(tool_ctx, "turn_environment", None)
    if turn_env is None or not getattr(turn_env, "is_remote", False):
        return None
    env = getattr(turn_env, "environment", None)
    if env is None or not callable(getattr(env, "info", None)):
        return "could not verify exec-server support for escalation with denied reads: executor info unavailable"
    try:
        info = await env.info()
    except Exception as exc:
        return f"could not verify exec-server support for escalation with denied reads: {exc}"
    if not isinstance(info, Mapping):
        return "could not verify exec-server support for escalation with denied reads: malformed executor info"
    platform_os = str(info.get("platformOs") or info.get("platform_os") or "").strip().lower()
    if platform_os in {"windows", "macos", "darwin"}:
        return None
    capabilities = info.get("capabilities")
    preserves = False
    if isinstance(capabilities, Mapping):
        preserves = bool(
            capabilities.get("linuxApprovedRootWritePreservesRestrictions")
            or capabilities.get("linux_approved_root_write_preserves_restrictions")
        )
    if not preserves:
        return (
            "this exec-server cannot safely escalate with denied reads; "
            "upgrade the exec-server and retry"
        )
    return None


def extract_network_policy_decision(decisions: Sequence[Mapping[str, Any]] | None) -> dict[str, Any] | None:
    """Extract the most recent blocked/ask network policy decision payload from network_audit."""
    if not decisions:
        return None
    for raw in reversed(decisions):
        if not isinstance(raw, Mapping):
            continue
        payload = raw.get("payload") if isinstance(raw.get("payload"), Mapping) else raw
        decision = str(payload.get("decision") or payload.get("action") or "").strip().lower()
        blocked = payload.get("blocked") is True
        if decision in {"deny", "ask"} or blocked:
            return dict(payload)
    return None


def network_approval_context_from_payload(payload: Mapping[str, Any] | None) -> dict[str, Any] | None:
    """Mirror `network_policy_decision.rs:26-44`: only `ask` from `decider` with host+protocol is promptable."""
    if not isinstance(payload, Mapping):
        return None
    decision = str(payload.get("decision") or "").strip().lower()
    source = str(payload.get("source") or "").strip().lower()
    if decision != "ask" or source != "decider":
        return None
    host = str(payload.get("host") or "").strip()
    protocol = str(payload.get("protocol") or "").strip().lower()
    if not host or not protocol:
        return None
    result: dict[str, Any] = {"host": host, "protocol": protocol}
    if payload.get("port") is not None:
        result["port"] = payload.get("port")
    return result


def wants_no_sandbox_approval(permission: Any) -> bool:
    """Mirror `ToolRuntime::wants_no_sandbox_approval` (`sandboxing.rs:349-356`)."""
    raw_policy = str(getattr(permission, "approval_policy", "on-request") or "on-request").strip().lower()
    if raw_policy in {"untrusted", "unless-trusted", "on-failure"}:
        return True
    if raw_policy == "granular":
        granular = getattr(permission, "granular_approval", None)
        return isinstance(granular, Mapping) and bool(granular.get("sandbox_approval", False))
    return False


def should_bypass_retry_approval(
    permission: Any,
    *,
    initial_approval_source: str | None,
    human_once: bool,
    strict_auto_review: bool,
    network_approval_context: Mapping[str, Any] | None,
) -> bool:
    """Mirror `orchestrator.rs:491-502`.

    Human (`user`) and policy (`hook`) approvals retain their retry scope when not
    `human_once`, not `strict_auto_review`, and not a network denial. A `guardian`
    verdict NEVER pre-approves an escalated retry.
    """
    if human_once or strict_auto_review or network_approval_context is not None:
        return False
    retry_preapproved = initial_approval_source in {"user", "hook"}
    if retry_preapproved:
        return True
    raw_policy = str(getattr(permission, "approval_policy", "on-request") or "on-request").strip().lower()
    return raw_policy == "never"


def build_retry_denial_reason(
    sandbox_denied: Mapping[str, Any],
    network_approval_context: Mapping[str, Any] | None,
) -> str:
    """Mirror `orchestrator.rs:481-489,661-665`."""
    if network_approval_context and network_approval_context.get("host"):
        return f'Network access to "{network_approval_context["host"]}" is blocked by policy.'
    return DEFAULT_SANDBOX_RETRY_REASON


def evaluate_sandbox_retry_eligibility(
    *,
    sandbox_denied: Mapping[str, Any] | None,
    permission: Any,
    managed_network_active: bool,
    escalate_on_failure: bool = True,
) -> tuple[bool, dict[str, Any] | None, str]:
    """Decide whether a failed sandboxed command may trigger same-call escalated retry.

    Returns ``(should_retry, network_approval_context, retry_reason)``.
    Mirrors `orchestrator.rs:419-490`.
    """
    if not isinstance(sandbox_denied, Mapping) or not sandbox_denied.get("denied"):
        return False, None, ""
    if sandbox_denied.get("escalated"):
        return False, None, ""
    network_decision = sandbox_denied.get("network_policy_decision")
    network_approval_context = (
        network_approval_context_from_payload(network_decision)
        if managed_network_active and isinstance(network_decision, Mapping)
        else None
    )
    if network_decision is not None and network_approval_context is None:
        return False, None, ""
    if not escalate_on_failure:
        return False, None, ""
    raw_policy = str(getattr(permission, "approval_policy", "on-request") or "on-request").strip().lower()
    if not wants_no_sandbox_approval(permission):
        allow_on_request_network_prompt = (
            raw_policy == "on-request"
            and network_approval_context is not None
            and getattr(permission, "mode", "") != "bypass"
        )
        if not allow_on_request_network_prompt:
            return False, None, ""
    unsandboxed_allowed = bool(sandbox_denied.get("allow_unsandboxed", True))
    if not unsandboxed_allowed and network_approval_context is None:
        return False, None, ""
    retry_reason = build_retry_denial_reason(sandbox_denied, network_approval_context)
    return True, network_approval_context, retry_reason
