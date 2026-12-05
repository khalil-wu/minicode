"""Read-only audit of real Guardian config consumers and final child output.

Timeout: actual service/pool/GuardianRuntime/QueryEngine, synthetic streamed LLM.
Circuit: actual V2 spawn/child QueryEngine/Guardian service/terminal/outbox;
reviewer replies are ControlledRuntime fixtures. No external model or shell runs.
Passing assertions reproduces current differences; it is not a parity pass.
"""
from __future__ import annotations

import asyncio
from dataclasses import replace
import hashlib
import json
import os
from pathlib import Path
import sys
import tempfile
import time

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT))


async def timeout_case(tmp_path, timeout_ms, parent_deadline=False):
    from backend.agent.guardian.config import AutoReviewConfig
    from backend.agent.guardian.retained import GuardianEvidenceOwner
    from backend.agent.guardian.runtime import GuardianRuntime
    from backend.agent.guardian.service import GuardianReviewService
    from backend.config_layers import ConfigLayer, ConfigLayerSource, ConfigLayerStack
    from backend.llm.base import StreamEvent, StreamEventType
    from backend.tests.test_codex_guardian import FixtureModel, guardian_context

    ctx, action = guardian_context(tmp_path)
    raw = {} if timeout_ms is None else {"timeout_ms": timeout_ms}
    layers = ConfigLayerStack((ConfigLayer(ConfigLayerSource("user"), {"auto_review": raw}),))
    cfg = replace(ctx.model_execution.config, auto_review=AutoReviewConfig.from_mapping(raw), config_layer_stack=layers)
    ctx.model_execution = replace(ctx.model_execution, config=cfg)
    ctx.run_context.model_execution = ctx.model_execution
    if parent_deadline:
        ctx.deadline_monotonic = time.monotonic() + .02
    boundaries, models = [], []

    class DelayedModel(FixtureModel):
        async def stream_chat(self, messages, tools=None, metadata=None):
            self.calls.append((messages, tools, metadata))
            await asyncio.sleep(.1)
            yield StreamEvent(StreamEventType.TEXT_CHUNK, content='{"outcome":"allow"}', phase="final_answer")
            yield StreamEvent(StreamEventType.DONE)

    def model_factory(config, **kwargs):
        model = DelayedModel(config)
        models.append(model)
        return model

    class ObservedRuntime(GuardianRuntime):
        async def run(self, prompt, *, cancel_event, parent_context, deadline):
            boundaries.append(deadline - time.monotonic())
            return await super().run(prompt, cancel_event=cancel_event, parent_context=parent_context, deadline=deadline)

    service = GuardianReviewService(GuardianEvidenceOwner().snapshot,
        runtime_factory=lambda **kwargs: ObservedRuntime(**kwargs, llm_factory=model_factory))
    events = []

    async def emit(kind, payload):
        events.append({"kind": kind, "payload": payload})

    ctx.emit_event = emit
    started = time.monotonic()
    try:
        receipt = await service.decide(action, ctx, required=True)
        row = {"configured_timeout_ms": timeout_ms, "parsed_timeout_ms": cfg.auto_review.timeout_ms,
            "parent_deadline_control": parent_deadline, "status": receipt.status,
            "elapsed_ms": round((time.monotonic() - started) * 1000, 2),
            "runtime_remaining_seconds": boundaries, "reviewer_model_requests": sum(len(model.calls) for model in models),
            "final_assessment_status": [event["payload"]["status"] for event in events if event["kind"] == "guardian_assessment"][-1]}
        assert receipt.status == ("timed_out" if parent_deadline else "approved"), row
        if not parent_deadline:
            assert boundaries and 80 < boundaries[0] <= 90, row
        return row
    finally:
        await service.aclose()


