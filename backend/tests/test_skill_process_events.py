from types import SimpleNamespace
from unittest.mock import AsyncMock
from backend.permissions.context import PermissionContext, ToolExecutionContext
import asyncio
import os
import pytest
from pathlib import Path

from backend.agent.control_tools import ControlToolRouter
from backend.agent.context import ContextBuilder
from backend.agent.nested_tool_events import NestedToolEvents
from backend.agent.run_context import RunContext
from backend.sandbox.policy import ResolvedSandboxPolicy, SandboxEnforcement, NetworkSandboxPolicy
from backend.agent.skill_activation import activate_turn_skills, implicit_skill_for_tool
from backend.agent.state import AgentState
from backend.agent.tool_batch_execution import _finalize_tool_result
from backend.llm.base import ToolCallEvent
from backend.tools.base import ToolResult
from backend.tools.registry import ToolRegistry
from backend.skills.loader import SkillFull, SkillMeta
from backend.skills.manager import SkillManager


class _Loader:
    def __init__(self, skills: list[SkillFull]) -> None:
        self.skills = list(skills)

    def discover(self):
        return [skill.meta for skill in self.skills]

    def list_skill_names(self):
        return list(dict.fromkeys(skill.meta.name for skill in self.skills))

    def get_metas(self, name: str):
        return [skill.meta for skill in self.skills if skill.meta.name == name]

    def get_unambiguous_meta(self, name: str):
        matches = self.get_metas(name)
        return matches[0] if len(matches) == 1 else None

    def get_meta_by_path(self, path):
        if not path:
            return None
        target = Path(path).resolve()
        return next((skill.meta for skill in self.skills if skill.meta.source_path.resolve() == target), None)

    def load_full(self, name: str, path=None):
        meta = self.get_meta_by_path(path) if path else self.get_unambiguous_meta(name)
        return next((skill for skill in self.skills if skill.meta is meta), None)

    def get_all_layer1(self):
        return "\n".join(skill.meta.to_layer1_summary() for skill in self.skills)

    def list_metas(self):
        return [skill.meta for skill in self.skills]

    def get_invocation_meta(self, name: str):
        matches = self.get_metas(name)
        return matches[0] if len(matches) == 1 else None


def _manager(tmp_path: Path) -> tuple[SkillManager, Path]:
    skill_path = tmp_path / "skills" / "frontend-dev" / "SKILL.md"
    skill = SkillFull(
        SkillMeta(
            name="frontend-dev",
            description="Frontend workflow",
            source_path=skill_path,
            source_level="workspace",
        ),
        "Use React patterns.",
        "---\nname: frontend-dev\ndescription: Frontend workflow\n---\nUse React patterns.",
    )
    return SkillManager(_Loader([skill])), skill_path


def test_explicit_skill_selection_stages_turn_owned_payload_without_lifecycle_events(tmp_path) -> None:
    manager, skill_path = _manager(tmp_path)
    state = AgentState(user_message="Use the selected workflow")
    state.prompt_context["selected_skills"] = [
        {"name": "frontend-dev", "path": str(skill_path)},
    ]

    async def run() -> list:
        return [event async for event in activate_turn_skills(manager, state.user_message, state, permission_context=PermissionContext(), permission_profile=ResolvedSandboxPolicy(SandboxEnforcement.MANAGED, NetworkSandboxPolicy.RESTRICTED), originator="Codex fixture")]

    events = asyncio.run(run())

    assert events == []
    assert state.active_skills == ["frontend-dev"]
    assert state.prompt_context["skill_injections"] == [{
        "name": "frontend-dev",
        "path": str(skill_path),
        "source_level": "workspace",
        "description": "Frontend workflow",
        "mcp_dependencies": [],
        "mcp_dependency_specs": [],
        "content": "---\nname: frontend-dev\ndescription: Frontend workflow\n---\nUse React patterns.",
        "token_estimate": len("Use React patterns.") // 4,
    }]


def test_plain_words_do_not_activate_a_skill(tmp_path) -> None:
    manager, _ = _manager(tmp_path)
    state = AgentState(user_message="Use React patterns for this page")

    async def run() -> list:
        return [event async for event in activate_turn_skills(manager, state.user_message, state, permission_context=PermissionContext(), permission_profile=ResolvedSandboxPolicy(SandboxEnforcement.MANAGED, NetworkSandboxPolicy.RESTRICTED), originator="Codex fixture")]

    assert asyncio.run(run()) == []
    assert "skill_injections" not in state.prompt_context
    assert state.active_skills == []


