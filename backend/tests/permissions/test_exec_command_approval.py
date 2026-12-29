from __future__ import annotations

from dataclasses import replace
from types import SimpleNamespace
from typing import Any

import pytest

from backend.agent.context import ContextBuilder
from backend.agent.run_context import RunContext
from backend.agent.state import AgentState
from backend.agent.tool_batch_runner import ToolBatchRunner
from backend.app_server.turn_bridge import _approval_decision_to_minicode, _minicode_approval_to_codex_request
from backend.artifact.store import ArtifactStore
from backend.config import AppConfig, LLMSettings, PermissionSettings
from backend.config_layers import ConfigLayer, ConfigLayerSource, ConfigLayerStack
from backend.llm.base import ToolCallEvent
from backend.permissions.checker import PermissionChecker
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.permissions.exec_policy import ExecPolicyOwner
from backend.permissions.grants import PermissionGrantStore
from backend.tools.base import PermissionLevel, ToolResult
from backend.tools.command_tool import ExecCommandTool
from backend.tools.registry import ToolRegistry


@pytest.mark.asyncio
async def test_w10hrs02_canonical_exec_command_sandbox_denied_retries_same_call_id_auto_and_confirm(tmp_path):
    artifact_store = ArtifactStore(storage_dir=tmp_path / "artifacts")

    class _SandboxDeniedExecTool(ExecCommandTool):
        def __init__(self, perm: PermissionLevel) -> None:
            super().__init__(artifact_store)
            self.permission = perm
            self.calls: list[dict[str, Any]] = []

        async def execute(self, args: dict[str, Any], context: Any = None) -> ToolResult:
            self.calls.append(dict(args))
            if args.get("sandbox_permissions") != "require_escalated":
                return ToolResult(
                    "Operation not permitted",
                    is_error=True,
                    runtime_metadata={
                        "sandbox_denied": {
                            "denied": True,
                            "reason": "sandbox blocked write",
                        },
                        "command_completed": True,
                        "command_exit_code": 1,
                    },
                )
            return ToolResult(
                "escalated-success",
                is_error=False,
                runtime_metadata={"command_completed": True, "command_exit_code": 0},
            )

    # Case A: AUTO lane (exec_command runs via parallel auto_queue AND retries same call_id)
    auto_tool = _SandboxDeniedExecTool(PermissionLevel.AUTO)
    registry_a = ToolRegistry()
    registry_a.register(auto_tool)
    approvals_a: list[Any] = []

    async def _approve_a(req_id: str, *_args, **_kwargs):
        approvals_a.append(req_id)
        return {"action": "approve"}

    perm_a = PermissionContext(
        mode="default",
        approval_policy="on-failure",
        sandbox_mode="workspace-write",
        workspace_root=tmp_path,
    )
    ep_home = tmp_path / "ep_w2"
    ep_stack = ConfigLayerStack(())
    ep_owner_auto = ExecPolicyOwner(home=ep_home / "auto", stack=ep_stack)
    ep_rules_confirm = ep_home / "confirm" / "rules"
    ep_rules_confirm.mkdir(parents=True)
    (ep_rules_confirm / "default.rules").write_text('prefix_rule(pattern=["touch"], decision="prompt")\n', encoding="utf-8")
    ep_stack_confirm = ConfigLayerStack((ConfigLayer(ConfigLayerSource("user", file=str(ep_home / "confirm" / "settings.json")), {}),))
    ep_owner_confirm = ExecPolicyOwner(home=ep_home / "confirm", stack=ep_stack_confirm)
    default_me = SimpleNamespace(
        config=AppConfig(llm=LLMSettings(api_key="test-key"), config_layer_stack=ep_stack),
        model="gpt-5",
        model_info=None,
    )
    confirm_me = SimpleNamespace(
        config=AppConfig(llm=LLMSettings(api_key="test-key"), config_layer_stack=ep_stack_confirm),
        model="gpt-5",
        model_info=None,
    )
    ctx_a = ContextBuilder(conversation_id="c_w2_a", workspace_root=tmp_path)
    tctx_a = ToolExecutionContext(
        permission=perm_a,
        workspace_root=tmp_path,
        tool_registry=registry_a,
        run_context=RunContext(context_builder=ctx_a, model_execution=default_me, exec_policy_owner=ep_owner_auto),
        model_execution=default_me,
    )
    runner_a = ToolBatchRunner(
        ctx=ctx_a,
        state=AgentState(user_message="test"),
        tool_registry=registry_a,
        permission_checker=PermissionChecker(PermissionSettings(), tmp_path),
        approval_handler=_approve_a,
        skill_manager=None,
        permission_context=perm_a,
        tool_ctx=tctx_a,
    )
    events_a = [
        ev
        async for ev in runner_a.run([
            ToolCallEvent(id="call_auto_exec", name="exec_command", arguments={"cmd": "touch out.txt", "workdir": str(tmp_path)})
        ])
    ]
    res_a = [ev for ev in events_a if ev.type == "tool_result"]
    assert len(res_a) == 1
    assert res_a[0].data["id"] == "call_auto_exec"
    assert res_a[0].data["is_error"] is False
    assert "escalated-success" in res_a[0].data["summary"]
    assert len(approvals_a) == 1
    assert len(auto_tool.calls) == 2
    assert auto_tool.calls[1]["sandbox_permissions"] == "require_escalated"
    # Verify AppServer approval projection extracts exec_command cmd & workdir cleanly
    method, payload = _minicode_approval_to_codex_request(
        "thr_1", "turn_1", "call_auto_exec", "exec_command",
        {"cmd": "touch out.txt", "workdir": str(tmp_path), "reason": "retry"},
    )
    assert method == "item/commandExecution/requestApproval"
    assert payload["command"] == "touch out.txt"
    assert payload["cwd"] == str(tmp_path)

    # Case B: CONFIRM lane (initial approval + independent second retry approval, same call_id)
    confirm_tool = _SandboxDeniedExecTool(PermissionLevel.CONFIRM)
    registry_b = ToolRegistry()
    registry_b.register(confirm_tool)
    approvals_b: list[Any] = []

    async def _approve_b(req_id: str, *_args, **_kwargs):
        approvals_b.append(req_id)
        return {"action": "approve"}

    # Case B: CONFIRM lane under strict_auto_review requires independent second retry approval on same call_id
    perm_b = replace(perm_a, strict_auto_review=True)
    ctx_b = ContextBuilder(conversation_id="c_w2_b", workspace_root=tmp_path)
    tctx_b = ToolExecutionContext(
        permission=perm_b,
        workspace_root=tmp_path,
        tool_registry=registry_b,
        run_context=RunContext(context_builder=ctx_b, model_execution=confirm_me, exec_policy_owner=ep_owner_confirm),
        model_execution=confirm_me,
    )
    runner_b = ToolBatchRunner(
        ctx=ctx_b,
        state=AgentState(user_message="test"),
        tool_registry=registry_b,
        permission_checker=PermissionChecker(PermissionSettings(), tmp_path),
        approval_handler=_approve_b,
        skill_manager=None,
        permission_context=perm_b,
        tool_ctx=tctx_b,
    )
    events_b = [
        ev
        async for ev in runner_b.run([
            ToolCallEvent(id="call_confirm_exec", name="exec_command", arguments={"cmd": "touch out2.txt", "workdir": str(tmp_path)})
        ])
    ]
    res_b = [ev for ev in events_b if ev.type == "tool_result"]
    assert len(res_b) == 1
    assert res_b[0].data["id"] == "call_confirm_exec"
    assert res_b[0].data["is_error"] is False
    assert len(approvals_b) == 2
    assert len(confirm_tool.calls) == 2

    # Case C: Boundary - approval_policy="never" must NOT retry or prompt
    never_tool = _SandboxDeniedExecTool(PermissionLevel.AUTO)
    registry_c = ToolRegistry()
    registry_c.register(never_tool)
    approvals_c: list[Any] = []

    async def _approve_c(req_id: str, *_args, **_kwargs):
        approvals_c.append(req_id)
        return {"action": "approve"}

    perm_never = replace(perm_a, approval_policy="never")
    ctx_c = ContextBuilder(conversation_id="c_w2_c", workspace_root=tmp_path)
    tctx_c = ToolExecutionContext(
        permission=perm_never,
        workspace_root=tmp_path,
        tool_registry=registry_c,
        run_context=RunContext(context_builder=ctx_c, model_execution=default_me, exec_policy_owner=ep_owner_auto),
        model_execution=default_me,
    )
    runner_c = ToolBatchRunner(
        ctx=ctx_c,
        state=AgentState(user_message="test"),
        tool_registry=registry_c,
        permission_checker=PermissionChecker(PermissionSettings(), tmp_path),
        approval_handler=_approve_c,
        skill_manager=None,
        permission_context=perm_never,
        tool_ctx=tctx_c,
    )
    events_c = [
        ev
        async for ev in runner_c.run([
            ToolCallEvent(id="call_never_exec", name="exec_command", arguments={"cmd": "touch blocked.txt", "workdir": str(tmp_path)})
        ])
    ]
    res_c = [ev for ev in events_c if ev.type == "tool_result"]
    assert len(res_c) == 1 and res_c[0].data["is_error"] is True
    assert len(approvals_c) == 0
    assert len(never_tool.calls) == 1


