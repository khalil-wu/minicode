from __future__ import annotations

import asyncio
from types import SimpleNamespace

import backend.sdk as sdk_module
import pytest
from backend.agent.message import AgentEvent
from backend.agent.state import AgentState
from backend.artifact.store import ArtifactStore
from backend.config import (
    AgentSettings,
    AppConfig,
    LLMSettings,
    PermissionSettings,
    TokenBudget,
    get_available_models,
    get_llm_provider,
    get_models_source,
)
from backend.config_layers import ConfigLayer, ConfigLayerSource, ConfigLayerStack
from backend.feature_flags import FeatureFlags
from backend.llm.anthropic_adapter import AnthropicAdapter
from backend.llm.base import LLMAdapter
from backend.services import tool_registry_factory
from backend.services.llm_adapter_factory import build_provider_adapter
from backend.services.tool_registry_factory import build_tool_registry
from backend.tools.registry import ToolRegistry
from backend.ws.command_handlers import SessionCommandHandlersMixin


async def _collect(stream):
    return [event async for event in stream]


def _config(**updates) -> AppConfig:
    values = {"llm": LLMSettings(api_key="")}
    values.update(updates)
    return AppConfig(**values)


class UncalledAdapter(LLMAdapter):
    async def simple_chat(self, messages, **kwargs):
        raise AssertionError("Composition checks do not sample a model")

    async def stream_chat(self, messages, tools=None, metadata=None):
        raise AssertionError("Composition checks do not sample a model")
        yield


def test_builtin_anthropic_provider_uses_messages_transport(monkeypatch) -> None:
    monkeypatch.setattr(
        "backend.services.llm_adapter_factory.get_anthropic_settings",
        lambda _settings_snapshot=None: {
            "api_key": "test-key",
            "base_url": "https://api.anthropic.com/v1",
            "model": "claude-opus-5",
            "small_fast_model": "claude-haiku-4-5",
            "max_tokens": 8_000,
            "thinking_budget": 0,
            "proxy_mode": "direct",
            "context_window": 200_000,
            "context_window_source": "provider",
            "context_window_verified": True,
            "max_context_window": 200_000,
            "max_context_window_source": "provider",
            "max_context_window_verified": True,
            "default_headers": (),
            "auth_header": False,
        },
    )

    adapter = build_provider_adapter("anthropic")

    assert isinstance(adapter, AnthropicAdapter)
    assert adapter._provider_id == "anthropic"
    assert adapter._proxy_mode == "direct"
    assert adapter._context_window == 200_000
    assert adapter._messages_url() == "https://api.anthropic.com/v1/messages"


@pytest.mark.parametrize("version", ["v1", "v2"])
def test_tool_registry_freezes_workspace_and_config_snapshot(monkeypatch, tmp_path, version) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    foreign_cwd = tmp_path / "foreign"
    foreign_cwd.mkdir()
    config = _config(
        permissions=PermissionSettings(auto_allow=["read_file"]),
        agent=AgentSettings(max_iterations=17),
        token_budget=TokenBudget(total=91_000),
        feature_flags=FeatureFlags({"multi_agent_v2": version == "v2"}),
    )
    monkeypatch.chdir(foreign_cwd)

    registry = build_tool_registry(
        ArtifactStore(storage_dir=tmp_path / "artifacts"),
        workspace_root=workspace,
        config=config,
    )

    spawn_tool = registry.get_tool("spawn_agent" if version == "v2" else "multi_agent_v1__spawn_agent")
    task_tool = spawn_tool.task_tool
    assert task_tool._resolve_permission_checker()._workspace_root == workspace.resolve()
    assert task_tool._resolve_agent_settings() is config.agent
    assert task_tool._resolve_token_budget() is config.token_budget
    assert task_tool._schema_workspace_root == workspace.resolve()
    legacy_registry = build_tool_registry(
        ArtifactStore(storage_dir=tmp_path / "legacy-artifacts"),
        workspace_root=workspace, config=config, include_legacy_tools=True,
    )
    assert legacy_registry.get_tool("fuzzy_search").workspace_root == workspace.resolve()
    assert legacy_registry.get_tool("git_status")._workspace_root == workspace.resolve()
    assert legacy_registry.get_tool("preview_server")._workspace_root == str(workspace.resolve())


