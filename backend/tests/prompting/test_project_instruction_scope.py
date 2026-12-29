from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from backend.agent import instruction_discovery as discovery
from backend.agent.context import ContextBuilder
from backend.agent.environment_selection import (
    EnvironmentConfig,
    EnvironmentConfigState,
    TurnEnvironmentRequest,
    TurnEnvironmentSelection,
)
from backend.agent.loop_session import populate_prompt_context
from backend.agent.run_context import RunContext
from backend.agent.state import AgentState
from backend.config_layers import load_config_layers_state
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.sandbox.policy import PermissionProfile
from backend.skills.loader import SkillLoader
from backend.skills.manager import SkillManager
from backend.tests.support.instruction_roots import instruction_roots as instruction_roots
from backend.tools.file_tools_common import record_file_hash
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


def test_projectless_instructions_do_not_borrow_process_workspace(instruction_roots, monkeypatch):
    root = instruction_roots
    (root / '.git').mkdir()
    (root / 'AGENTS.md').write_text('PRIVATE_PROJECT_GUIDANCE', encoding='utf-8')
    (root / 'user').mkdir()
    (root / 'user' / 'AGENTS.md').write_text('PERSONAL_GUIDANCE', encoding='utf-8')
    monkeypatch.chdir(root)
    bundle = discovery.load_project_guideline_bundle(workspace_dir=None)
    assert 'PERSONAL_GUIDANCE' in bundle.rendered_markdown
    assert 'PRIVATE_PROJECT_GUIDANCE' not in bundle.rendered_markdown
    assert bundle.to_dict()['workspace_dir'] == ''


def test_configured_fallback_is_loaded_from_project_directory(instruction_roots):
    root = instruction_roots
    (root / '.git').mkdir()
    (root / 'TEAM.md').write_text('TEAM_FALLBACK_GUIDANCE', encoding='utf-8')
    bundle = discovery.load_project_guideline_bundle(root, project_doc_fallback_filenames=['TEAM.md'])
    assert 'TEAM_FALLBACK_GUIDANCE' in bundle.rendered_markdown


def test_windows_utf8_bom_keeps_skills_without_enabling_legacy_rules(instruction_roots, monkeypatch):
    root = instruction_roots
    (root / '.git').mkdir()
    skill = root / 'skills' / 'windows'
    skill.mkdir(parents=True)
    (skill / 'SKILL.md').write_text('---\nname: windows\ndescription: Windows workflow.\n---\nWINDOWS_SKILL_BODY', encoding='utf-8-sig')
    loader = SkillLoader()
    monkeypatch.setattr(loader, '_search_dirs', lambda: [('workspace', root / 'skills')])
    manager = SkillManager(loader)
    assert manager.detect('$windows')[0].name == 'windows'
    assert 'WINDOWS_SKILL_BODY' in manager.load_skill_payload('windows')['content']
    rules = root / '.minicode' / 'rules'
    rules.mkdir(parents=True)
    (rules / 'python.md').write_text('---\npaths: ["*.py"]\n---\nWINDOWS_PYTHON_RULE', encoding='utf-8-sig')
    assert 'WINDOWS_PYTHON_RULE' not in discovery.load_project_guidelines(root)
    assert discovery.load_matching_project_rules(root, ['main.py']) == ''


def test_active_editor_file_loads_scoped_instructions_before_any_tool(instruction_roots):
    root = instruction_roots
    (root / '.git').mkdir()
    (root / 'src' / '.minicode' / 'rules').mkdir(parents=True)
    target = root / 'src' / 'main.py'
    target.write_text('value = 1\n', encoding='utf-8')
    (root / 'AGENTS.md').write_text('ROOT_GUIDANCE', encoding='utf-8')
    (root / 'src' / 'AGENTS.md').write_text('SCOPED_GUIDANCE', encoding='utf-8')
    (root / 'src' / '.minicode' / 'rules' / 'python.md').write_text('---\npaths: ["*.py"]\n---\nPYTHON_GUIDANCE', encoding='utf-8')
    state = AgentState(user_message='Fix this file', workspace_root=root)
    populate_prompt_context(state=state, metadata={'primary_file': str(target)}, workspace_root=root, permission_context=PermissionContext(mode='confirm'))
    builder = ContextBuilder(workspace_root=root)
    instructions = builder._build_prompt_parts(state, root).render_user_instructions()
    assert instructions.index('ROOT_GUIDANCE') < instructions.index('SCOPED_GUIDANCE')
    assert 'PYTHON_GUIDANCE' not in instructions
    assert 'Scope:' not in instructions
    assert '# Project Guidelines & Memory' not in instructions
    assert str(target) in builder._build_environment_context_xml(state)
    populate_prompt_context(state=state, metadata={}, workspace_root=root, permission_context=PermissionContext(mode='confirm'))
    assert str(target) not in builder._build_environment_context_xml(state)


@pytest.mark.parametrize('role', ['explore', 'plan'])
def test_child_role_matches_its_model_visible_execution_mode(role, instruction_roots):
    state = AgentState(user_message='Delegate')
    populate_prompt_context(state=state, metadata={'agent_mode': 'subagent', 'agent_role': f'subagent:{role}'}, workspace_root=instruction_roots, permission_context=PermissionContext(mode='plan'))
    builder = ContextBuilder(workspace_root=instruction_roots)
    if role == 'plan':
        assert ContextBuilder._build_agent_mode_block(state) == ''
        assert state.prompt_context['collaboration_mode'] == 'plan'
        assert builder._build_collaboration_mode_block(state).startswith('<collaboration_mode>')
        assert '# Plan Mode' in builder._build_collaboration_mode_block(state)
    else:
        assert f'mode: {role}' in ContextBuilder._build_agent_mode_block(state)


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


def test_nested_instruction_order_and_patch_observed_path(tmp_path, monkeypatch):
    from backend.agent import instruction_discovery

    monkeypatch.setattr(instruction_discovery, "_get_managed_minicode_dir", lambda: tmp_path / "managed")
    monkeypatch.setattr(instruction_discovery, "get_minicode_config_home_dir", lambda: tmp_path / "user")
    (tmp_path / ".git").mkdir()
    (tmp_path / "AGENTS.md").write_text("ROOT_INSTRUCTION", encoding="utf-8")
    rules = tmp_path / ".minicode" / "rules"
    rules.mkdir(parents=True)
    (rules / "all.md").write_text("ROOT_RULE", encoding="utf-8")
    child = tmp_path / "src"
    child.mkdir()
    (child / "AGENTS.md").write_text("NESTED_INSTRUCTION", encoding="utf-8")
    target = child / "from-patch.py"
    target.write_text("value = 1", encoding="utf-8")
    builder = ContextBuilder(workspace_root=tmp_path)
    context = ToolExecutionContext(PermissionContext(), workspace_root=tmp_path,
        metadata={"_read_file_hashes": builder.read_file_hashes()})
    record_file_hash(context, target, "observed")
    state = AgentState("audit", workspace_root=tmp_path)
    prompt = builder._build_prompt_parts(state, tmp_path).render_user_instructions()
    assert prompt.index("ROOT_INSTRUCTION") < prompt.index("NESTED_INSTRUCTION")
    assert "ROOT_RULE" not in prompt  # Native AGENTS discovery has no implicit rules directory.
