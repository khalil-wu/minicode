"""Browser Use permission elicitations from the original captured page request."""
from __future__ import annotations

import asyncio
from collections.abc import Mapping
from contextlib import nullcontext
from dataclasses import dataclass, field, replace
from typing import Any
from uuid import uuid4

import anyio

from backend.agent.final_tool_request import canonical_tool_request_digest
from backend.agent.guardian.action import GuardianAction
from backend.agent.message import AgentEvent
from backend.permissions.approval_policy import ApprovalPolicy


def browser_permission_metadata(subject, command):
    resource, url = subject["resource"], subject["url"]
    origin = subject.get("origin", url)
    metadata = {"server": "browser-use", "connector_id": "browser-use",
        "connector_name": "MiniCode Embedded Browser", "origin": origin,
        "page_url": subject.get("pageUrl", url), "approval_mode": "prompt",
        "allow_session_remember": False, "allow_persistent_approval": False}
    if resource == "origin":
        metadata.update(tool_name="access_browser_origin", tool_title="Access browser origin",
            tool_params={"origin": origin}, sensitive_action=True)
    elif resource in {"download", "upload"}:
        metadata.update(tool_name=f"{resource}_browser_files", tool_title=f"{resource.title()} browser files",
            tool_params={"origin": origin}, file_transfer=resource)
    elif resource == "fullCdp":
        metadata.update(tool_name="access_browser_origin_with_raw_cdp", tool_title="Use raw CDP on browser origin",
            tool_params={"origin": origin}, full_cdp_access=True, riskLevel="high")
    elif resource == "history":
        metadata.update(tool_name="history_search", tool_title="Use browsing history",
            tool_params=dict(command), sensitive_data="browsing_history")
    else:
        raise ValueError(f"No Browser Use permission prompt for {resource}")
    return metadata


_AUTO_APPROVABLE_BROWSER_RESOURCES = frozenset({"origin", "fullCdp"})
_VALID_BROWSER_POLICY_ACTIONS = frozenset({"allow", "deny", "ask", "prompt"})
_RESOURCE_TO_ORIGIN_POLICY_FIELD = {
    "origin": "access",
    "download": "downloads",
    "upload": "uploads",
    "fullCdp": "full_cdp_access",
}


def _normalize_allow_deny_action(raw: Any, *, field_name: str) -> str | None:
    if raw is None:
        return None
    if not isinstance(raw, str) or raw.strip().lower() not in _VALID_BROWSER_POLICY_ACTIONS:
        raise ValueError(f"{field_name} must be one of: allow, deny, ask, prompt")
    normalized = raw.strip().lower()
    return "ask" if normalized == "prompt" else normalized


@dataclass(frozen=True)
class BrowserUseOriginPolicyConfig:
    """1:1 Codex `BrowserUseOriginPolicyConfigToml` (codex-rs/config/src/browser_use.rs:15-22)."""

    access: str | None = None
    downloads: str | None = None
    uploads: str | None = None
    full_cdp_access: str | None = None

    @classmethod
    def from_mapping(cls, raw: Any, *, prefix: str = "browser_use.default_origin_policy") -> "BrowserUseOriginPolicyConfig":
        if raw is None:
            return cls()
        if not isinstance(raw, Mapping):
            raise ValueError(f"{prefix} must be a table/object")
        allowed = {"access", "downloads", "uploads", "full_cdp_access"}
        unknown = sorted(str(k) for k in raw if k not in allowed)
        if unknown:
            raise ValueError(f"{prefix} has unknown field(s): {', '.join(unknown)}")
        return cls(
            access=_normalize_allow_deny_action(raw.get("access"), field_name=f"{prefix}.access"),
            downloads=_normalize_allow_deny_action(raw.get("downloads"), field_name=f"{prefix}.downloads"),
            uploads=_normalize_allow_deny_action(raw.get("uploads"), field_name=f"{prefix}.uploads"),
            full_cdp_access=_normalize_allow_deny_action(raw.get("full_cdp_access"), field_name=f"{prefix}.full_cdp_access"),
        )


