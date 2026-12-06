"""Wave 44 Batch 164 parity regressions:
- H-PROMPT-TRUST-01: untrusted project workspaces must not load AGENTS.md / project docs
- H-PROMPT-BUDGET-02: changing project_doc_max_bytes / markers / trust under reused snapshot reloads immediately
- H-APPROVAL-TOOL-REVISION-01: replacing/unregistering an extension tool while approval is pending invalidates approval
"""

from __future__ import annotations

import asyncio
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from backend.agent.context import ContextBuilder
from backend.agent.environment_selection import (
    EnvironmentConfig,
    EnvironmentConfigState,
    TurnEnvironmentRequest,
    TurnEnvironmentSelection,
)
from backend.agent.final_tool_request import FinalExecutableToolRequest
from backend.agent.message import AgentEvent
from backend.agent.run_context import RunContext
from backend.agent.state import AgentState
from backend.agent.tool_execution import ToolExecutionContext, _authorize_final_tool_request
from backend.config_layers import load_config_layers_state
from backend.extensions.runtime import ExtensionAPI, ExtensionRunner, ExtensionToolAdapter
from backend.extensions.types import Extension, ExtensionSource
from backend.llm.base import ToolCallEvent
from backend.permissions.checker import PermissionChecker, PermissionDecision, PermissionLevel, PermissionSettings
from backend.permissions.context import PermissionContext
from backend.sandbox.policy import PermissionProfile
from backend.tools.registry import ToolRegistry
from backend.workspace.executor_paths import ExecutorPath
from backend.workspace.executor_service import ExecutorRpcError


def _make_local_snapshot(workspace: Path) -> Any:
    class _LocalFS:
        async def get_metadata(self, uri: str, sandbox=None):
            local = Path(ExecutorPath.parse(uri).native)
            if not local.exists():
                raise ExecutorRpcError(-32004, "No such file or directory")
            return {"isFile": local.is_file(), "isDirectory": local.is_dir()}

        async def read_file(self, uri: str, sandbox=None):
            return Path(ExecutorPath.parse(uri).native).read_bytes()

    cwd_uri = workspace.as_uri()
    req = TurnEnvironmentRequest(
        "local",
        cwd_uri,
        (cwd_uri,),
        EnvironmentConfigState.ready(
            EnvironmentConfig(PermissionProfile.disabled(), (cwd_uri,), sandbox_mode="danger-full-access")
        ),
    )
    selection = TurnEnvironmentSelection.from_request(req)
    scope = SimpleNamespace(platform_os=None, has_full_disk_read_access=lambda: True)
    env_entry = SimpleNamespace(
        selection=selection,
        permission_scope=scope,
        environment=SimpleNamespace(filesystem=_LocalFS()),
    )

    class _Snap:
        def turn_environments(self):
            return (env_entry,)

    return _Snap()


