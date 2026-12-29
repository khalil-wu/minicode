from __future__ import annotations

import asyncio
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import pytest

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
from backend.tests.support.instruction_roots import instruction_roots as instruction_roots
from backend.tools.registry import ToolRegistry
from backend.tools.toolsets import ToolsetPolicy


ROOT = Path(__file__).resolve().parents[3]


def test_explicit_skill_tail_survives_initial_load_and_checkpoint_roundtrip(instruction_roots):
    content = 'workflow\n' * 4000 + 'REQUIRED_FINAL_INSTRUCTION'
    state = AgentState(user_message='Use the selected workflow')
    state.prompt_context['skill_injections'] = [{'name': 'large', 'path': str(instruction_roots / 'SKILL.md'), 'content': content}]
    builder = ContextBuilder()
    fragments = builder._consume_skill_injections(state)
    assert 'REQUIRED_FINAL_INSTRUCTION' in fragments[0]
    snapshot = builder.export_snapshot()
    restored = ContextBuilder()
    restored.load_snapshot(snapshot)
    assert restored.export_snapshot()['invoked_skills'][0]['content'] == content


def test_exact_selected_skill_does_not_also_activate_same_named_fallback(instruction_roots, monkeypatch):
    for directory, marker in [('user-skills', 'USER_WORKFLOW'), ('project-skills', 'PROJECT_WORKFLOW')]:
        skill_dir = instruction_roots / directory / 'shared'
        skill_dir.mkdir(parents=True)
        (skill_dir / 'SKILL.md').write_text(f'---\nname: shared\ndescription: A workflow.\n---\n{marker}', encoding='utf-8')
    loader = SkillLoader()
    monkeypatch.setattr(loader, '_search_dirs', lambda: [('user', instruction_roots / 'user-skills'), ('workspace', instruction_roots / 'project-skills')])
    manager = SkillManager(loader)
    selected = instruction_roots / 'project-skills' / 'shared' / 'SKILL.md'
    detections = manager.detect('$shared', selected_skills=[{'name': 'shared', 'path': str(selected)}])
    assert len(detections) == 1
    assert detections[0].source_path == str(selected)
    assert 'PROJECT_WORKFLOW' in manager.load_skill_payload(detections[0].name, source_path=detections[0].source_path)['content']


def test_missing_selected_skill_does_not_switch_to_same_named_workflow(instruction_roots, monkeypatch):
    skill_dir = instruction_roots / 'shared'
    skill_dir.mkdir()
    (skill_dir / 'SKILL.md').write_text('---\nname: shared\ndescription: A workflow.\n---\nUNSELECTED_WORKFLOW', encoding='utf-8')
    loader = SkillLoader()
    monkeypatch.setattr(loader, '_search_dirs', lambda: [('user', instruction_roots)])
    manager = SkillManager(loader)
    missing = instruction_roots / 'removed' / 'SKILL.md'
    detections = manager.detect('$shared', selected_skills=[{'name': 'shared', 'path': str(missing)}])
    assert len(detections) == 1
    assert manager.load_skill_payload('shared', source_path=detections[0].source_path) is None


@pytest.mark.asyncio
@pytest.mark.parametrize("initially_enabled,refreshed_enabled", [(True, False), (False, True)])
async def test_core013_refreshed_skill_snapshot_used_for_explicit_activation(
    initially_enabled: bool,
    refreshed_enabled: bool,
):
    class ActivationObserved(Exception):
        pass

    async def noop(*_args, **_kwargs):
        return None

    def make_stack(enabled: bool) -> ConfigLayerStack:
        return ConfigLayerStack(
            (
                ConfigLayer(
                    ConfigLayerSource("user", file="/in-memory/audit-settings.json"),
                    {"skills": {"config": [{"name": "setup-codex", "enabled": enabled}]}},
                ),
            )
        )

    skill_root = ROOT / "backend/skills/curated/onboard-new-user"
    initial_stack, refreshed_stack = make_stack(initially_enabled), make_stack(refreshed_enabled)
    with patch.object(SkillLoader, "_search_dirs", lambda _self: [("user", skill_root)]):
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
            permission=PermissionContext(),
            run_context=run_context,
            workspace_root=ROOT,
            conversation_id="audit-skill-refresh",
            turn_id="audit-turn",
            model_execution=SimpleNamespace(config=SimpleNamespace(feature_flags=FeatureFlags())),
        )
        state = AgentState(user_message="$setup-codex")
        registry = ToolRegistry()
        llm = SimpleNamespace(
            _settings=SimpleNamespace(supports_search_tool=False),
            supports_hosted_web_search=lambda: False,
            hosted_web_search_supports_cached=lambda: False,
            supports_session_prewarm=False,
        )
        boundary = SimpleNamespace(
            has_new_input=True,
            content="$setup-codex",
            consumed_steer=SimpleNamespace(input_origin="user", preceding_response_items=()),
            attachments=None,
        )
        kernel = SimpleNamespace(
            refresh_live_permission_context=lambda: None,
            take_boundary_input=lambda **_kw: asyncio.sleep(0, result=boundary),
            run_record=SimpleNamespace(agent_path="/root"),
        )
        runtime = TurnIterationRuntime(
            context=context,
            state=state,
            llm=llm,
            tool_registry=registry,
            permission_checker=SimpleNamespace(),
            tool_context=tool_context,
            turn_kernel=kernel,
            metadata={"turn_id": "audit-turn"},
            workspace_root=ROOT,
            mcp_catalog=lambda _registry: asyncio.sleep(0, result=(0, {})),
            active_toolset_policy_factory=lambda **_kw: ToolsetPolicy(),
            populate_prompt_context=lambda **_kw: None,
            run_record=kernel.run_record,
            skill_manager=old_manager,
        )
        observed = {}

        async def observe(manager, *args, **kwargs):
            async for event in activate_turn_skills(manager, *args, **kwargs):
                yield event
            observed["manager_is_refreshed"] = manager is context.skill_manager
            observed["injected"] = [x["name"] for x in state.prompt_context.get("skill_injections", [])]
            raise ActivationObserved()

        with (
            patch.object(runtime, "sync_active_session_model", lambda _s: llm),
            patch.object(context, "prepare_history_notes_thread_context", noop),
            patch("backend.agent.shell_version.shell_version_for_environment", noop),
            patch("backend.tools.plugin_install.bind_plugin_install_tools", noop),
            patch(
                "backend.agent.turn_iteration_runtime.derive_turn_tool_schema_state",
                lambda **_kw: SimpleNamespace(
                    tool_schemas=[],
                    tool_names=[],
                    runtime_guidance="",
                    deferred_tools_prompt_block="",
                    model_catalog=None,
                ),
            ),
            patch("backend.agent.turn_iteration_runtime.effective_toolset_policy", lambda **_kw: ToolsetPolicy()),
            patch("backend.tools.environment_policy.policy_for_environment_snapshot", lambda p, *_a, **_kw: p),
            patch("backend.agent.turn_iteration_runtime.activate_turn_skills", observe),
        ):
            with pytest.raises(ActivationObserved):
                await runtime.prepare(
                    previous_tool_schema_state=None,
                    initial_turn_pending=False,
                    pending_turn_context=[],
                )

        assert observed["manager_is_refreshed"] is True
        assert runtime.skill_manager is context.skill_manager
        assert bool(observed["injected"]) is refreshed_enabled