def test_skill_activation_reports_missing_mcp_dependency_to_user_and_model(tmp_path) -> None:
    manager, skill_path = _manager(tmp_path)
    manager._loader.skills[0].meta.mcp_dependencies = ["docs"]
    state = AgentState(user_message="Use $frontend-dev")

    class _McpManager:
        def allows_user_server_install(self, _config): return True
        def get_server_config(self, _name): return None
        def get_client(self, name: str):
            assert name == "docs"
            return None

    async def run() -> list:
        return [event async for event in activate_turn_skills(manager, state.user_message, state, _McpManager(), permission_context=PermissionContext(), permission_profile=ResolvedSandboxPolicy(SandboxEnforcement.MANAGED, NetworkSandboxPolicy.RESTRICTED), originator="Codex fixture")]

    events = asyncio.run(run())
    assert [event.type for event in events] == ["system_notice"]
    assert "docs" in events[0].data["content"]
    assert "MCP dependency unavailable: docs" in state.prompt_context["skill_injections"][0]["content"]
    assert state.prompt_context["skill_injections"][0]["path"] == str(skill_path)


def test_explicit_skill_installs_approved_mcp_dependency_before_injection(tmp_path, monkeypatch) -> None:
    from backend.services import mcp_service

    manager, _ = _manager(tmp_path)
    manager._loader.skills[0].meta.mcp_dependencies = ["docs"]
    manager._loader.skills[0].meta.mcp_dependency_specs = [{
        "value": "docs", "transport": "streamable_http", "url": "https://docs.example.test/mcp",
    }]
    state = AgentState(user_message="Use $frontend-dev")
    connected: set[str] = set()
    published = []
    installed = []

    class _McpManager:
        def allows_user_server_install(self, _config): return True
        def get_client(self, name):
            return object() if name in connected else None

        def get_server_config(self, name):
            return None

    async def publish(event):
        published.append(event)

    async def answer(request_id):
        assert published[0].data["tool_call_id"] == request_id
        return {"answers": {"skill_mcp_dependency_install": {"answers": ["Install"]}}}

    async def install(_mcp_manager, candidates):
        installed.extend(candidates)
        connected.update(candidate["name"] for candidate in candidates)
        return list(connected)

    monkeypatch.setattr(mcp_service, "install_skill_mcp_servers", install)

    async def run():
        return [event async for event in activate_turn_skills(
            manager, state.user_message, state, _McpManager(), answer, publish,
            permission_context=PermissionContext(),
            permission_profile=ResolvedSandboxPolicy(SandboxEnforcement.MANAGED, NetworkSandboxPolicy.RESTRICTED),
         originator="Codex fixture")]

    assert asyncio.run(run()) == []
    assert published[0].type == "request_user_input"
    question = published[0].data["questions"][0]
    assert question["id"] == "skill_mcp_dependency_install"
    assert [option["label"] for option in question["options"]] == ["Install", "Continue anyway"]
    assert question["isOther"] is False and published[0].data["isBlocking"] is True
    assert installed == [{"name": "docs", "transport": "http", "url": "https://docs.example.test/mcp", "auto_start": True}]
    assert "MCP dependency unavailable" not in state.prompt_context["skill_injections"][0]["content"]


def test_skill_install_prompt_is_delivered_before_waiting_for_answer(tmp_path, monkeypatch) -> None:
    from backend.services import mcp_service

    manager, _ = _manager(tmp_path)
    manager._loader.skills[0].meta.mcp_dependencies = ["docs"]
    manager._loader.skills[0].meta.mcp_dependency_specs = [{
        "value": "docs", "url": "https://docs.example.test/mcp",
    }]
    state = AgentState(user_message="Use $frontend-dev")
    connected = False

    class _McpManager:
        def allows_user_server_install(self, _config): return True
        def get_client(self, _name):
            return object() if connected else None

        def get_server_config(self, _name):
            return None

    class _Journal:
        async def record_event_async(self, _event):
            pass

    async def install(_manager, _candidates):
        nonlocal connected
        connected = True
        return ["docs"]

    monkeypatch.setattr(mcp_service, "install_skill_mcp_servers", install)

    async def run():
        nested = NestedToolEvents(_Journal(), run_context=RunContext())
        answered = asyncio.Event()

        async def approve(_request_id):
            await answered.wait()
            return {"answers": {"skill_mcp_dependency_install": {"answers": ["Install"]}}}

        async def producer():
            async for event in activate_turn_skills(
                manager, state.user_message, state, _McpManager(), approve, nested.publish,
                permission_context=PermissionContext(),
                permission_profile=ResolvedSandboxPolicy(SandboxEnforcement.MANAGED, NetworkSandboxPolicy.RESTRICTED),
             originator="Codex fixture"):
                yield event

        seen = []
        async for event in nested.stream(producer()):
            seen.append(event.type)
            if event.type == "request_user_input":
                answered.set()
        return seen

    assert asyncio.run(asyncio.wait_for(run(), 10)) == ["request_user_input"]
    assert connected is True


