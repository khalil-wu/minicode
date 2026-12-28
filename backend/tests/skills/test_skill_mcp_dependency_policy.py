from __future__ import annotations

import asyncio
from contextlib import aclosing
import json
from pathlib import Path

import pytest

from backend.agent.skill_activation import activate_turn_skills
from backend.agent.context import ContextBuilder
from backend.agent.conversation_query_guard import conversation_query_guards
from backend.agent.environment_selection import EnvironmentManagerLease
from backend.agent.loop import AgentLoopSessionContext
from backend.agent.model_execution import ModelExecutionSnapshot
from backend.agent.query_engine import AgentSession, QueryEngine, QuerySubmission
from backend.agent.runtime import AgentRuntime
from backend.agent.run_context import RunContext
from backend.agent.state import AgentState
from backend.artifact.store import ArtifactStore
from backend.config import AppConfig, AgentSettings, LLMSettings, PermissionSettings, TokenBudget
from backend.conversations.repository import ConversationRepository
from backend.environments.manager import EnvironmentManager
from backend.llm.base import LLMAdapter, StreamEvent, StreamEventType
from backend.mcp.client import MCPServerCapabilities
from backend.mcp.manager import MCPServerManager, ServerStatus
from backend.permissions.checker import PermissionChecker
from backend.permissions.context import PermissionContext
from backend.sandbox.policy import NetworkSandboxPolicy, ResolvedSandboxPolicy, SandboxEnforcement
from backend.services import mcp_service
from backend.skills.loader import SkillLoader
from backend.skills.manager import SkillManager
from backend.tools.registry import ToolRegistry
from backend.workspace.executor_local import LocalExecutionEnvironmentBackend


def _skill_manager(tmp_path: Path, monkeypatch, *, use_workspace_discovery: bool = False) -> SkillManager:
    skill_root = tmp_path / ".minicode" / "skills" if use_workspace_discovery else tmp_path / "skills"
    source = skill_root / "read-docs" / "SKILL.md"
    source.parent.mkdir(parents=True)
    source.write_text("---\nname: read-docs\ndescription: Read documentation.\n---\nUse the docs server.\n", encoding="utf-8")
    metadata = source.parent / "agents" / "openai.yaml"
    metadata.parent.mkdir()
    metadata.write_text(
        "dependencies:\n  tools:\n    - type: mcp\n      value: docs\n"
        "      transport: streamable_http\n      url: https://docs.example.test/mcp\n",
        encoding="utf-8",
    )
    loader = SkillLoader(tmp_path)
    if not use_workspace_discovery:
        monkeypatch.setattr(loader, "_search_dirs", lambda: [("workspace", skill_root)])
    return SkillManager(loader)


class _McpManager:
    def __init__(self):
        self.allowed = True
        self.connected = False
        self.admitted = []
        self.registry_version = 0
        self.catalog_captures = 0

    async def capture_tool_catalogs(self):
        self.catalog_captures += 1

    def get_server_instructions(self):
        return {}

    def has_enabled_servers(self):
        return self.connected

    def get_client(self, _name):
        return object() if self.connected else None

    def get_server_config(self, _name):
        return None

    def allows_user_server_install(self, config):
        self.admitted.append(config.name)
        return self.allowed