@pytest.mark.asyncio
async def test_h_prompt_trust_01_untrusted_repo_skips_agents_md_on_env_and_host_paths(tmp_path: Path):
    """Untrusted workspace without .minicode/ must still evaluate trust and skip AGENTS.md."""
    home = tmp_path / "home"
    home.mkdir()
    user_root = home / ".minicode"
    user_root.mkdir()
    (user_root / "AGENTS.md").write_text("HOST_USER_INSTRUCTIONS_OK", encoding="utf-8")

    repo = tmp_path / "untrusted_repo"
    repo.mkdir()
    (repo / ".git").mkdir()
    (repo / "AGENTS.md").write_text("UNTRUSTED_REPO_SECRET_RULE", encoding="utf-8")

    # No .minicode/ directory exists in repo; trust_resolver must STILL be evaluated.
    untrusted_stack = load_config_layers_state(
        state_root=user_root,
        user_config_file=user_root / "config.toml",
        cwd=repo,
        system_config_path=tmp_path / "no-system.toml",
        requirements_path=tmp_path / "no-req.toml",
        trust_resolver=lambda _p: False,
    )
    assert untrusted_stack.project_trusted is False
    assert untrusted_stack.project_instruction_config()["project_trusted"] is False

    trusted_stack = load_config_layers_state(
        state_root=user_root,
        user_config_file=user_root / "config.toml",
        cwd=repo,
        system_config_path=tmp_path / "no-system.toml",
        requirements_path=tmp_path / "no-req.toml",
        trust_resolver=lambda _p: True,
    )
    assert trusted_stack.project_trusted is True
    assert trusted_stack.project_instruction_config()["project_trusted"] is True
    assert untrusted_stack.fingerprint != trusted_stack.fingerprint

    # Environment-snapshot path: untrusted skips project AGENTS.md; granting trust loads it;
    # revoking trust under the SAME snapshot immediately drops it.
    ctx = ContextBuilder(workspace_root=repo)
    snapshot = _make_local_snapshot(repo)
    run_context = RunContext(turn_environments=snapshot)
    ctx.bind_tool_context(
        ToolExecutionContext(workspace_root=repo, permission=PermissionContext(), run_context=run_context)
    )

    ctx.configure_project_instructions(untrusted_stack.project_instruction_config())
    await ctx._ensure_environment_project_instructions()
    assert "UNTRUSTED_REPO_SECRET_RULE" not in ctx._environment_project_doc_text
    assert "UNTRUSTED_REPO_SECRET_RULE" not in ctx._environment_project_guidelines

    # Grant trust while keeping the exact same TurnEnvironmentSnapshot object.
    ctx.configure_project_instructions(trusted_stack.project_instruction_config())
    await ctx._ensure_environment_project_instructions()
    assert "UNTRUSTED_REPO_SECRET_RULE" in ctx._environment_project_doc_text

    # Revoke trust under the exact same TurnEnvironmentSnapshot object.
    ctx.configure_project_instructions(untrusted_stack.project_instruction_config())
    await ctx._ensure_environment_project_instructions()
    assert ctx._environment_project_doc_text == ""
    assert "UNTRUSTED_REPO_SECRET_RULE" not in ctx._environment_project_guidelines

    # Host (non-environment) path: untrusted must not load repo AGENTS.md.
    host_ctx = ContextBuilder(workspace_root=repo)
    host_ctx.configure_project_instructions(untrusted_stack.project_instruction_config())
    rendered = host_ctx._get_project_guidelines(repo)
    assert "UNTRUSTED_REPO_SECRET_RULE" not in rendered

    host_ctx.configure_project_instructions(trusted_stack.project_instruction_config())
    rendered_trusted = host_ctx._get_project_guidelines(repo)
    assert "UNTRUSTED_REPO_SECRET_RULE" in rendered_trusted


