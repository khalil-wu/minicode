"""Exercise production prepare and skill selection across a config refresh.

No provider, UI, full Agent, executable skill, or persistent session is run.
The actual SkillLoader reads one existing repository skill as fixture data.
Model binding, schema derivation, notes, and plugin tool installation are
unrelated in-memory fixtures. A sentinel stops after actual activation and
before durable input admission; prepare's actual snapshot rollback still runs.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
from pathlib import Path
import sys
from types import SimpleNamespace as NS
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT))

from backend.agent.context import ContextBuilder
from backend.agent.run_context import RunContext
from backend.agent.skill_activation import activate_turn_skills
from backend.agent.state import AgentState
from backend.agent.turn_iteration_runtime import TurnIterationRuntime
from backend.config_layers import ConfigLayer, ConfigLayerSource, ConfigLayerStack
from backend.feature_flags import FeatureFlags
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.skills.loader import SkillLoader
from backend.skills.manager import SkillManager
from backend.tools.registry import ToolRegistry
from backend.tools.toolsets import ToolsetPolicy


class ActivationObserved(Exception):
    pass


async def noop(*_args, **_kwargs):
    return None


def config(enabled: bool) -> ConfigLayerStack:
    return ConfigLayerStack((ConfigLayer(
        ConfigLayerSource("user", file="/in-memory/audit-settings.json"),
        {"skills": {"config": [{"name": "setup-codex", "enabled": enabled}]}},
    ),))


async def run_case(*, initially_enabled: bool, refreshed_enabled: bool) -> dict:
    skill_root = ROOT / "backend/skills/curated/onboard-new-user"
    initial_stack, refreshed_stack = config(initially_enabled), config(refreshed_enabled)
    with patch.object(SkillLoader, "_search_dirs", lambda self: [("user", skill_root)]):
        loader = SkillLoader(ROOT)
        loader._config_stack = initial_stack
        host = SkillManager(loader)
        host.discover()
        context = ContextBuilder(workspace_root=ROOT, skill_manager=host, skill_config_stack=initial_stack)
        old_manager = context.skill_manager
        assert (old_manager.get_meta("setup-codex") is not None) is initially_enabled
        run_context = RunContext()
        run_context.skill_manager = old_manager
        run_context.invalidate_plugin_capabilities(refreshed_stack)
        tool_context = ToolExecutionContext(
            permission=PermissionContext(), run_context=run_context, workspace_root=ROOT,
            conversation_id="audit-skill-refresh", turn_id="audit-turn",
            model_execution=NS(config=NS(feature_flags=FeatureFlags())),
        )
        state = AgentState(user_message="$setup-codex")
        registry = ToolRegistry()
        llm = NS(_settings=NS(supports_search_tool=False),
            supports_hosted_web_search=lambda: False,
            hosted_web_search_supports_cached=lambda: False, supports_session_prewarm=False)
        boundary = NS(has_new_input=True, content="$setup-codex", consumed_steer=NS(input_origin="user"))
        kernel = NS(refresh_live_permission_context=lambda: None,
            take_boundary_input=lambda **_kw: asyncio.sleep(0, result=boundary),
            run_record=NS(agent_path="/root"))
        runtime = TurnIterationRuntime(context=context, state=state, llm=llm,
            tool_registry=registry, permission_checker=NS(), tool_context=tool_context,
            turn_kernel=kernel, metadata={"turn_id": "audit-turn"}, workspace_root=ROOT,
            mcp_catalog=lambda _registry: asyncio.sleep(0, result=(0, {})),
            active_toolset_policy_factory=lambda **_kw: ToolsetPolicy(),
            populate_prompt_context=lambda **_kw: None, run_record=kernel.run_record,
            skill_manager=old_manager)
        observed = {"initially_enabled": initially_enabled, "refreshed_enabled": refreshed_enabled}

        async def observe(manager, *args, **kwargs):
            async for event in activate_turn_skills(manager, *args, **kwargs):
                yield event
            observed.update(
                runtime_manager_is_initial=manager is old_manager,
                runtime_manager_has_skill=manager.get_meta("setup-codex") is not None,
                context_manager_has_skill=context.skill_manager.get_meta("setup-codex") is not None,
                run_context_manager_has_skill=run_context.skill_manager.get_meta("setup-codex") is not None,
                injected=[x["name"] for x in state.prompt_context.get("skill_injections", [])],
                plugin_dirty=run_context.plugin_capabilities_changed,
                applied_revision=run_context.plugin_capabilities_applied_revision,
            )
            raise ActivationObserved()

        with patch.object(runtime, "sync_active_session_model", lambda _s: llm), \
             patch.object(context, "prepare_history_notes_thread_context", noop), \
             patch("backend.agent.shell_version.shell_version_for_environment", noop), \
             patch("backend.tools.plugin_install.bind_plugin_install_tools", noop), \
             patch("backend.agent.turn_iteration_runtime.derive_turn_tool_schema_state", lambda **_kw: NS(
                 tool_schemas=[], tool_names=[], runtime_guidance="", deferred_tools_prompt_block="", model_catalog=None)), \
             patch("backend.agent.turn_iteration_runtime.effective_toolset_policy", lambda **_kw: ToolsetPolicy()), \
             patch("backend.tools.environment_policy.policy_for_environment_snapshot", lambda p, *_a, **_kw: p), \
             patch("backend.agent.turn_iteration_runtime.activate_turn_skills", observe):
            try:
                await runtime.prepare(previous_tool_schema_state=None, initial_turn_pending=False, pending_turn_context=[])
            except ActivationObserved:
                pass
            else:
                raise AssertionError("Production activation was not reached")
        control = AgentState(user_message="$setup-codex")
        async for _event in activate_turn_skills(context.skill_manager, "$setup-codex", control,
                permission_context=tool_context.permission, permission_profile=None):
            pass
        observed["refreshed_manager_control_injected"] = [x["name"] for x in control.prompt_context.get("skill_injections", [])]
        assert observed["context_manager_has_skill"] is refreshed_enabled
        assert observed["run_context_manager_has_skill"] is refreshed_enabled
        assert observed["runtime_manager_has_skill"] is initially_enabled
        assert bool(observed["injected"]) is initially_enabled
        assert bool(observed["refreshed_manager_control_injected"]) is refreshed_enabled
        return observed


async def main() -> None:
    logging.getLogger("backend.skills.loader").setLevel(logging.ERROR)
    paths = ["backend/agent/turn_iteration_runtime.py", "backend/agent/skill_activation.py",
        "backend/agent/context.py", "backend/skills/manager.py", "backend/skills/loader.py",
        "backend/agent/run_context.py"]
    result = {
        "scope": "production host-only prepare refresh + real skill activation; synthetic unrelated owners; no provider/UI/full Agent",
        "source_sha256": {p: hashlib.sha256((ROOT / p).read_bytes()).hexdigest() for p in paths},
        "cases": [await run_case(initially_enabled=True, refreshed_enabled=False),
            await run_case(initially_enabled=False, refreshed_enabled=True)],
    }
    output = Path(__file__).with_suffix(".json")
    output.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    asyncio.run(main())