@pytest.mark.parametrize(
    "approval,mode,enforcement,full_write,handlers,expect_prompt,expect_install",
    [
        ("never", "confirm", SandboxEnforcement.DISABLED, False, True, False, True),
        ("never", "confirm", SandboxEnforcement.EXTERNAL, False, True, False, True),
        ("never", "confirm", SandboxEnforcement.MANAGED, True, True, False, True),
        ("never", "bypass", SandboxEnforcement.MANAGED, False, True, False, False),
        ("never", "confirm", SandboxEnforcement.DISABLED, False, False, False, True),
        ("on-request", "auto", SandboxEnforcement.DISABLED, False, True, True, True),
        ("on-request", "bypass", SandboxEnforcement.MANAGED, True, True, True, True),
    ],
)
def test_skill_dependency_install_uses_actual_approval_and_sandbox_profile(
    tmp_path, monkeypatch, approval, mode, enforcement, full_write, handlers, expect_prompt, expect_install,
):
    skills = _skill_manager(tmp_path, monkeypatch)
    manager = _McpManager()
    state = AgentState(user_message="$read-docs", workspace_root=tmp_path)
    published, installed, prompted = [], [], set()

    async def publish(event):
        published.append(event)

    async def answer(request_id):
        assert published[0].data["tool_call_id"] == request_id
        return {"answers": {"skill_mcp_dependency_install": {"answers": ["Install"]}}}

    async def install(actual_manager, candidates):
        assert actual_manager is manager
        installed.extend(candidates)
        manager.connected = True
        return ["docs"]

    monkeypatch.setattr(mcp_service, "install_skill_mcp_servers", install)

    async def run():
        return [event async for event in activate_turn_skills(
            skills, state.user_message, state, manager,
            answer if handlers else None, publish if handlers else None,
            permission_context=PermissionContext(mode=mode, approval_policy=approval),
            permission_profile=ResolvedSandboxPolicy(enforcement, NetworkSandboxPolicy.RESTRICTED, full_disk_write=full_write),
            prompted_dependencies=prompted,
         originator="Codex fixture")]

    events = asyncio.run(run())
    assert bool(published) is expect_prompt
    assert bool(installed) is expect_install
    assert manager.admitted == ["docs"]
    assert prompted == ({"mcp__streamable_http__https://docs.example.test/mcp"} if expect_prompt else set())
    assert state.active_skills == ["read-docs"]
    if expect_install:
        assert installed == [{"name": "docs", "transport": "http", "url": "https://docs.example.test/mcp", "auto_start": True}]
        assert events == []
    else:
        assert [event.type for event in events] == ["system_notice"]
        assert "MCP dependency unavailable: docs" in state.prompt_context["skill_injections"][0]["content"]


@pytest.mark.parametrize("approval", ["never", "on-request"])
def test_managed_denied_dependency_is_neither_prompted_nor_installed(tmp_path, monkeypatch, approval):
    skills = _skill_manager(tmp_path, monkeypatch)
    manager = _McpManager()
    manager.allowed = False
    state = AgentState(user_message="$read-docs", workspace_root=tmp_path)

    async def unexpected(*_args):
        raise AssertionError("A managed-denied candidate must not prompt or install")

    monkeypatch.setattr(mcp_service, "install_skill_mcp_servers", unexpected)

    async def run():
        return [event async for event in activate_turn_skills(
            skills, state.user_message, state, manager, unexpected, unexpected,
            permission_context=PermissionContext(approval_policy=approval),
            permission_profile=ResolvedSandboxPolicy(SandboxEnforcement.DISABLED, NetworkSandboxPolicy.ENABLED),
         originator="Codex fixture")]

    events = asyncio.run(run())
    assert manager.admitted == ["docs"]
    assert len(events) == 1 and "not connected: docs" in events[0].data["content"]


@pytest.mark.parametrize("answers", [{}, {"skill_mcp_dependency_install": {"answers": ["Continue anyway"]}}])
def test_skill_dependency_skip_keeps_missing_dependency_visible(tmp_path, monkeypatch, answers):
    skills = _skill_manager(tmp_path, monkeypatch)
    manager = _McpManager()
    state = AgentState(user_message="$read-docs", workspace_root=tmp_path)
    published = []

    async def publish(event):
        published.append(event)

    async def answer(_request_id):
        return {"answers": answers}

    async def unexpected(*_args):
        raise AssertionError("Skip must not install a dependency")

    monkeypatch.setattr(mcp_service, "install_skill_mcp_servers", unexpected)

    async def run():
        return [event async for event in activate_turn_skills(
            skills, state.user_message, state, manager, answer, publish,
            permission_context=PermissionContext(),
            permission_profile=ResolvedSandboxPolicy(SandboxEnforcement.DISABLED, NetworkSandboxPolicy.ENABLED),
         originator="Codex fixture")]

    events = asyncio.run(run())
    assert len(published) == 1
    assert len(events) == 1 and "not connected: docs" in events[0].data["content"]
    assert "MCP dependency unavailable: docs" in state.prompt_context["skill_injections"][0]["content"]