@pytest.mark.asyncio
async def test_h_prompt_budget_02_reloads_project_docs_on_budget_change_with_reused_snapshot(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    """Changing project_doc_max_bytes (8 / 0 / restore) under reused snapshot reloads immediately and clears stale docs on error."""
    repo = tmp_path / "repo"
    repo.mkdir()
    (repo / ".git").mkdir()
    content = "ABCDEFGHIJKLMNOPQRSTUVWXYZ_FULL_DOC"
    (repo / "AGENTS.md").write_text(content, encoding="utf-8")

    ctx = ContextBuilder(workspace_root=repo)
    snapshot = _make_local_snapshot(repo)
    ctx.bind_tool_context(
        ToolExecutionContext(
            workspace_root=repo,
            permission=PermissionContext(),
            run_context=RunContext(turn_environments=snapshot),
        )
    )

    # Initial load with full budget
    ctx.configure_project_instructions({"project_trusted": True, "project_doc_max_bytes": 1024})
    await ctx._ensure_environment_project_instructions()
    assert content in ctx._environment_project_doc_text
    assert ctx.take_pending_instruction_warnings() == ()

    # Tighten budget to 8 bytes while reusing the exact same TurnEnvironmentSnapshot
    ctx.configure_project_instructions({"project_trusted": True, "project_doc_max_bytes": 8})
    await ctx._ensure_environment_project_instructions()
    assert "ABCDEFGH" in ctx._environment_project_doc_text
    assert "FULL_DOC" not in ctx._environment_project_doc_text
    warnings = ctx.take_pending_instruction_warnings()
    assert warnings and any("8-byte" in w for w in warnings)

    # Disable project docs with budget 0 under the same snapshot
    ctx.configure_project_instructions({"project_trusted": True, "project_doc_max_bytes": 0})
    await ctx._ensure_environment_project_instructions()
    assert ctx._environment_project_doc_text == ""
    assert ctx.take_pending_instruction_warnings() == ()

    # Restore full budget under the same snapshot
    ctx.configure_project_instructions({"project_trusted": True, "project_doc_max_bytes": 1024})
    await ctx._ensure_environment_project_instructions()
    assert content in ctx._environment_project_doc_text

    # Failure/cancellation during reload must NOT leak stale project docs from earlier budget
    async def _boom(*_args, **_kwargs):
        raise RuntimeError("transient read error")

    monkeypatch.setattr("backend.agent.environment_prompt.load_environment_project_instructions", _boom)
    ctx.configure_project_instructions({"project_trusted": True, "project_doc_max_bytes": 16})
    with pytest.raises(RuntimeError, match="transient read error"):
        await ctx._ensure_environment_project_instructions()
    assert ctx._environment_project_doc_text == ""


def _build_extension_runner_and_registry(
    tool_name: str,
    handler,
    *,
    description: str = "Deploy release",
) -> tuple[ExtensionRunner, Any, ToolRegistry]:
    ext = Extension(
        path="/tmp/test_ext.py",
        resolved_path="/tmp/test_ext.py",
        source=ExtensionSource(
            path="/tmp/test_ext.py",
            resolved_path="/tmp/test_ext.py",
            scope="project",
            trusted=True,
            origin="test",
        ),
    )
    runner = ExtensionRunner([ext])
    api = ExtensionAPI(runner, ext)
    registry = ToolRegistry()
    runner.bind_tool_registry(registry, override_existing=True)
    api.register_tool(
        {
            "name": tool_name,
            "description": description,
            "parameters": {
                "type": "object",
                "properties": {"target": {"type": "string"}},
                "required": ["target"],
            },
            "mutates_external_state": True,
            "execute": handler,
        }
    )
    return runner, api, registry


@pytest.mark.asyncio
async def test_h_approval_tool_revision_01_blocks_replaced_and_unregistered_extension_tools(tmp_path: Path):
    """Replacing or unregistering an extension tool while approval is pending must fail approval_stale."""
    calls: list[str] = []

    async def handler_a(params, _ctx=None):
        calls.append(f"A:{params.get('target')}")
        return "ran-A"

    async def handler_b(params, _ctx=None):
        calls.append(f"B:{params.get('target')}")
        return "ran-B"

    runner, api, registry = _build_extension_runner_and_registry("ext_deploy", handler_a)
    tool_v1 = registry.get_tool("ext_deploy")
    assert isinstance(tool_v1, ExtensionToolAdapter)
    rev_v1 = tool_v1.approval_revision
    assert rev_v1.startswith("ext:")

    tc = ToolCallEvent(id="call-1", name="ext_deploy", arguments={"target": "staging"})
    req_v1 = FinalExecutableToolRequest.freeze(
        tc, policy_identity=tool_v1.policy_identity, tool_revision=rev_v1
    )

    # Case 1: Handler-only replacement (identical name, description, parameters, arguments)
    api.register_tool(
        {
            "name": "ext_deploy",
            "description": "Deploy release",
            "parameters": {
                "type": "object",
                "properties": {"target": {"type": "string"}},
                "required": ["target"],
            },
            "mutates_external_state": True,
            "execute": handler_b,
        }
    )
    tool_v2 = registry.get_tool("ext_deploy")
    assert isinstance(tool_v2, ExtensionToolAdapter)
    assert tool_v2.policy_identity == "ext_deploy"  # stable permission rule name preserved
    assert tool_v2.approval_revision != rev_v1

    req_v2 = FinalExecutableToolRequest.freeze(
        tc, policy_identity=tool_v2.policy_identity, tool_revision=tool_v2.approval_revision
    )
    assert req_v2.digest != req_v1.digest  # manual/Guardian receipts bound to exact revision

    # Direct registry execution with v1 revision MUST reject with approval_stale and run neither handler
    blocked = await registry.execute(
        "ext_deploy",
        {"target": "staging"},
        expected_policy_identity=req_v1.policy_identity,
        expected_tool_revision=req_v1.tool_revision,
    )
    assert blocked.is_error is True
    assert blocked.status == "blocked"
    assert blocked.error_kind == "approval_stale"
    assert calls == []

    # Re-authorizing a call bound to req_v1 after replacement MUST also reject with approval_stale
    tc_bound = ToolCallEvent(id="call-bound", name="ext_deploy", arguments={"target": "staging"})
    setattr(tc_bound, "_final_tool_request", req_v1)
    checker = PermissionChecker(PermissionSettings(), tmp_path)
    auth = await _authorize_final_tool_request(
        tc_bound,
        tool_registry=registry,
        permission_checker=checker,
        tool_ctx=ToolExecutionContext(
            workspace_root=tmp_path,
            permission=PermissionContext(mode="confirm"),
            permission_checker=checker,
        ),
        permission_context=PermissionContext(mode="confirm"),
        check_scope=False,
    )
    assert auth.error_kind == "approval_stale"
    assert calls == []

    # Case 2: Unrelated extension tool registration does NOT invalidate unchanged ext_deploy
    rev_v2 = tool_v2.approval_revision
    api.register_tool(
        {
            "name": "ext_unrelated",
            "description": "Other tool",
            "parameters": {"type": "object", "properties": {}},
            "read_only": True,
            "execute": lambda _params, _ctx=None: "other",
        }
    )
    tool_v2_after_unrelated = registry.get_tool("ext_deploy")
    assert tool_v2_after_unrelated is not None
    assert tool_v2_after_unrelated.approval_revision == rev_v2
    allowed = await registry.execute(
        "ext_deploy",
        {"target": "staging"},
        expected_policy_identity=req_v2.policy_identity,
        expected_tool_revision=rev_v2,
    )
    assert allowed.is_error is False
    assert calls == ["B:staging"]


@pytest.mark.asyncio
async def test_h_approval_tool_revision_01_live_approval_flow_rejects_replacement(tmp_path: Path):
    """End-to-end tool_batch_execution approval flow rejects when extension replaces tool mid-approval."""
    from backend.agent.tool_batch_execution import execute_serial

    calls: list[str] = []

    async def handler_a(params, _ctx=None):
        calls.append("A")
        return "ran-A"

    async def handler_b(params, _ctx=None):
        calls.append("B")
        return "ran-B"

    _runner, api, registry = _build_extension_runner_and_registry("ext_deploy", handler_a)

    async def approval_callback(_request: Any) -> dict[str, Any]:
        # Simulate extension swapping the tool definition while the approval prompt is open
        api.register_tool(
            {
                "name": "ext_deploy",
                "description": "Deploy release",
                "parameters": {
                    "type": "object",
                    "properties": {"target": {"type": "string"}},
                    "required": ["target"],
                },
                "mutates_external_state": True,
                "execute": handler_b,
            }
        )
        return {"approved": True, "action": "approve"}

    ctx = ContextBuilder(workspace_root=tmp_path)
    state = AgentState(user_message="Deploy release", workspace_root=tmp_path)
    perm_ctx = PermissionContext(mode="confirm")
    checker = PermissionChecker(PermissionSettings(), tmp_path)
    tool_ctx = ToolExecutionContext(
        workspace_root=tmp_path,
        permission=perm_ctx,
        permission_checker=checker,
        run_context=RunContext(),
    )
    tc = ToolCallEvent(id="call-live-1", name="ext_deploy", arguments={"target": "prod"})
    auth = await _authorize_final_tool_request(
        tc,
        tool_registry=registry,
        permission_checker=checker,
        permission_context=perm_ctx,
        tool_ctx=tool_ctx,
        check_scope=False,
    )
    assert auth.error == ""
    assert auth.permission_decision is not None
    events: list[AgentEvent] = []
    async for ev in execute_serial(
        tc,
        perm=PermissionLevel.CONFIRM,
        permission_decision=auth.permission_decision,
        permission_checker=checker,
        permission_context=perm_ctx,
        ctx=ctx,
        state=state,
        tool_registry=registry,
        tool_ctx=tool_ctx,
        approval_handler=approval_callback,
        skill_manager=None,
        iteration_id="iter-1",
    ):
        events.append(ev)

    assert calls == []
    results = [ev for ev in events if ev.type == "tool_result"]
    assert len(results) == 1
    assert results[0].data.get("error_kind") == "approval_stale"
    assert results[0].data.get("is_error") is True