@pytest.mark.parametrize("version", ["v1", "v2"])
def test_tool_registry_loads_config_once_for_the_composed_workspace(monkeypatch, tmp_path, version) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    config = _config(feature_flags=FeatureFlags({"multi_agent_v2": version == "v2"}))
    loaded: list[object] = []

    def load_snapshot(*, cwd=None):
        loaded.append(cwd)
        return config

    monkeypatch.setattr(tool_registry_factory, "load_config", load_snapshot)

    registry = build_tool_registry(
        ArtifactStore(storage_dir=tmp_path / "artifacts"),
        workspace_root=workspace,
    )
    spawn_tool = registry.get_tool("spawn_agent" if version == "v2" else "multi_agent_v1__spawn_agent")
    task_tool = spawn_tool.task_tool
    task_tool._resolve_permission_checker()
    task_tool._resolve_agent_settings()
    task_tool._resolve_token_budget()

    assert loaded == [workspace.resolve()]


def test_sdk_query_composes_conversation_workspace_and_config(monkeypatch, tmp_path) -> None:
    captured: dict[str, object] = {}
    config = _config()

    def build_registry(artifact_store, **kwargs):
        captured["artifact_store"] = artifact_store
        captured["registry_kwargs"] = kwargs
        return ToolRegistry()

    class CapturingQueryEngine:
        async def submit(self, submission):
            captured["submission"] = submission
            yield AgentEvent.done()

    monkeypatch.setattr(
        "backend.services.tool_registry_factory.build_tool_registry",
        build_registry,
    )
    monkeypatch.setattr(sdk_module, "QueryEngine", CapturingQueryEngine)

    events = asyncio.run(
        _collect(
            sdk_module.query(
                "hello",
                llm=UncalledAdapter(),
                config=config,
                workspace_root=tmp_path,
                metadata={"source": "sdk", "conversation_id": "conv-sdk"},
            )
        )
    )

    assert events[-1].type == "done"
    registry_kwargs = captured["registry_kwargs"]
    assert registry_kwargs["workspace_root"] == tmp_path.resolve()
    assert registry_kwargs["config"] is config
    submission = captured["submission"]
    assert submission.state.conversation_id == "conv-sdk"
    assert submission.state.workspace_root == tmp_path.resolve()
    assert submission.runtime.workspace_root == tmp_path.resolve()
    assert submission.runtime.metadata["conversation_id"] == "conv-sdk"
    assert submission.runtime.metadata["workspace_root"] == str(tmp_path.resolve())
    assert submission.session.permission_checker._workspace_root == tmp_path.resolve()


def test_sdk_query_without_metadata_has_declared_conversation_state(monkeypatch, tmp_path) -> None:
    captured: dict[str, object] = {}

    class CapturingQueryEngine:
        async def submit(self, submission):
            captured["state"] = submission.state
            yield AgentEvent.done()

    monkeypatch.setattr(sdk_module, "QueryEngine", CapturingQueryEngine)

    events = asyncio.run(
        _collect(
            sdk_module.query(
                "hello",
                llm=UncalledAdapter(),
                tool_registry=ToolRegistry(),
                config=_config(),
                workspace_root=tmp_path,
            )
        )
    )

    assert events[-1].type == "done"
    assert captured["state"].conversation_id == ""
    assert captured["state"].workspace_root == tmp_path.resolve()


def test_sdk_rejects_state_owner_rebinding(tmp_path) -> None:
    other_workspace = tmp_path / "other"
    other_workspace.mkdir()
    state = AgentState(
        user_message="hello",
        conversation_id="conv-state",
        workspace_root=tmp_path,
    )

    with pytest.raises(ValueError, match="conversation_id conflicts"):
        asyncio.run(
            _collect(
                sdk_module.query(
                    "hello",
                    llm=object(),
                    tool_registry=ToolRegistry(),
                    config=_config(),
                    state=state,
                    metadata={"conversation_id": "conv-other"},
                )
            )
        )

    with pytest.raises(ValueError, match="workspace_root conflicts"):
        asyncio.run(
            _collect(
                sdk_module.query(
                    "hello",
                    llm=object(),
                    tool_registry=ToolRegistry(),
                    config=_config(),
                    state=state,
                    workspace_root=other_workspace,
                )
            )
        )