@dataclass(frozen=True)
class BrowserUsePolicyConfig:
    """1:1 Codex `BrowserUseConfigToml` (codex-rs/config/src/browser_use.rs:7-13)."""

    allow_history_access: bool | None = None
    default_origin_policy: BrowserUseOriginPolicyConfig = field(default_factory=BrowserUseOriginPolicyConfig)
    origins: dict[str, BrowserUseOriginPolicyConfig] = field(default_factory=dict)

    @classmethod
    def from_mapping(cls, raw: Any) -> "BrowserUsePolicyConfig":
        if raw is None:
            return cls()
        if not isinstance(raw, Mapping):
            raise ValueError("browser_use must be a table/object")
        allowed = {"allow_history_access", "default_origin_policy", "origins"}
        unknown = sorted(str(k) for k in raw if k not in allowed)
        if unknown:
            raise ValueError(f"browser_use has unknown field(s): {', '.join(unknown)}")
        allow_history = raw.get("allow_history_access")
        if allow_history is not None and type(allow_history) is not bool:
            raise ValueError("browser_use.allow_history_access must be a boolean")
        default_policy = BrowserUseOriginPolicyConfig.from_mapping(
            raw.get("default_origin_policy"),
            prefix="browser_use.default_origin_policy",
        )
        origins_raw = raw.get("origins")
        origins: dict[str, BrowserUseOriginPolicyConfig] = {}
        if origins_raw is not None:
            if not isinstance(origins_raw, Mapping):
                raise ValueError("browser_use.origins must be a table/object")
            for origin_key, entry in origins_raw.items():
                if not isinstance(origin_key, str) or not origin_key.strip():
                    raise ValueError("browser_use.origins keys must be non-empty origin strings")
                origins[origin_key.strip().lower()] = BrowserUseOriginPolicyConfig.from_mapping(
                    entry,
                    prefix=f"browser_use.origins.{origin_key}",
                )
        return cls(
            allow_history_access=allow_history,
            default_origin_policy=default_policy,
            origins=origins,
        )


def _merge_browser_policy(base: BrowserUsePolicyConfig, managed: BrowserUsePolicyConfig) -> BrowserUsePolicyConfig:
    """Apply managed requirements with deny-wins tightening over user browser_use policy."""
    allow_history = base.allow_history_access
    if managed.allow_history_access is False:
        allow_history = False
    elif allow_history is None:
        allow_history = managed.allow_history_access

    def _merge_action(user_val: str | None, req_val: str | None) -> str | None:
        if req_val == "deny" or user_val == "deny":
            return "deny"
        if req_val == "ask":
            return "ask"
        return user_val if user_val is not None else req_val

    def _merge_origin(u: BrowserUseOriginPolicyConfig, m: BrowserUseOriginPolicyConfig) -> BrowserUseOriginPolicyConfig:
        return BrowserUseOriginPolicyConfig(
            access=_merge_action(u.access, m.access),
            downloads=_merge_action(u.downloads, m.downloads),
            uploads=_merge_action(u.uploads, m.uploads),
            full_cdp_access=_merge_action(u.full_cdp_access, m.full_cdp_access),
        )

    origins = dict(base.origins)
    for k, m_entry in managed.origins.items():
        origins[k] = _merge_origin(origins.get(k, BrowserUseOriginPolicyConfig()), m_entry)
    return BrowserUsePolicyConfig(
        allow_history_access=allow_history,
        default_origin_policy=_merge_origin(base.default_origin_policy, managed.default_origin_policy),
        origins=origins,
    )


def resolve_browser_use_policy(context_or_config: Any) -> BrowserUsePolicyConfig:
    """Resolve effective `BrowserUsePolicyConfig` (including managed requirements)."""
    if isinstance(context_or_config, BrowserUsePolicyConfig):
        return context_or_config
    if isinstance(context_or_config, Mapping):
        return BrowserUsePolicyConfig.from_mapping(context_or_config.get("browser_use"))
    cfg = getattr(getattr(context_or_config, "model_execution", None), "config", None) or context_or_config
    base = getattr(cfg, "browser_use", None)
    if not isinstance(base, BrowserUsePolicyConfig):
        stack = getattr(cfg, "config_layer_stack", None)
        if stack is not None and callable(getattr(stack, "effective_config", None)):
            effective = stack.effective_config()
            base = BrowserUsePolicyConfig.from_mapping(effective.get("browser_use") if isinstance(effective, Mapping) else None)
            req_raw = getattr(getattr(stack, "requirements", None), "raw", None)
            if isinstance(req_raw, Mapping) and req_raw.get("browser_use") is not None:
                managed = BrowserUsePolicyConfig.from_mapping(req_raw.get("browser_use"))
                return _merge_browser_policy(base, managed)
        else:
            base = BrowserUsePolicyConfig()
    return base


def evaluate_browser_use_policy(
    subject: Mapping[str, Any],
    policy: BrowserUsePolicyConfig,
) -> str | None:
    """Evaluate configured `[browser_use]` policy for a permission subject -> 'allow' | 'deny' | 'ask' | None."""
    resource = str(subject.get("resource") or "").strip()
    if resource == "history":
        if policy.allow_history_access is False:
            return "deny"
        return None
    field_name = _RESOURCE_TO_ORIGIN_POLICY_FIELD.get(resource)
    if not field_name:
        return None
    origin = str(subject.get("origin") or subject.get("url") or "").strip().lower()
    per_origin = policy.origins.get(origin)
    if per_origin is not None:
        decision = getattr(per_origin, field_name, None)
        if decision is not None:
            return decision
    return getattr(policy.default_origin_policy, field_name, None)