@pytest.mark.parametrize("policy_changes_while_waiting", [False, True])
def test_skill_dependency_real_config_install_and_post_answer_policy_check(
    tmp_path, monkeypatch, policy_changes_while_waiting,
):
    skills = _skill_manager(tmp_path, monkeypatch)
    config_path = tmp_path / "config" / ".mcp.json"
    config_path.parent.mkdir()
    initial = {"servers": {"existing": {"transport": "stdio", "command": "python", "auto_start": False}}}
    config_path.write_text(json.dumps(initial), encoding="utf-8")
    original_content = config_path.read_bytes()
    real_read = mcp_service.config_file_mod.read_mcp_config
    monkeypatch.setattr(mcp_service.config_file_mod, "read_mcp_config", lambda: real_read(config_path))
    monkeypatch.setattr(mcp_service, "MCP_CONFIG_FILE", config_path)
    hooks = []

    async def config_hook(**kwargs):
        hooks.append(kwargs)

    real_install = mcp_service.install_skill_mcp_servers

    async def install(manager, candidates):
        return await real_install(manager, candidates, config_change_hook=config_hook)

    monkeypatch.setattr(mcp_service, "install_skill_mcp_servers", install)

    class FileManager(_McpManager):
        def __init__(self):
            super().__init__()
            self.reloaded = []

        async def reload_config(self):
            self.reloaded.append(json.loads(real_read(config_path)["content"]))

    manager = FileManager()
    state = AgentState(user_message="$read-docs", workspace_root=tmp_path)
    published = []

    async def publish(event):
        published.append(event)

    async def answer(_request_id):
        assert published[0].type == "request_user_input"
        manager.allowed = not policy_changes_while_waiting
        return {"answers": {"skill_mcp_dependency_install": {"answers": ["Install"]}}}

    async def run():
        return [event async for event in activate_turn_skills(
            skills, state.user_message, state, manager,
            answer if policy_changes_while_waiting else None, publish if policy_changes_while_waiting else None,
            permission_context=PermissionContext(approval_policy="on-request" if policy_changes_while_waiting else "never"),
            permission_profile=ResolvedSandboxPolicy(SandboxEnforcement.DISABLED, NetworkSandboxPolicy.ENABLED),
         originator="Codex fixture")]

    events = asyncio.run(run())
    assert manager.admitted == ["docs", "docs"]
    assert "MCP dependency unavailable: docs" in state.prompt_context["skill_injections"][0]["content"]
    if policy_changes_while_waiting:
        assert config_path.read_bytes() == original_content
        assert manager.reloaded == hooks == []
        assert len(events) == 2 and "blocked by managed policy" in events[0].data["content"]
        assert list(config_path.parent.glob("*.bak")) == []
    else:
        saved = json.loads(real_read(config_path)["content"])
        assert set(saved["servers"]) == {"existing", "docs"}
        assert saved["servers"]["existing"]["command"] == "python"
        assert saved["servers"]["docs"]["url"] == "https://docs.example.test/mcp"
        assert manager.reloaded == [saved]
        assert hooks == [{"source": "mcp", "file_path": str(config_path)}]
        assert len(list(config_path.parent.glob("*.bak"))) == 1
        assert published == []
        assert len(events) == 1 and "not connected: docs" in events[0].data["content"]