async def circuit_case(tmp_path, action_mode):
    import pytest
    from backend.agent.context import ContextBuilder
    from backend.agent.guardian.action import GuardianAction
    from backend.agent.guardian.config import AutoReviewConfig
    from backend.agent.guardian.host import GuardianHostState
    from backend.agent.mailbox_delivery import _parent_notification_model_input
    from backend.agent.run_context import RunContext
    from backend.agent.runtime import AgentRuntime
    from backend.agent.tool_execution import run_tool_with_timeout
    from backend.agent.tool_schema_derivation import effective_toolset_policy
    from backend.llm.base import LLMAdapter, StreamEvent, StreamEventType, ToolCallEvent
    from backend.permissions.checker import PermissionChecker
    from backend.permissions.context import ToolExecutionContext
    from backend.tests.test_codex_guardian import ControlledRuntime
    from backend.tests.test_source_v2_configuration_chain import v2_case
    from backend.tools.base import BaseTool, PermissionLevel, ToolResult, ToolSchema
    from backend.tools.toolsets import ACTIVE_TOOLSET_POLICY_METADATA_KEY

    captured = []
    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(ControlledRuntime, "outputs", ['{"outcome":"deny","rationale":"fixture denial"}'] * 3)
        patch.setattr(ControlledRuntime, "instances", [])
        patch.setattr(ControlledRuntime, "on_run", None)

        class FixtureHost(GuardianHostState):
            def __init__(self, *args, **kwargs):
                super().__init__(*args, **kwargs)
                self.service.pool.runtime_factory = ControlledRuntime

        patch.setattr("backend.agent.query_engine.GuardianHostState", FixtureHost)

        class ReviewProbe(BaseTool):
            name = "guardian_probe"
            description = "Review a synthetic action without executing it"
            tool_exposure = "core"
            permission = PermissionLevel.AUTO
            read_only = True

            def get_schema(self):
                return ToolSchema(self.name, self.description, {"type": "object", "properties": {}})

            async def execute(self, args, context=None):
                captured.append(context)
                action = GuardianAction.freeze({"tool": "exec_command", "command": ["never-executed"],
                    "cwd": str(tmp_path), "sandbox_permissions": "use_default", "tty": False},
                    call_id=context.tool_call_id, turn_id=context.turn_id,
                    request_digest=context.authorization_digest, policy_identity=context.authorization_policy_identity,
                    environment_id=context.environment_id)
                receipt = await context.run_context.guardian_review_service.decide(action, context, required=True)
                assert receipt.status == "denied", receipt
                return ToolResult(content=receipt.rationale, is_error=True, status="failed")

        config, registry, snapshot, _ = v2_case(tmp_path)
        raw = {} if action_mode is None else {"circuit_break_action": action_mode}
        config.config_layer_stack.layers[-1].config["auto_review"] = raw
        config.auto_review = AutoReviewConfig.from_mapping(raw)
        config.agent = replace(config.agent, code_mode_only=False, max_iterations=5)
        config.llm = replace(config.llm, reasoning_effort="off", reasoning_effort_levels=("off",))
        registry.register(ReviewProbe())

        class Model(LLMAdapter):
            _settings = config.llm

            def __init__(self):
                self.calls = 0

            async def stream_chat(self, messages, tools=None, metadata=None):
                self.calls += 1
                if self.calls == 1:
                    yield StreamEvent(StreamEventType.TEXT_CHUNK, content="partial output", phase="final_answer")
                assert self.calls <= 3
                yield StreamEvent(StreamEventType.TOOL_CALL,
                    tool_calls=[ToolCallEvent(f"review-{self.calls}", "guardian_probe", {})])
                yield StreamEvent(StreamEventType.DONE, finish_reason="tool_calls")

            async def simple_chat(self, messages, *, max_tokens=None):
                raise AssertionError("No side request is part of this fixture")

        model = Model()
        snapshot = replace(snapshot, config=config, llm=model, thinking_level="off")
        policy = effective_toolset_policy(base_policy=None, tool_registry=registry, disabled_tools=set(),
            requires_explicit_workspace=False, workspace_root=tmp_path, permission_mode="confirm",
            tool_mode="direct", model_execution=snapshot)
        runtime = AgentRuntime(metrics_file=tmp_path / "metrics.jsonl", swarm_store_dir=tmp_path / "swarm",
            enable_lease_heartbeat=False)
        runtime.start_run(run_id="root", session_id="session", conversation_id="conversation")
        checker = PermissionChecker(config.permissions, workspace_root=tmp_path)
        context = ToolExecutionContext(permission=checker.build_context(mode="confirm"), permission_checker=checker,
            workspace_root=tmp_path, session_id="session", conversation_id="conversation", llm=model,
            model_execution=snapshot, tool_registry=registry, run_context=RunContext(agent_runtime=runtime,
                model_execution=snapshot, multi_agent_version="v2"),
            metadata={"run_id": "root", ACTIVE_TOOLSET_POLICY_METADATA_KEY: policy})
        context.run_context.context_builder = ContextBuilder()
        context.run_context.context_builder.append_user("Perform the controlled review")
        try:
            started = await run_tool_with_timeout(ToolCallEvent("spawn-worker", "spawn_agent",
                {"task_name": "worker", "message": "Perform the controlled review", "fork_turns": "all"},
                native_type="function_call", native_namespace="collaboration", native_name="spawn_agent"), registry, context)
            assert not started.is_error, started.content
            child_id = started.runtime_metadata["subagent_id"]
            await asyncio.wait_for(runtime.wait_for_subagent_execution(child_id), 15)
            result = runtime.get_subagent_snapshot(child_id)["result"]
            notification, = runtime.list_parent_notifications(conversation_id="conversation")
            parent_input = _parent_notification_model_input(notification, runtime)
            terminal = [event["payload"] for event in runtime.load_agent_transcript(child_id)["events"]
                if event["event_type"] == "terminal"][-1]
            row = {"configured_circuit_break_action": action_mode,
                "parsed_mode": config.auto_review.circuit_break_action,
                "child_effective_mode": captured[-1].model_execution.config.auto_review.circuit_break_action,
                "reviews": len(captured), "status": result["status"], "terminal_reason": result["terminal_reason"],
                "terminal_error": terminal.get("error"), "parent_notification_code": notification["payload"].get("codex_error_info"),
                "parent_model_requires_explicit_user_confirmation": "until the user explicitly confirms" in json.dumps(parent_input),
                "partial_content": result["content"]}
            assert len(captured) == 3 and row["parent_notification_code"] == "too_many_denials", row
            assert row["terminal_error"]["codex_error_info"] == "too_many_denials", row
            assert row["partial_content"] == "partial output", row
            assert row["parent_model_requires_explicit_user_confirmation"], row
            return row
        finally:
            await runtime.aclose(release_lease=True)