def browser_permission_prompt_auto_approved(context, *, resource: str | None = None):
    # Codex Desktop app-server-host.js @2192459 permits Never + full-disk-write
    # auto-accept strictly for origin and raw CDP prompts, never for file
    # download/upload or browsing history access.
    if resource is not None and resource not in _AUTO_APPROVABLE_BROWSER_RESOURCES:
        return False
    if context.permission.approval_policy != "never":
        return False
    scope = context.permission.environment_scope
    if scope is not None:
        return scope.has_full_disk_write_access()
    from backend.sandbox.policy import SandboxEnforcement
    profile = context.sandbox_policy.resolve(cwd=context.workspace_root)
    return profile.enforcement in {SandboxEnforcement.DISABLED, SandboxEnforcement.EXTERNAL} or profile.full_disk_write


async def approve_browser_permission(context, subject, command, *, request_id=None):
    return await _approve_browser_permission(context, subject, command, request_id=request_id,
        owner_tool_name="browser_control", action_digest=None)


async def approve_cua_browser_permission(context, subject, command, *, owner_tool_name, action_digest, request_id=None):
    return await _approve_browser_permission(context, subject, command, request_id=request_id,
        owner_tool_name=owner_tool_name, action_digest=action_digest)


async def _approve_browser_permission(context, subject, command, *, request_id, owner_tool_name, action_digest):
    """Ask for one real resource/origin; the desktop rereads policy on resume."""
    from backend.agent.tool_batch_execution import _await_approval_within_turn_deadline
    from backend.llm.base import ToolCallEvent

    policy_decision = evaluate_browser_use_policy(subject, resolve_browser_use_policy(context))
    if policy_decision == "deny":
        resource = str(subject.get("resource") or "resource")
        if resource == "history":
            raise PermissionError("Browser history access is disabled by browser_use.allow_history_access policy.")
        raise PermissionError(f"Browser Use {resource} access is denied by browser_use origin policy.")
    if policy_decision == "allow":
        return True
    if browser_permission_prompt_auto_approved(context, resource=subject.get("resource") or ""):
        return True
    if not ApprovalPolicy.from_context(context.permission).permits("mcp_elicitations"):
        raise PermissionError("Browser Use approval is unavailable under the current approval policy.")
    metadata = browser_permission_metadata(subject, command)
    request_id = request_id or "browser_permission_" + uuid4().hex
    digest = canonical_tool_request_digest("browser-use.permission", {
        "request_id": request_id, "original_request_digest": context.final_tool_request.digest,
        "subject": subject, "tool_params": metadata["tool_params"],
        **({"action_digest": action_digest} if action_digest is not None else {}),
    })
    owned = replace(context, tool_call_id=request_id, authorization_digest=digest,
        authorization_policy_identity="browser-use.permission")
    run = context.run_context
    with run.elicitations.register() if run.elicitations is not None else nullcontext():
        # Only origin approval requests carry codex_request_type in the native
        # Browser producer. Transfers, history and raw CDP remain user forms.
        response = None
        if subject["resource"] == "origin" and run.guardian_review_service is not None:
            action = GuardianAction.freeze({"tool": "mcp_tool_call", **metadata,
                "arguments": metadata["tool_params"]}, call_id=context.tool_call_id,
                approval_id=request_id, turn_id=context.turn_id, request_digest=digest,
                policy_identity="browser-use.permission", environment_id=None)
            receipt = await run.guardian_review_service.decide(action, owned)
            if receipt is not None:
                if receipt.status == "aborted" and not receipt.require_user:
                    raise asyncio.CancelledError
                response = receipt.approval_response()
        if response is None:
            if owned.emit_event is None or owned.approval_handler is None:
                raise PermissionError("Browser Use approval requires the original active approval channel.")
            event = AgentEvent.approval_request(tool_call_id=request_id, tool_name=owner_tool_name,
                args=metadata["tool_params"], request_digest=digest,
                source_thread=context.conversation_id, source_tool=owner_tool_name)
            event.data.update(request_id=request_id, conversation_id=context.conversation_id, turn_id=context.turn_id,
                policy_identity="browser-use.permission", mcp_approval=metadata)
            await owned.emit_event(event.type, event.data)
            reason = "browser_permission_failed"
            try:
                call = ToolCallEvent(id=request_id, name=owner_tool_name, arguments=metadata["tool_params"])
                response = await _await_approval_within_turn_deadline(owned.approval_handler, call, owned,
                    expected_digest=digest)
                reason = "browser_permission_resolved"
            except asyncio.CancelledError:
                reason = "browser_permission_cancelled"
                raise
            finally:
                cancelled = AgentEvent.approval_cancelled([request_id], reason=reason,
                    conversation_id=context.conversation_id)
                cancelled.data["turn_id"] = context.turn_id
                with anyio.CancelScope(shield=True):
                    await owned.emit_event(cancelled.type, cancelled.data)
        if response.get("request_digest", digest) != digest:
            raise PermissionError("The Browser Use approval no longer matches the original request.")
        if response.get("action") == "cancel":
            raise asyncio.CancelledError
        if response.get("action") == "reject" and response.get("guidance"):
            raise PermissionError(response["guidance"])
        return response.get("action") == "approve" or response.get("decision") in {"approved", "approved_for_session"}