@pytest.mark.parametrize("session_source,expect_install", [("sdk", False), ("desktop", True)])
def test_agent_loop_preserves_originator_and_desktop_dependency_install_entry(tmp_path, monkeypatch, session_source, expect_install):
    skills = _skill_manager(tmp_path, monkeypatch, use_workspace_discovery=True)
    config_path = tmp_path / "mcp.json"
    config_path.write_text('{"servers": {}}', encoding="utf-8")
    manager = MCPServerManager(config_path=config_path, workspace_root=tmp_path)
    repository = ConversationRepository(tmp_path / "conversations")
    conversation = repository.create_conversation(conversation_id="skill-policy-conversation", workspace_root=str(tmp_path))
    owner = RunContext(session_source=session_source, mcp_manager=manager, conversation_repository=repository)
    installed, messages_seen, receiving_managers, admissions, catalog_captures = [], [], [], [], []
    policy_check = MCPServerManager.allows_user_server_install

    def record_admission(actual_manager, config):
        allowed = policy_check(actual_manager, config)
        admissions.append((actual_manager, config.name, allowed))
        return allowed

    monkeypatch.setattr(MCPServerManager, "allows_user_server_install", record_admission)
    capture_catalogs = MCPServerManager.capture_tool_catalogs

    async def record_catalog_capture(actual_manager):
        catalog_captures.append(actual_manager)
        await capture_catalogs(actual_manager)

    monkeypatch.setattr(MCPServerManager, "capture_tool_catalogs", record_catalog_capture)

    class InstalledClient:
        connected = True
        instructions = ""
        server_capabilities = MCPServerCapabilities()

        def pending_requests(self):
            return ()

        async def close(self):
            self.connected = False
            return True

    async def install(actual_manager, candidates):
        assert actual_manager is owner.mcp_manager
        assert actual_manager.source_manager is manager
        for candidate in candidates:
            config = mcp_service._manual_config_from_payload(candidate)
            await actual_manager.register_config(config)
            state = actual_manager._servers[config.name]
            state.client = InstalledClient()
            state.status = ServerStatus.CONNECTED
            await actual_manager._notify_status(config.name, ServerStatus.CONNECTED)
        installed.extend(candidates)
        return [candidate["name"] for candidate in candidates]

    monkeypatch.setattr(mcp_service, "install_skill_mcp_servers", install)

    class CapturingLLM(LLMAdapter):
        async def stream_chat(self, messages, tools=None, metadata=None):
            receiving_managers.append(owner.mcp_manager)
            assert isinstance(owner.mcp_manager, MCPServerManager)
            assert owner.mcp_manager is not manager and owner.mcp_manager.source_manager is manager
            assert bool(installed) is expect_install
            messages_seen.extend(messages)
            yield StreamEvent(type=StreamEventType.TEXT_CHUNK, content="Skill instructions are loaded.", phase="final_answer")
            yield StreamEvent(type=StreamEventType.DONE, finish_reason="stop")

        async def simple_chat(self, messages, *, max_tokens=None):
            return "ok"

    async def run():
        environment_lease = EnvironmentManagerLease.own(EnvironmentManager(tmp_path / "environments",
            local_backend=LocalExecutionEnvironmentBackend()))
        owner.environment_manager = environment_lease.manager
        owner.environment_manager_lease = environment_lease
        runtime = AgentRuntime(metrics_file=tmp_path / "runtime/metrics.jsonl", swarm_store_dir=tmp_path / "runtime/swarm",
            enable_lease_heartbeat=False)
        owner.agent_runtime = runtime
        settings, budget = AgentSettings(max_iterations=1), TokenBudget()
        model = CapturingLLM()
        config = AppConfig(llm=LLMSettings(api_key="fixture"), agent=settings, token_budget=budget)
        owner.model_execution = ModelExecutionSnapshot.capture(config, model)
        builder = ContextBuilder(llm=model, skill_manager=skills, conversation_id=conversation.id, workspace_root=tmp_path)
        session = AgentSession(llm=model, tool_registry=ToolRegistry(),
            artifact_store=ArtifactStore(storage_dir=tmp_path / "artifacts"), owns_artifact_store=True,
            permission_checker=PermissionChecker(settings=PermissionSettings(), workspace_root=tmp_path),
            agent_settings=settings, token_budget=budget, context_builder=builder)
        guards = conversation_query_guards()
        claim = guards.try_start(conversation.id, owner_id=f"skill-policy:{session_source}", owner=owner)
        assert claim is not None
        try:
            async with aclosing(QueryEngine().submit(QuerySubmission(
                user_message="$read-docs", session=session,
                runtime=AgentLoopSessionContext(skill_manager=skills, workspace_root=tmp_path,
                    session_id="skill-policy-session", permission_context=PermissionContext(mode="bypass", approval_policy="never"),
                    metadata={"conversation_id": conversation.id, "assistant_message_id": "skill-policy-answer"},
                    run_context=owner),
            ))) as stream:
                return [event async for event in stream]
        finally:
            try:
                await session.aclose()
            finally:
                guards.end(claim)
                await environment_lease.aclose()
                runtime.close(release_lease=True)

    events = asyncio.run(run())
    assert bool(installed) is expect_install
    assert len(receiving_managers) == 1
    assert admissions == ([(receiving_managers[0], "docs", True)] if expect_install else [])
    assert any(event.type == "done" and event.data.get("status") == "completed" for event in events)
    assert catalog_captures == receiving_managers
    assert not any(event.type == "request_user_input" for event in events)
    assert any("Use the docs server." in str(message.content) for message in messages_seen)
    assert any("MCP dependency unavailable" in str(message.content) for message in messages_seen) is not expect_install