@pytest.mark.asyncio
async def test_w10hrs03_canonical_exec_command_accept_for_session_cache_and_key_boundaries(tmp_path):
    dir_a = tmp_path / "dir_a"
    dir_b = tmp_path / "dir_b"
    dir_a.mkdir()
    dir_b.mkdir()

    class _ConfirmExecTool(ExecCommandTool):
        permission = PermissionLevel.CONFIRM

        async def execute(self, args: dict[str, Any], context: Any = None) -> ToolResult:
            return ToolResult("ran", runtime_metadata={"command_completed": True, "command_exit_code": 0})

    artifact_store = ArtifactStore(storage_dir=tmp_path / "artifacts")
    registry = ToolRegistry()
    registry.register(_ConfirmExecTool(artifact_store))
    grants = PermissionGrantStore()
    ep_home = tmp_path / "ep_w3"
    ep_rules = ep_home / "rules"
    ep_rules.mkdir(parents=True)
    rules_file = ep_rules / "default.rules"
    rules_file.write_text('prefix_rule(pattern=["echo"], decision="prompt")\n', encoding="utf-8")
    ep_stack = ConfigLayerStack((ConfigLayer(ConfigLayerSource("user", file=str(ep_home / "settings.json")), {}),))
    policy_owner = ExecPolicyOwner(home=ep_home, stack=ep_stack)
    ctx_builder = ContextBuilder(conversation_id="c_w3", workspace_root=tmp_path)
    default_me = SimpleNamespace(
        config=AppConfig(llm=LLMSettings(api_key="test-key"), config_layer_stack=ep_stack),
        model="gpt-5",
        model_info=None,
    )
    run_ctx = RunContext(context_builder=ctx_builder, exec_policy_owner=policy_owner, model_execution=default_me)
    perm_ctx = PermissionContext(
        mode="default",
        approval_policy="untrusted",
        workspace_root=tmp_path,
    )
    tool_ctx = ToolExecutionContext(
        permission=perm_ctx,
        workspace_root=tmp_path,
        tool_registry=registry,
        run_context=run_ctx,
        permission_grants=grants,
        model_execution=default_me,
    )
    prompt_count = 0

    async def _accept_for_session(_req_id: str, *_args, **_kwargs):
        nonlocal prompt_count
        prompt_count += 1
        return _approval_decision_to_minicode(
            "item/commandExecution/requestApproval",
            {"decision": "acceptForSession"},
            tool_name="exec_command",
        )

    async def _run_one(call_id: str, args: dict[str, Any], *, ctx_override: PermissionContext | None = None):
        pctx = ctx_override or perm_ctx
        tctx = replace(tool_ctx, permission=pctx)
        runner = ToolBatchRunner(
            ctx=ctx_builder,
            state=AgentState(user_message="test"),
            tool_registry=registry,
            permission_checker=PermissionChecker(PermissionSettings(), tmp_path),
            approval_handler=_accept_for_session,
            skill_manager=None,
            permission_context=pctx,
            tool_ctx=tctx,
        )
        async for _ in runner.run([ToolCallEvent(id=call_id, name="exec_command", arguments=args)]):
            pass

    base_args = {"cmd": "echo cache_test", "workdir": str(dir_a), "tty": False}
    # 1. Initial call prompts and saves to session cache
    await _run_one("k1", base_args)
    assert prompt_count == 1
    # 2. Identical call hits session cache (NO second prompt!)
    await _run_one("k2", dict(base_args))
    assert prompt_count == 1
    # 3. Different workdir misses cache
    await _run_one("k3", {**base_args, "workdir": str(dir_b)})
    assert prompt_count == 2
    # 4. Different tty misses cache
    await _run_one("k4", {**base_args, "tty": True})
    assert prompt_count == 3
    # 5. Different cmd misses cache
    await _run_one("k5", {**base_args, "cmd": "echo other"})
    assert prompt_count == 4
    # 6. Different sandbox_permissions misses cache
    await _run_one("k6", {**base_args, "sandbox_permissions": "require_escalated"})
    assert prompt_count == 5
    # 7. ExecPolicy owner rule change invalidates cache
    rules_file.write_text('prefix_rule(pattern=["echo"], decision="prompt", justification="updated policy")\n', encoding="utf-8")
    policy_owner = ExecPolicyOwner(home=ep_home, stack=ep_stack)
    run_ctx.exec_policy_owner = policy_owner
    await _run_one("k7", dict(base_args))
    assert prompt_count == 6
    # 8. strict_auto_review must NEVER cache or reuse cache
    strict_perm = replace(perm_ctx, strict_auto_review=True)
    before_strict = prompt_count
    await _run_one("k8", dict(base_args), ctx_override=strict_perm)
    await _run_one("k9", dict(base_args), ctx_override=strict_perm)
    assert prompt_count == before_strict + 2