def test_ws_model_selection_uses_active_conversation_config(monkeypatch, tmp_path) -> None:
    provider_id = "workspace-custom"
    settings_data = {
        "llm": {
            "provider": provider_id,
            "provider_profiles": {
                provider_id: {
                    "provider": "custom",
                    "model": "workspace-model",
                    "available_models": ["workspace-model"],
                    "models_source": "workspace",
                },
            },
        },
    }
    config = _config(
        llm=LLMSettings(
            api_key="",
            provider=provider_id,
            model="workspace-model",
        ),
        config_layer_stack=ConfigLayerStack((ConfigLayer(
            ConfigLayerSource("project", project_config_folder=str(tmp_path / ".minicode")),
            settings_data,
        ),)),
    )
    loaded: list[object] = []

    class Session(SessionCommandHandlersMixin):
        active_conversation_id = "conv-workspace"
        provider = "openai"
        selected_model = "global-model"
        available_models: list[str] = []
        models_source = ""
        _model_override_active = False
        _provider_override_active = False

        def __init__(self) -> None:
            self.session_lifecycle = SimpleNamespace(
                workspace_root_for_conversation=lambda: tmp_path,
            )
            self.conversation_repo = SimpleNamespace(get_conversation_summary=lambda _id: None)

        def _model_runtime_for_conversation(self, _conversation_id):
            return None

        _resolve_llm_provider = staticmethod(get_llm_provider)
        _resolve_available_models = staticmethod(get_available_models)
        _resolve_models_source = staticmethod(get_models_source)

    monkeypatch.setattr(
        "backend.config.load_config",
        lambda *, cwd=None, **_kwargs: loaded.append(cwd) or config,
    )

    session = Session()
    session.refresh_llm_selection(prefer_config=True)

    assert loaded == [tmp_path]
    assert session.config is config
    assert session.provider == provider_id
    assert session.available_models == ["workspace-model"]
    assert session.selected_model == "workspace-model"
    assert session.models_source == "workspace"


@pytest.mark.parametrize("conversation_id", ["", "sdk-conversation-owner"])
def test_sdk_session_keeps_commands_across_turns_and_closes_them(tmp_path, monkeypatch, conversation_id):
    import shlex
    import sys
    from backend.llm.base import LLMAdapter, StreamEvent, StreamEventType, ToolCallEvent
    from backend.permissions.checker import PermissionChecker
    from backend.tools.command_tool import RunCommandTool

    code = "import sys,time; print('SESSION_STARTED', flush=True); sys.stdin.readline(); print('SESSION_PROCESS', flush=True); time.sleep(30)"
    command = ("& '" + sys.executable.replace("'", "''") + "' -u -c '" + code.replace("'", "''") + "'") if sys.platform == "win32" else shlex.quote(sys.executable) + " -u -c " + shlex.quote(code)
    command_ids = []
    session_ids = []
    execute = RunCommandTool.execute
    async def capture(self, args, context=None):
        result = await execute(self, args, context)
        command_ids.append(result.runtime_metadata["command_id"])
        session_ids.append(result.runtime_metadata["unified_exec_output"]["session_id"])
        return result
    monkeypatch.setattr(RunCommandTool, "execute", capture)

    class FixtureLLM(LLMAdapter):
        calls = 0
        async def stream_chat(self, messages, tools=None):
            self.calls += 1
            if self.calls == 1:
                yield StreamEvent(type=StreamEventType.TOOL_CALL, tool_calls=[ToolCallEvent(
                    id="sdk-launch", name="exec_command", arguments={"cmd": command, "tty": True, "yield_time_ms": 0},
                )])
            elif self.calls == 3:
                yield StreamEvent(type=StreamEventType.TOOL_CALL, tool_calls=[ToolCallEvent(
                    id="sdk-monitor", name="write_stdin", arguments={"session_id": session_ids[0], "chars": "continue\n", "yield_time_ms": 250},
                )])
            else:
                yield StreamEvent(type=StreamEventType.TEXT_CHUNK, content="Observed session command.")
            yield StreamEvent(type=StreamEventType.DONE)
        async def simple_chat(self, messages):
            return "Observed."

    async def scenario():
        config = _config(
            agent=AgentSettings(code_mode_only=False),
            permissions=PermissionSettings(require_confirm=[], require_diff_review=[]),
        )
        permission = PermissionChecker(config.permissions, tmp_path).build_context(
            mode="bypass", sandbox_mode="danger-full-access",
        )
        async with sdk_module.SDKSession(
            session_id="sdk-command-owner", llm=FixtureLLM(),
            config=config, workspace_root=tmp_path,
            artifact_store=ArtifactStore(storage_dir=tmp_path / "artifacts"),
            permission_context=permission,
            metadata={"source": "sdk", "conversation_id": conversation_id},
        ) as session:
            started = await _collect(session.query("Start a command."))
            assert any(event.type == "tool_result" and not event.data["is_error"] for event in started), started
            command_id = command_ids[0]
            owner = conversation_id or "sdk-command-owner"
            assert session._commands.get_status(command_id, conversation_id=owner).status == "running"
            events = await _collect(session.query("Continue the existing command."))
            results = [e.data for e in events if e.type == "tool_result"]
            assert any("SESSION_PROCESS" in r["summary"] for r in results), results
            assert len(command_ids) == 1
            assert session._commands.get_status(command_id, conversation_id=owner).status == "running"
        assert not session._commands._processes
        assert session._commands.list_commands(include_completed=True, conversation_id=owner) == []
    asyncio.run(scenario())
