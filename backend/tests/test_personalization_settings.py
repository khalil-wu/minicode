from pathlib import Path

import pytest
from fastapi import Response

from backend.agent import instruction_discovery
from backend.api import routes_llm
from backend.api.models import PersonalizationUpdateRequest


def test_personalization_settings_round_trip_and_clear(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    # Local user instructions use MiniCode's config-home INSTRUCTIONS.md without a save limit.
    # The project's instruction-read budget does not constrain this route.
    instructions_file = tmp_path / ".minicode" / "INSTRUCTIONS.md"
    clear_cache = []
    monkeypatch.setattr(routes_llm, "USER_INSTRUCTIONS_FILE", instructions_file)
    monkeypatch.setattr(routes_llm, "clear_guideline_cache", lambda: clear_cache.append(True))

    initial = routes_llm.get_personalization_settings_api(Response())
    assert initial == {
        "instructions": "",
        "path": str(instructions_file),
        "exists": False,
        "hasOverride": False,
        "has_override": False,
        "overridePath": str(instructions_file.with_name("AGENTS.override.md")),
    }

    saved = routes_llm.update_personalization_settings_api(
        PersonalizationUpdateRequest(instructions="先复用现有结构\r\n再统一测试"),
        Response(),
    )
    assert instructions_file.read_text(encoding="utf-8") == "先复用现有结构\n再统一测试"
    assert saved["instructions"] == "先复用现有结构\n再统一测试"
    assert saved["exists"] is True

    cleared = routes_llm.update_personalization_settings_api(
        PersonalizationUpdateRequest(instructions="  \n"),
        Response(),
    )
    assert cleared["instructions"] == ""
    assert cleared["exists"] is False
    assert not instructions_file.exists()
    assert clear_cache == [True, True]


@pytest.mark.parametrize("instructions", [
    pytest.param("x" * 65537, id="ascii-above-cloud-limit"),
    pytest.param("九" * 25000, id="utf8-above-cloud-limit"),
    pytest.param("真实本地指令需要完整保存。\n" * 2500 + "末尾继续适用", id="full-multiline-local-instructions"),
])
def test_personalization_settings_save_and_discover_full_local_instructions(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    instructions: str,
) -> None:
    user_dir = tmp_path / ".minicode"
    instructions_file = user_dir / "AGENTS.md"
    workspace = tmp_path / "workspace"
    (workspace / ".git").mkdir(parents=True)
    (workspace / ".minicode").mkdir()
    project_file = workspace / "AGENTS.md"
    project_instructions = "Project guidance keeps its independent byte budget."
    project_file.write_text(project_instructions, encoding="utf-8")
    clears = []
    monkeypatch.setattr(routes_llm, "USER_INSTRUCTIONS_FILE", instructions_file)
    monkeypatch.setattr(routes_llm, "clear_guideline_cache", lambda: clears.append(True))
    monkeypatch.setattr(instruction_discovery, "get_minicode_config_home_dir", lambda: user_dir)
    monkeypatch.setattr(instruction_discovery, "_get_managed_minicode_dir", lambda: tmp_path / "managed")
    authored = instructions
    assert len(authored.encode("utf-8")) > 65536

    response = Response()
    saved = routes_llm.update_personalization_settings_api(
        PersonalizationUpdateRequest(instructions=authored), response,
    )
    assert response.status_code == 200
    assert response.headers["Cache-Control"] == "no-store"
    assert instructions_file.read_bytes() == authored.encode("utf-8")
    assert instructions_file.read_text(encoding="utf-8") == authored
    assert saved == {
        "instructions": authored,
        "path": str(instructions_file),
        "exists": True,
        "hasOverride": False,
        "has_override": False,
        "overridePath": str(instructions_file.with_name("AGENTS.override.md")),
    }
    get_response = Response()
    assert routes_llm.get_personalization_settings_api(get_response) == saved
    assert get_response.headers["Cache-Control"] == "no-store"
    assert clears == [True]

    bundle = instruction_discovery.load_project_guideline_bundle(workspace, project_doc_max_bytes=16)
    user = next(block for block in bundle.blocks if block.source_kind == "user_instruction")
    project = next(block for block in bundle.blocks if block.source_kind == "project_instruction")
    assert user.path == instructions_file
    assert user.content == authored
    assert project.path == project_file
    assert project.content == project_instructions[:16]
    assert authored in bundle.rendered_markdown


def test_global_agents_migration_preserves_legacy_without_implicit_prompt_injection(tmp_path, monkeypatch):
    from backend.agent.user_instructions import canonical_user_instructions_path

    user_dir = tmp_path / "user"
    user_dir.mkdir()
    canonical = canonical_user_instructions_path(user_dir)
    legacy = user_dir / "INSTRUCTIONS.md"
    legacy.write_text("Legacy authored guidance", encoding="utf-8")
    workspace = tmp_path / "project"
    workspace.mkdir()
    (workspace / ".git").mkdir()
    project = workspace / "AGENTS.md"
    project.write_text("Independent project guidance", encoding="utf-8")
    monkeypatch.setattr(routes_llm, "USER_INSTRUCTIONS_FILE", canonical)
    monkeypatch.setattr(instruction_discovery, "get_minicode_config_home_dir", lambda: user_dir)
    monkeypatch.setattr(instruction_discovery, "_get_managed_minicode_dir", lambda: tmp_path / "managed")
    instruction_discovery.clear_guideline_cache()

    initial = routes_llm.get_personalization_settings_api(Response())
    assert initial == {
        "path": str(canonical),
        "instructions": "Legacy authored guidance",
        "exists": True,
        "hasOverride": False,
        "has_override": False,
        "overridePath": str(canonical.with_name("AGENTS.override.md")),
    }
    assert not canonical.exists()
    bundle = instruction_discovery.load_project_guideline_bundle(workspace)
    assert not any(block.source_kind == "user_instruction" for block in bundle.blocks)
    assert "Legacy authored guidance" not in bundle.rendered_markdown

    saved = routes_llm.update_personalization_settings_api(
        PersonalizationUpdateRequest(instructions="Canonical guidance"), Response(),
    )
    assert saved == {
        "path": str(canonical),
        "instructions": "Canonical guidance",
        "exists": True,
        "hasOverride": False,
        "has_override": False,
        "overridePath": str(canonical.with_name("AGENTS.override.md")),
    }
    assert legacy.read_text() == "Legacy authored guidance"
    bundle = instruction_discovery.load_project_guideline_bundle(workspace)
    user = next(block for block in bundle.blocks if block.source_kind == "user_instruction")
    assert user.path == canonical
    assert user.content == "Canonical guidance"
    assert "Legacy authored guidance" not in bundle.rendered_markdown
    assert "Independent project guidance" in bundle.rendered_markdown

    cleared = routes_llm.update_personalization_settings_api(
        PersonalizationUpdateRequest(instructions=" \n"), Response(),
    )
    assert cleared == {
        "path": str(canonical),
        "instructions": "",
        "exists": True,
        "hasOverride": False,
        "has_override": False,
        "overridePath": str(canonical.with_name("AGENTS.override.md")),
    }
    assert canonical.read_text() == ""
    assert legacy.read_text() == "Legacy authored guidance"
    assert project.read_text() == "Independent project guidance"
    bundle = instruction_discovery.load_project_guideline_bundle(workspace)
    assert "Legacy authored guidance" not in bundle.rendered_markdown
    assert "Canonical guidance" not in bundle.rendered_markdown
    assert "Independent project guidance" in bundle.rendered_markdown


def test_existing_global_agents_wins_without_touching_either_file(tmp_path, monkeypatch):
    canonical = tmp_path / "AGENTS.md"
    canonical.write_text("Already canonical", encoding="utf-8")
    legacy = tmp_path / "INSTRUCTIONS.md"
    legacy.write_text("Keep legacy bytes", encoding="utf-8")
    monkeypatch.setattr(routes_llm, "USER_INSTRUCTIONS_FILE", canonical)
    assert routes_llm.get_personalization_settings_api(Response())["instructions"] == "Already canonical"
    assert legacy.read_text() == "Keep legacy bytes"


def test_global_agents_without_legacy_retains_empty_delete_behavior(tmp_path, monkeypatch):
    canonical = tmp_path / "AGENTS.md"
    monkeypatch.setattr(routes_llm, "USER_INSTRUCTIONS_FILE", canonical)
    routes_llm.update_personalization_settings_api(PersonalizationUpdateRequest(instructions="Guidance"), Response())
    assert canonical.read_text() == "Guidance"
    assert routes_llm.update_personalization_settings_api(PersonalizationUpdateRequest(instructions=""), Response())["exists"] is False
    assert not canonical.exists()


@pytest.mark.asyncio
async def test_user_instructions_refresh_within_same_turn_on_update_clear_and_read_error(tmp_path, monkeypatch, caplog):
    import logging
    from backend.agent import environment_prompt
    from backend.agent.context import ContextBuilder
    from backend.agent.run_context import RunContext
    from backend.agent.state import AgentState
    from backend.agent.environment_selection import TurnEnvironmentSnapshot
    from backend.llm.base import LLMMessage
    from backend.permissions.context import PermissionContext, ToolExecutionContext

    user_dir = tmp_path / "user"
    user_dir.mkdir()
    user_file = user_dir / "AGENTS.md"
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    monkeypatch.setattr(routes_llm, "USER_INSTRUCTIONS_FILE", user_file)
    monkeypatch.setattr(instruction_discovery, "get_minicode_config_home_dir", lambda: user_dir)
    monkeypatch.setattr(instruction_discovery, "_get_managed_minicode_dir", lambda: tmp_path / "managed")
    instruction_discovery.clear_guideline_cache()

    project_calls = []

    async def fake_load_project_docs(snapshot, **_kwargs):
        project_calls.append(snapshot)
        return environment_prompt.EnvironmentProjectInstructions(text="PROJECT_STATIC_GUIDANCE", directory=str(workspace))

    monkeypatch.setattr(environment_prompt, "load_environment_project_instructions", fake_load_project_docs)
    snapshot = TurnEnvironmentSnapshot()
    builder = ContextBuilder(workspace_root=workspace)
    run_context = RunContext(turn_environments=snapshot)
    builder.bind_tool_context(ToolExecutionContext(
        permission=PermissionContext(conversation_id="conv-refresh", workspace_root=workspace),
        run_context=run_context,
        conversation_id="conv-refresh",
        workspace_root=workspace,
    ))

    routes_llm.update_personalization_settings_api(PersonalizationUpdateRequest(instructions="R8_PERSONAL_OLD"), Response())
    state = AgentState(user_message="Inspect task", workspace_root=workspace)
    # Codex 37103d7, core/src/context/world_state/agents_md.rs::render_diff and
    # session/mod.rs::record_context_updates_and_set_reference_context_item:
    # the initial prefix is frozen. Clearing only the user part still replaces
    # the combined instructions because the project guidance remains active.
    original = "R8_PERSONAL_OLD\n\n--- project-doc ---\n\nPROJECT_STATIC_GUIDANCE"
    updated = "R8_PERSONAL_NEW\n\n--- project-doc ---\n\nPROJECT_STATIC_GUIDANCE"
    project = "PROJECT_STATIC_GUIDANCE"
    last_good = "R8_LAST_GOOD\n\n--- project-doc ---\n\nPROJECT_STATIC_GUIDANCE"

    def check_instructions(messages, *versions):
        fragments = [m for m in messages if m.role == "user" and "# AGENTS.md instructions" in str(m.content)]
        assert len(fragments) == len(versions)
        for i, (fragment, text) in enumerate(zip(fragments, versions, strict=True)):
            notice = "These AGENTS.md instructions replace all previously provided AGENTS.md instructions.\n\n" if i else ""
            assert fragment.content_kind == "agents_md.instructions"
            assert fragment.content == f"# AGENTS.md instructions for {workspace}\n\n<INSTRUCTIONS>\n{notice}{text}\n</INSTRUCTIONS>"
        saved = builder.export_snapshot()
        assert saved["world_state"]["agents_md"] == {"directory": str(workspace), "text": versions[-1]}
        assert saved["prefix_agents_md"] == {"directory": str(workspace), "text": original}
        assert project_calls == [snapshot], "Same-turn snapshot must keep project docs cached"

    step1 = await builder.build("Inspect task", state)
    check_instructions(step1, original)
    builder._history_store.append(LLMMessage(role="assistant", content="Calling tool"))
    builder._history_store.append(LLMMessage(role="user", content="Tool output"))

    routes_llm.update_personalization_settings_api(PersonalizationUpdateRequest(instructions="R8_PERSONAL_NEW"), Response())
    step2 = await builder.build(state)
    check_instructions(step2, original, updated)
    assert step2[:len(step1)] == step1
    assert [(m.role, m.content) for m in step2[len(step1):-1]] == [("assistant", "Calling tool"), ("user", "Tool output")]
    assert step2[-1].content_kind == "agents_md.instructions"
    assert sum(m.role == "user" and "Inspect task" in m.content for m in step2) == 1

    routes_llm.update_personalization_settings_api(PersonalizationUpdateRequest(instructions=""), Response())
    step3 = await builder.build(state)
    check_instructions(step3, original, updated, project)
    assert step3[:-1] == step2

    routes_llm.update_personalization_settings_api(PersonalizationUpdateRequest(instructions="R8_LAST_GOOD"), Response())
    step4 = await builder.build(state)
    check_instructions(step4, original, updated, project, last_good)
    assert step4[:-1] == step3

    # The native global provider retains its last successful value after a read error.
    try:
        user_file.chmod(0o000)
        instruction_discovery.clear_guideline_cache()
        with caplog.at_level(logging.WARNING):
            step4_unreadable = await builder.build(state)
        check_instructions(step4_unreadable, original, updated, project, last_good)
        assert step4_unreadable == step4
        assert any("Failed to read global AGENTS.md instructions" in record.message for record in caplog.records)
    finally:
        user_file.chmod(0o600)

    monkeypatch.setattr(instruction_discovery, "load_project_guidelines", lambda *_args, **_kwargs: (_ for _ in ()).throw(OSError("injected read failure")))
    with caplog.at_level(logging.WARNING):
        step5 = await builder.build(state)
    check_instructions(step5, original, updated, project, last_good)
    assert step5 == step4
    assert any("Failed to load host user/managed instructions" in record.message for record in caplog.records)
