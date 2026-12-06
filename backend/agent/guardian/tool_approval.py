"""Frozen execution requests entering the Source approval reviewer."""
from __future__ import annotations

from dataclasses import replace

from backend.agent.guardian.action import GuardianAction
from backend.agent.guardian.node_repl import is_builtin_computer_use_tool
from backend.mcp.registry import MCPToolProxy
from backend.tools.browser_control_tool import BrowserControlTool
from backend.permissions.grants import permission_context_with_grants


async def review_tool_request(
    request,
    context,
    registry,
    *,
    retry_reason: str | None = None,
    require_fresh_review: bool = False,
):
    if getattr(getattr(request, "exec_policy", None), "kind", "") == "needs_human_approval":
        return None
    tool = request.prepared_tool if request.prepared_tool is not None else registry.get_tool(request.tool_name)
    browser_strict = isinstance(tool, BrowserControlTool) and tool.requires_strict_approval
    native_review = (
        getattr(tool, "requires_native_guardian_review", False) is True
        or getattr(request, "native_tool_review", False) is True
    )
    service = context.run_context.guardian_review_service if context.run_context is not None else None
    if service is None:
        if browser_strict:
            from backend.agent.guardian.contract import GuardianReviewError
            raise GuardianReviewError("session", "The original WebMCP call requires its configured automatic approval reviewer")
        if native_review:
            from backend.agent.guardian.contract import GuardianReviewError
            raise GuardianReviewError("session", f"The native tool {request.tool_name} requires its configured automatic approval reviewer")
        return None
    permission = permission_context_with_grants(context.permission, context)
    if browser_strict or native_review:
        permission = replace(permission, strict_auto_review=True)
    parent = context.model_execution
    settings = parent.config.config_layer_stack.effective_config() if parent is not None and parent.config.config_layer_stack is not None else {}
    requirements = parent.config.config_layer_stack.requirements if parent is not None and parent.config.config_layer_stack is not None else None
    model = parent.model_info.id if parent is not None and parent.model_info is not None else parent.model if parent is not None else ""
    require_guardian = requirements is not None and (requirements.auto_review_required_for_model(model) or not requirements.can_select_user_reviewer())
    raw_meta_reviewer = (
        context.metadata.get("approvals_reviewer")
        if isinstance(getattr(context, "metadata", None), dict)
        else None
    )
    effective_reviewer = str(raw_meta_reviewer or settings.get("approvals_reviewer", "user") or "user").strip()
    if effective_reviewer == "guardian_subagent":
        effective_reviewer = "auto_review"
    if not permission.strict_auto_review and not require_guardian and not (
        permission.approval_policy in {"on-request", "on-failure", "granular"}
        and effective_reviewer == "auto_review"
    ):
        return None
    mcp_metadata = None
    if isinstance(tool, MCPToolProxy):
        mcp_metadata = {"server": tool.server_name, "tool_name": tool._tool_def.name,
            "tool_title": tool._tool_def.title, "tool_description": tool.description,
            **({"connector_id": tool._connector_id} if getattr(tool, "_connector_id", None) else {}),
            **({"connector_name": tool._connector_name} if getattr(tool, "_connector_name", None) else {}),
            "annotations": {"read_only_hint": tool._read_only_hint,
                "destructive_hint": tool._destructive_hint, "open_world_hint": tool._open_world_hint}}
    elif browser_strict:
        mcp_metadata = tool.browser_site_tool_approval()
    elif request.tool_name not in {"run_command", "exec_command", "apply_patch", "write_file", "edit_file"} and not native_review:
        return None
    owned = replace(context, tool_call_id=request.tool_call_id, authorization_digest=request.digest,
        authorization_policy_identity=request.policy_identity,
        permission=permission)
    if native_review and mcp_metadata is None and request.tool_name not in {"run_command", "exec_command", "apply_patch", "write_file", "edit_file"}:
        action = GuardianAction.from_native_tool_call(request, owned)
    else:
        action = GuardianAction.from_tool_request(request, owned, mcp_metadata=mcp_metadata)
    if isinstance(tool, MCPToolProxy) or browser_strict:
        action = replace(
            action,
            tool_descriptions=mcp_metadata["tool_description"],
            computer_use=is_builtin_computer_use_tool(tool) if isinstance(tool, MCPToolProxy) else False,
        )
    receipt = await service.decide(
        action,
        owned,
        required=native_review,
        strict_auto_review=owned.permission.strict_auto_review,
        retry_reason=retry_reason,
        approvals_reviewer=effective_reviewer,
        require_synchronous_review=native_review or require_fresh_review,
    )
    return receipt.approval_response() if receipt is not None else None
