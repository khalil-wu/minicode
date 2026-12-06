"""Audit only: real WS setup/capture and goal accounting, in-memory owners.

The full model loop is replaced at _run_agent_locked. Actual prompt population
and the exact loop registration/settlement blocks run with synthetic UsageInfo.
No provider, user files, persistence, sockets, tools, or application UI runs.
"""
from __future__ import annotations

import ast
import asyncio
from copy import deepcopy
import hashlib
import json
from pathlib import Path
import sys
from types import SimpleNamespace as NS
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT))

from backend.agent import loop as loop_module
from backend.agent.conversation_query_guard import ConversationQueryGuardRegistry
from backend.agent.loop_session import populate_prompt_context
from backend.agent.run_context import RunContext
from backend.agent.state import AgentState
from backend.config import AppConfig, LLMSettings
from backend.feature_flags import FeatureFlags
from backend.llm.base import UsageInfo
from backend.permissions.context import PermissionContext
from backend.services.goal_runtime import GoalWallClockAccounting, new_goal
from backend.tools.registry import ToolRegistry
from backend.ws import agent_runner


class Repository:
    def __init__(self, mode, has_goal=True):
        self.record = NS(id="audit_goal_thread", execution_cwd="/audit/fixture", workspace_binding_revision=0,
            permission_mode="confirm", permission_previous_mode="", workspace_root="/audit/fixture",
            projectless_output_dir="", model_selection={}, agent_mode=mode, revision=0,
            goal=new_goal("Explicit audit goal", token_budget=50) if has_goal else {})

    def get_conversation_summary(self, _id):
        return self.record

    def store_instance_id(self):
        return "audit-memory-store"

    def mutate_goal(self, _id, callback, *, expected_goal_id=None):
        if expected_goal_id is not None and self.record.goal.get("id") != expected_goal_id:
            return None
        self.record.goal = callback(deepcopy(self.record.goal))
        self.record.revision += 1
        return self.record


def exact_loop_blocks():
    source = (ROOT / "backend/agent/loop.py").read_text()
    tree = ast.parse(source)
    register = next(node for node in ast.walk(tree) if isinstance(node, ast.If)
        and isinstance(node.body[0], ast.Expr) and isinstance(node.body[0].value, ast.Call)
        and isinstance(node.body[0].value.func, ast.Attribute) and node.body[0].value.func.attr == "register_usage")
    settle = next(node for node in ast.walk(tree) if isinstance(node, ast.If)
        and isinstance(node.body[0], ast.Assign) and isinstance(node.body[0].value, ast.Call)
        and isinstance(node.body[0].value.func, ast.Attribute) and node.body[0].value.func.attr == "account")
    register_code = compile(ast.fix_missing_locations(ast.Module(body=[register], type_ignores=[])), "actual-loop-registration", "exec")
    # Preserve the exact yield/break block inside a one-pass fixture loop.
    function = ast.parse("def settle(run_context, state, tool_ctx):\n    for _ in range(1):\n        pass\n").body[0]
    function.body[0].body = [settle]
    env = dict(vars(loop_module))
    exec(compile(ast.fix_missing_locations(ast.Module(body=[function], type_ignores=[])), "actual-loop-settlement", "exec"), env)
    return register_code, env["settle"], [[register.lineno, register.end_lineno], [settle.lineno, settle.end_lineno]]


REGISTER, SETTLE, LOOP_RANGES = exact_loop_blocks()