def test_reading_skill_file_tracks_implicit_use_and_dependency(tmp_path) -> None:
    manager, skill_path = _manager(tmp_path)
    manager._loader.skills[0].meta.mcp_dependencies = ["docs"]
    skill_path.parent.mkdir(parents=True)
    skill_path.write_text("Use React patterns.", encoding="utf-8")
    state = AgentState(user_message="Inspect the skill", workspace_root=tmp_path)
    context = ToolExecutionContext(
        permission=PermissionContext(mode="bypass"),
        workspace_root=tmp_path,
        run_context=RunContext(skill_manager=manager),
    )
    call = ToolCallEvent(id="read-skill", name="read_file", arguments={"file_path": str(skill_path)})

    async def run() -> list:
        return [event async for event in _finalize_tool_result(
            call, ToolResult("Use React patterns."), ctx=ContextBuilder(), state=state,
            tool_ctx=context, iteration_id="iter:1", turn_id="turn:1", tool_registry=ToolRegistry(),
        )]

    events = asyncio.run(run())
    assert state.active_skills == ["frontend-dev"]
    assert any(event.type == "system_notice" and "docs" in event.data["content"] for event in events)
    assert "MCP dependency unavailable" in events[-1].data["summary"]


@pytest.mark.parametrize("tool_name", ["run_command", "exec_command"])
def test_shell_read_and_skill_script_are_implicit_skill_use(tmp_path, tool_name) -> None:
    manager, skill_path = _manager(tmp_path)
    script = skill_path.parent / "scripts" / "inspect.py"
    script.parent.mkdir(parents=True)
    script.write_text("print('ok')", encoding="utf-8")

    read_command = (
        'Get-Content -LiteralPath "SKILL.md"'
        if os.name == "nt" else 'cat "SKILL.md"'
    )
    command_key = "cmd" if tool_name == "exec_command" else "command"
    cwd_key = "workdir" if tool_name == "exec_command" else "cwd"
    read = implicit_skill_for_tool(
        manager, tool_name, {command_key: read_command, cwd_key: str(skill_path.parent)}, tmp_path,
    )
    run = implicit_skill_for_tool(
        manager, tool_name, {command_key: 'python "scripts/inspect.py"', cwd_key: str(skill_path.parent)}, tmp_path,
    )

    assert read is not None and read.name == "frontend-dev"
    assert run is not None and run.name == "frontend-dev"




def test_skill_mcp_skip_is_remembered_by_transport_identity_for_the_live_context(tmp_path):
    manager, _ = _manager(tmp_path)
    manager._loader.skills[0].meta.mcp_dependencies = ["docs"]
    manager._loader.skills[0].meta.mcp_dependency_specs = [{"value": "docs", "url": "https://docs.example.test/mcp"}]
    owner = ContextBuilder()
    published = []
    class McpManager:
        def allows_user_server_install(self, _config): return True
        def get_client(self, _name): return None
        def get_server_config(self, _name): return None
    async def publish(event): published.append(event)
    async def skip(_request_id): return {"answers": {}}
    async def activate():
        state = AgentState(user_message="$frontend-dev")
        return [event async for event in activate_turn_skills(manager, state.user_message, state,
            McpManager(), skip, publish, prompted_dependencies=owner.prompted_mcp_dependencies, permission_context=PermissionContext(), permission_profile=ResolvedSandboxPolicy(SandboxEnforcement.MANAGED, NetworkSandboxPolicy.RESTRICTED), originator="Codex fixture")]
    asyncio.run(activate())
    asyncio.run(activate())
    assert len(published) == 1
    assert owner.prompted_mcp_dependencies == {"mcp__streamable_http__https://docs.example.test/mcp"}
    manager._loader.skills[0].meta.mcp_dependency_specs[0]["url"] = "https://docs2.example.test/mcp"
    asyncio.run(activate())
    assert len(published) == 2
