from __future__ import annotations

import asyncio

import pytest

from backend.agent.context import ContextBuilder
from backend.agent.skill_activation import activate_turn_skills
from backend.agent.state import AgentState
from backend.config import TokenBudget
from backend.permissions.context import PermissionContext
from backend.sandbox.policy import NetworkSandboxPolicy, ResolvedSandboxPolicy, SandboxEnforcement
from backend.skills.loader import SkillLoader
from backend.skills.manager import SkillManager


def _skill(root, directory, name, body):
    path = root / directory / "SKILL.md"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(f"---\nname: {name}\ndescription: Test skill\n---\n{body}", encoding="utf-8")
    return path


def test_next_turn_refreshes_skill_changes_without_rewriting_active_snapshot(tmp_path, monkeypatch):
    path = _skill(tmp_path, "review", "review", "Version one")
    loader = SkillLoader(tmp_path)
    monkeypatch.setattr(loader, "_search_dirs", lambda: [("workspace", tmp_path)])
    manager = SkillManager(loader)
    manager.discover()
    active = manager.snapshot(tmp_path)
    assert "Version one" in active.load_skill_payload("review")["content"]
    _skill(tmp_path, "review", "review", "Version two")
    _skill(tmp_path, "new", "new", "New installation")
    next_turn = manager.snapshot(tmp_path)
    assert "Version two" in next_turn.load_skill_payload("review")["content"]
    assert next_turn.load_skill_payload("new")
    assert "Version one" in active.load_skill_payload("review")["content"]
    path.unlink()
    assert manager.snapshot(tmp_path).load_skill_payload("review") is None


def test_reused_context_refreshes_skills_each_turn(tmp_path, monkeypatch):
    _skill(tmp_path, "review", "review", "Version one")
    loader = SkillLoader(tmp_path)
    root_lookups = []
    roots = [("workspace", tmp_path)]

    def search_dirs():
        root_lookups.append(1)
        return list(roots)

    monkeypatch.setattr(loader, "_search_dirs", search_dirs)
    manager = SkillManager(loader)
    manager.discover()
    context = ContextBuilder()
    context.bind_skill_manager(manager, tmp_path, refresh=True)
    first_turn = context.skill_manager
    assert "Version one" in first_turn.load_skill_payload("review")["content"]
    context.bind_skill_manager(manager, tmp_path)
    assert context.skill_manager is first_turn
    assert len(root_lookups) == 2

    _skill(tmp_path, "review", "review", "Version two")
    _skill(tmp_path, "new", "new", "New installation")
    other_root = tmp_path / "new-search-root"
    _skill(other_root, "external", "external", "New search root")
    roots.append(("plugin", other_root))
    context.bind_skill_manager(manager, tmp_path, refresh=True)
    assert context.skill_manager is not first_turn
    assert "Version two" in context.skill_manager.load_skill_payload("review")["content"]
    assert context.skill_manager.load_skill_payload("new")
    assert context.skill_manager.load_skill_payload("external")
    assert "Version one" in first_turn.load_skill_payload("review")["content"]
    assert len(root_lookups) == 3

    manager.discover()
    assert len(root_lookups) == 4


def test_case_insensitive_skill_collision_requires_exact_path(tmp_path, monkeypatch):
    first = _skill(tmp_path, "a", "Review", "First")
    second = _skill(tmp_path, "b", "review", "Second")
    loader = SkillLoader(tmp_path)
    monkeypatch.setattr(loader, "_search_dirs", lambda: [("workspace", tmp_path)])
    manager = SkillManager(loader)
    manager.discover()
    assert manager.detect("$review") == []
    assert manager.get_meta("Review") is None
    assert manager.load_skill_payload("review") is None
    assert "First" in manager.load_skill_payload("Review", first)["content"]
    assert "Second" in manager.load_skill_payload("review", second)["content"]


@pytest.mark.parametrize("change", ["renamed", "disabled", "deleted"])
def test_selected_skill_catalog_change_preserves_turn_and_uses_exact_path(tmp_path, change):
    skill_root = tmp_path / "skills"
    path = skill_root / "workflow" / "SKILL.md"
    path.parent.mkdir(parents=True)
    def write(name="old", invocable=True):
        path.write_text(f"---\nname: {name}\ndescription: Owned workflow\nuser-invocable: {str(invocable).lower()}\n---\nOWNED_SKILL_CONTENT\n", encoding="utf-8")
    write()
    loader = SkillLoader()
    loader._search_dirs = lambda: [("workspace", skill_root)]
    manager = SkillManager(loader)
    manager.discover()
    if change == "deleted": path.unlink()
    else: write("current" if change == "renamed" else "old", change != "disabled")
    manager = manager.snapshot()
    state = AgentState(user_message="Continue the task")
    state.prompt_context["selected_skills"] = [{"name": "old", "path": str(path)}]
    async def run():
        notices = [event async for event in activate_turn_skills(manager, state.user_message, state, permission_context=PermissionContext(), permission_profile=ResolvedSandboxPolicy(SandboxEnforcement.MANAGED, NetworkSandboxPolicy.RESTRICTED))]
        builder = ContextBuilder(skill_manager=manager, token_budget=TokenBudget(active_skills=1000))
        await builder.start_turn(state.user_message, state)
        messages = await builder.build(state)
        return notices, messages
    notices, messages = asyncio.run(run())
    injections = [message.content for message in messages if "<skill>" in message.content]
    if change == "renamed":
        assert state.active_skills == ["current"]
        assert len(injections) == 1 and "<name>current</name>" in injections[0]
        assert "OWNED_SKILL_CONTENT" in injections[0]
    else:
        assert not state.active_skills and not injections
        assert any(event.type == "system_notice" for event in notices)
    assert state.stopped_reason is None