class Session(agent_runner.SessionAgentRunnerMixin):
    def __init__(self, mode, enabled, has_goal):
        self.conversation_repo = Repository(mode, has_goal)
        self.active_conversation_id = self.conversation_repo.record.id
        self.session_id = "audit-memory-session"
        self.config = AppConfig(llm=LLMSettings(api_key="offline"), feature_flags=FeatureFlags({"goals": enabled}))
        self.skill_manager = self.skill_executor = self.memory_manager = None
        self.provider = self.selected_model = ""
        self._provider_override_active = self._model_override_active = False
        self.guards = ConversationQueryGuardRegistry()
        self.runtime = NS(goal_wall_clock=GoalWallClockAccounting())
        self.execution_contexts = NS(thread_runtime=lambda *_args: self.runtime)
        self.session_lifecycle = NS(workspace_root_for_conversation=lambda _record: Path("/audit/fixture"))
        self.run_manager = NS(lifecycle_cleanup_tasks_for=lambda _id: set(), release_query_claim=self.guards.end)
        self.result = None

    def capture_agent_run_request(self, conversation_id):
        return super().capture_agent_run_request(conversation_id, config=self.config)

    def permission_context_for_conversation(self, _conversation, **_kwargs):
        return PermissionContext(mode="confirm")

    def _conversation_tool_registry(self, *_args, **_kwargs):
        return ToolRegistry()

    def _mcp_manager_for_workspace(self, _root):
        return None

    async def _run_agent_locked(self, _message, *, metadata, run_context, **_kwargs):
        # The real locked entry sets this from the captured request before loop startup.
        metadata.setdefault("agent_mode", run_context.start_request.agent_mode)
        metadata["run_id"] = "audit-admitted-turn"
        state = AgentState(user_message="Only plan the next step")
        populate_prompt_context(state=state, metadata=metadata, workspace_root=None,
            permission_context=run_context.start_request.permission, run_context=run_context)
        usage = UsageInfo()
        exec(REGISTER, {}, {"run_context": run_context, "run_record": NS(run_id=metadata["run_id"]),
            "session_id": self.session_id, "turn_usage": usage})
        usage.__dict__.update(UsageInfo(input_tokens=20, output_tokens=40).__dict__)
        events = list(SETTLE(run_context, state, NS(conversation_id=self.active_conversation_id)))
        accounting = run_context.goal_accounting
        if accounting is not None:
            accounting.finish(status="completed")
        goal = self.conversation_repo.record.goal
        self.result = {"captured_mode": run_context.start_request.agent_mode,
            "permission_mode": run_context.start_request.permission.mode,
            "actual_collaboration_mode": state.prompt_context["collaboration_mode"],
            "accounting_created": accounting is not None, "synthetic_billable_tokens": usage.billable_tokens,
            "goal_tokens_used": goal.get("tokens_used"), "goal_status": goal.get("status"),
            "terminal_reason": state.stopped_reason, "events": [event.type for event in events]}


async def main():
    cases = []
    with patch("backend.services.goal_runtime.monotonic", return_value=100.0):
        for mode, enabled, has_goal in [("plan", True, True), ("build", True, True),
                                      ("plan", False, True), ("plan", True, False)]:
            session = Session(mode, enabled, has_goal)
            with patch.object(agent_runner, "conversation_query_guards", return_value=session.guards), \
                    patch("backend.official_agents.session_store.OfficialSessionStore", return_value=NS(get=lambda _id: None)):
                await session._run_agent("Only plan the next step", conversation_id=session.active_conversation_id,
                    metadata={"run_id": "audit-admitted-turn"}, run_context=RunContext())
            assert session.guards.active_claim(session.active_conversation_id) is None
            row = {"mode": mode, "goals_enabled": enabled, "has_goal": has_goal, **session.result}
            if enabled and has_goal:
                assert row["goal_tokens_used"] == 60 and row["goal_status"] == "budget_limited"
                assert row["terminal_reason"] == "goal_budget_exhausted"
            else:
                assert row["goal_tokens_used"] in (0, None) and row["terminal_reason"] is None
            assert row["actual_collaboration_mode"] == ("plan" if mode == "plan" else "default")
            cases.append(row)
    paths = ["backend/ws/agent_runner.py", "backend/services/goal_runtime.py", "backend/agent/loop.py",
        "backend/agent/loop_session.py", "backend/app_server/turn_bridge.py",
        ".tmp/codex-src/codex-rs/ext/goal/src/accounting.rs", ".tmp/codex-src/codex-rs/ext/goal/src/extension.rs",
        "frontend/src.v2/composer/FooterRow.tsx", "frontend/src.v2/composer/ComposerTipsBanner.tsx"]
    print(json.dumps({"scope": __doc__, "loop_ast_ranges": LOOP_RANGES,
        "reference_boundary": "Rust actual start_turn/extension and existing ignores_plan_mode test read, not executed. AppServer gate independently verified by source; this probe exercises WS only.",
        "source_sha256": {p: hashlib.sha256((ROOT / p).read_bytes()).hexdigest() for p in paths},
        "cases": cases}, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    asyncio.run(main())