async def main(tmp_root):
    rows = {"timeout": [], "circuit": []}
    for index, (timeout, parent) in enumerate([(None, False), (20, False), (0, False), (20, True)]):
        path = tmp_root / f"timeout-{index}"
        path.mkdir()
        rows["timeout"].append(await timeout_case(path, timeout, parent))
    for index, mode in enumerate([None, "default", "strict"]):
        path = tmp_root / f"circuit-{index}"
        path.mkdir()
        rows["circuit"].append(await circuit_case(path, mode))
    rows["scope"] = "No external provider, shell or UI. Synthetic LLM/reviewer answers. Production config parser, timeout reviewer harness, V2 child harness, terminal and outbox consumers."
    rows["sha256"] = {path: hashlib.sha256((ROOT / path).read_bytes()).hexdigest() for path in [
        "backend/agent/guardian/config.py", "backend/agent/guardian/service.py", "backend/agent/guardian/runtime.py",
        "backend/agent/query_terminal.py", "backend/agent/runtime.py", "backend/agent/mailbox_delivery.py"]}
    destination = Path(__file__).with_suffix(".json")
    destination.write_text(json.dumps(rows, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps(rows, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="guardian-config-", dir=Path(__file__).parent) as temporary:
        task_root = Path(temporary)
        os.environ["MINICODE_STATE_ROOT"] = str(task_root / "state")
        asyncio.run(main(task_root))
