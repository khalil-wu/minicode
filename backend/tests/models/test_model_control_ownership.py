from __future__ import annotations

import asyncio
from dataclasses import replace
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from backend.agent.run_context import RunContext
from backend.agent.context import ContextBuilder
from backend.conversations.repository import ConversationRepository
from backend.services.model_command_service import is_conversation_effort_command
from backend.tests.models.test_model_execution_ownership import setup, execute
from backend.llm.base import ToolCallEvent
from backend.ws.command_handlers import SessionCommandHandlersMixin
from backend.ws.handlers.model import handle_llm_config_set, handle_model_command
from backend.ws.manager import WebSocketManager
from backend.ws.run_manager import SessionRunManager


@pytest.fixture(autouse=True)
def isolated_state(tmp_path, monkeypatch):
    monkeypatch.setenv("MINICODE_STATE_ROOT", str(tmp_path / "state"))


class ControlHost(SessionCommandHandlersMixin):
    def __init__(self, fixture, repo, tmp_path, active_id):
        self.session_id = ""
        self.ws_manager = None
        self.conversation_repo = repo
        self.active_conversation_id = active_id
        self.config = fixture.config
        self.llm = fixture.model
        self.context_builder = ContextBuilder(llm=fixture.model, token_budget=fixture.config.token_budget)
        self.provider = "custom"
        self.selected_model = "model-a"
        self.available_models = ["model-a", "model-b"]
        self.models_source = "configured"
        self._model_override_active = False
        self._provider_override_active = False
        self._last_llm_state_payload = None
        self._resolve_llm_provider = lambda *_: "custom"
        self._resolve_available_models = lambda *_: self.available_models
        self._resolve_models_source = lambda *_: "configured"
        self.catalog = fixture.owner.model_execution.model_runtime
        self._model_runtime_for_conversation = lambda _: self.catalog
        self.session_lifecycle = SimpleNamespace(
            is_shutting_down=False,
            workspace_root_for_conversation=lambda *_: tmp_path,
            schedule_task_runtime_update=Mock(), send_runtime_capabilities=AsyncMock(),
        )
        self.send_payload = AsyncMock(return_value=True)
        self.send_event = AsyncMock()
        self.emit_command_result = AsyncMock()
        self._report_model_catalog_error = AsyncMock()
        self.run_manager = SessionRunManager(self)
        self.run_manager.watch_conversation_notifications = Mock()


def controls(fixture, tmp_path, monkeypatch):
    repo = ConversationRepository(tmp_path / "conversations")
    for identity in ("conv_model_control", "conv_other_control"):
        repo.create_conversation(conversation_id=identity, workspace_root=str(tmp_path),
            model_selection={"provider": "custom", "model": "model-a", "reasoning_effort": "low"})
    catalog = fixture.owner.model_execution.model_runtime
    catalog.refresh = Mock()
    catalog.get_registered_provider_config = lambda _: None
    catalog.provider_payload = lambda provider, model="model-a": {
        "wire_api": "chat", "provider_id": provider, "reasoning_effort_levels": ["low", "high"],
        "configured_reasoning_effort": "low",
        "models_source": "configured",
        "context_window": catalog.get_model(provider, model).context_window,
    }
    monkeypatch.setattr("backend.config.load_config", lambda **_: fixture.config)
    host = ControlHost(fixture, repo, tmp_path, "conv_model_control")
    host.run_manager.register(conversation_id="conv_model_control", task=asyncio.current_task(),
        task_id="model-run", cancel_event=asyncio.Event(), active_conversation_id="conv_model_control", run_context=fixture.owner)
    return host, repo


@pytest.mark.asyncio
async def test_hidden_owner_model_selection_resolves_one_scoped_config_per_command(tmp_path, monkeypatch):
    fixture = setup(tmp_path, monkeypatch, None)
    host, repo = controls(fixture, tmp_path, monkeypatch)
    load = Mock(return_value=fixture.config)
    monkeypatch.setattr("backend.config.load_config", load)
    try:
        assert await host.set_selected_model("model-b", manual_override=True,
            conversation_id="conv_other_control", reasoning_effort="high")
        load.assert_called_once_with(cwd=tmp_path, resolve_credentials=False)
        assert repo.get_conversation_summary("conv_other_control").model_selection == {
            "provider": "custom", "model": "model-b", "reasoning_effort": "high", "selection_mode": "model"}
        assert host.selected_model == "model-a"
        assert fixture.owner.model_execution.model == "model-a"
        assert await host.set_selected_model("model-a", manual_override=True,
            conversation_id="conv_other_control", reasoning_effort="low")
        assert load.call_count == 2
        assert host.catalog.refresh.call_count == 2
    finally:
        await host.run_manager.shutdown_notification_wakes()
        fixture.runtime.close(release_lease=True)


@pytest.mark.asyncio
async def test_footer_saves_next_turn_model_and_effort_without_changing_the_running_turn(tmp_path, monkeypatch):
    fixture, host, repo = None, None, None
    requests = 0

    async def behavior(model, messages):
        nonlocal requests
        requests += 1
        if requests == 1:
            await handle_model_command(host, {"model": "model-b", "conversation_id": "conv_model_control"})
        elif requests == 2:
            await handle_llm_config_set(host, {"provider": "unrelated-default", "reasoning_effort": "high",
                "source": "frontend.footer", "conversation_id": "conv_model_control"})
        if requests <= 3:
            return ToolCallEvent(id=f"inspect-{requests}", name="inspect_model", arguments={})
        return None

    fixture = setup(tmp_path, monkeypatch, behavior)
    host, repo = controls(fixture, tmp_path, monkeypatch)
    global_update = AsyncMock(side_effect=AssertionError("Task effort must not change global provider settings"))
    monkeypatch.setattr("backend.services.llm_config_service.apply_llm_config_update", global_update)
    try:
        await execute(fixture, tmp_path, conversation_id="conv_model_control")
        assert fixture.inspector.observations == [
            ("model-a", "model-a", "low", 96000),
            ("model-a", "model-a", "low", 96000),
            ("model-a", "model-a", "low", 96000),
        ]
        assert repo.get_conversation_summary("conv_model_control").model_selection == {"provider": "custom", "model": "model-b", "reasoning_effort": "high", "selection_mode": "model"}
        assert repo.get_conversation_summary("conv_other_control").model_selection["reasoning_effort"] == "low"
        assert fixture.config.llm.reasoning_effort == "low"
        assert all(call.args[0]["conversation_id"] == "conv_model_control" for call in host.send_payload.call_args_list)
        global_update.assert_not_called()
    finally:
        await host.run_manager.shutdown_notification_wakes()


@pytest.mark.asyncio
async def test_other_window_targets_running_owner_without_changing_visible_task(tmp_path, monkeypatch):
    fixture, executing, requesting = None, None, None
    requests = 0

    async def behavior(model, messages):
        nonlocal requests
        requests += 1
        if requests == 1:
            await handle_model_command(requesting, {"model": "model-b", "conversation_id": "conv_model_control"})
            return ToolCallEvent(id="old-model-call", name="inspect_model", arguments={})
        assert model.model_id() == "model-a"
        return None

    fixture = setup(tmp_path, monkeypatch, behavior)
    executing, repo = controls(fixture, tmp_path, monkeypatch)
    executing.active_conversation_id = "conv_other_control"
    requesting = ControlHost(fixture, repo, tmp_path, "conv_other_control")
    manager = WebSocketManager()
    manager._sessions = {"executing": executing, "requesting": requesting}
    executing.ws_manager = requesting.ws_manager = manager
    try:
        await execute(fixture, tmp_path, conversation_id="conv_model_control")
        assert executing.selected_model == requesting.selected_model == "model-a"
        assert repo.get_conversation_summary("conv_model_control").model_selection["model"] == "model-b"
        assert repo.get_conversation_summary("conv_other_control").model_selection["model"] == "model-a"
        projection = requesting.send_payload.call_args.args[0]
        assert projection["conversation_id"] == "conv_model_control"
        assert projection["current_model"] == "model-b"
        assert requesting.active_conversation_id == "conv_other_control"
        assert requesting.config.llm.model == fixture.config.llm.model
        requesting.session_lifecycle.send_runtime_capabilities.assert_not_awaited()
        assert fixture.owner.model_execution.llm is fixture.model
    finally:
        await executing.run_manager.shutdown_notification_wakes()
        await requesting.run_manager.shutdown_notification_wakes()


@pytest.mark.asyncio
async def test_run_cleanup_cannot_remove_newer_model_owner(tmp_path, monkeypatch):
    fixture = setup(tmp_path, monkeypatch, None)
    host, _ = controls(fixture, tmp_path, monkeypatch)
    old_task = asyncio.current_task()
    newer_task = asyncio.create_task(asyncio.sleep(30))
    cancel = asyncio.Event()
    newer = RunContext()
    # Simulate the completed old task's late cleanup after a replacement run
    # has already been registered by the manager.
    host.run_manager.run_tasks.pop("conv_model_control")
    host.run_manager.register(conversation_id="conv_model_control", task=newer_task,
        task_id="newer", cancel_event=cancel, active_conversation_id="conv_model_control", run_context=newer)
    try:
        host.run_manager.cleanup(conversation_id="conv_model_control", task=old_task, task_id="model-run", cancel_event=asyncio.Event())
        assert host.run_manager.running_task_for("conv_model_control") is newer_task
        assert host.run_manager.context_for("conv_model_control") is newer
        assert newer.model_execution is None
        host.run_manager.cleanup(conversation_id="conv_model_control", task=newer_task, task_id="newer", cancel_event=cancel)
        assert host.run_manager.running_task_for("conv_model_control") is None
    finally:
        newer_task.cancel()
        await asyncio.gather(newer_task, return_exceptions=True)
        await host.run_manager.shutdown_notification_wakes()
        fixture.runtime.close(release_lease=True)


def test_task_effort_and_provider_configuration_use_different_lock_scopes():
    assert is_conversation_effort_command({"source": "frontend.footer", "reasoning_effort": "high"}, "task")
    assert not is_conversation_effort_command({"source": "settings.provider.save", "reasoning_effort": "high"}, "task")
    assert not is_conversation_effort_command({"source": "frontend.footer", "reasoning_effort": "high"}, None)


@pytest.mark.asyncio
async def test_effort_edit_uses_selected_capabilities_without_refreshing_auth(tmp_path, monkeypatch):
    fixture = setup(tmp_path, monkeypatch, AsyncMock(return_value=None))
    host, repo = controls(fixture, tmp_path, monkeypatch)
    oauth = AsyncMock()
    auth = AsyncMock()
    monkeypatch.setattr(host.catalog, "refresh_oauth_credentials", oauth)
    monkeypatch.setattr(host.catalog, "refresh_provider_auth", auth)
    try:
        await handle_llm_config_set(host, {"source": "frontend.footer", "reasoning_effort": "high",
                                         "conversation_id": "conv_model_control"})
        assert repo.get_conversation("conv_model_control").model_selection["reasoning_effort"] == "high"
        oauth.assert_not_awaited()
        auth.assert_not_awaited()
        await host.set_selected_model("model-b", manual_override=True)
        oauth.assert_not_awaited()
        auth.assert_not_awaited()
    finally:
        await host.run_manager.shutdown_notification_wakes()
        fixture.runtime.close(release_lease=True)


@pytest.mark.asyncio
@pytest.mark.parametrize("owner_id", ["conv_model_control", "conv_other_control"])
async def test_idle_model_and_effort_changes_persist_without_auth_or_adapter_work(tmp_path, monkeypatch, owner_id):
    fixture = setup(tmp_path, monkeypatch, AsyncMock(return_value=None))
    host, repo = controls(fixture, tmp_path, monkeypatch)
    host.run_manager.cleanup(conversation_id="conv_model_control", task=asyncio.current_task(),
        task_id="model-run", cancel_event=host.run_manager.cancel_events["conv_model_control"])
    loads = Mock(return_value=fixture.config)
    monkeypatch.setattr("backend.config.load_config", loads)
    oauth = AsyncMock(side_effect=AssertionError("An idle selection must not refresh OAuth"))
    auth = AsyncMock(side_effect=AssertionError("An idle selection must not execute provider auth"))
    monkeypatch.setattr(host.catalog, "refresh_oauth_credentials", oauth)
    monkeypatch.setattr(host.catalog, "refresh_provider_auth", auth)
    build = Mock(side_effect=AssertionError("An idle selection must not bind an adapter"))
    monkeypatch.setattr("backend.llm.model_registry.create_session_llm", build)
    try:
        assert await host.set_selected_model("model-b", manual_override=True, conversation_id=owner_id)
        assert await host.set_selected_model("", manual_override=True, conversation_id=owner_id, reasoning_effort="high")
        assert repo.get_conversation_summary(owner_id).model_selection == {
            "provider": "custom", "model": "model-b", "reasoning_effort": "high", "selection_mode": "model"}
        assert repo.get_conversation_summary("conv_other_control" if owner_id == "conv_model_control" else "conv_model_control").model_selection == {
            "provider": "custom", "model": "model-a", "reasoning_effort": "low"}
        assert host.selected_model == ("model-b" if owner_id == host.active_conversation_id else "model-a")
        assert host.llm is host.context_builder._llm is fixture.model
        assert fixture.model.current_reasoning_effort() == "low"
        assert all(call.kwargs["resolve_credentials"] is False for call in loads.call_args_list)
        assert loads.call_count > 0
        oauth.assert_not_awaited()
        auth.assert_not_awaited()
        build.assert_not_called()
        with pytest.raises(ValueError, match="not supported"):
            await host.set_selected_model("", manual_override=True, conversation_id=owner_id, reasoning_effort="ultra")
        assert repo.get_conversation_summary(owner_id).model_selection["reasoning_effort"] == "high"
    finally:
        await host.run_manager.shutdown_notification_wakes()
        fixture.runtime.close(release_lease=True)


@pytest.mark.asyncio
async def test_rejected_model_selection_does_not_acknowledge_effort_as_applied():
    session = SimpleNamespace(ws_manager=None, active_conversation_id="conv_model_control",
        set_selected_model=AsyncMock(return_value=False), emit_command_result=AsyncMock())
    await handle_llm_config_set(session, {"source": "frontend.footer", "reasoning_effort": "high"})
    session.emit_command_result.assert_not_called()


@pytest.mark.asyncio
async def test_setting_hidden_draft_model_does_not_publish_foreground_capabilities():
    lifecycle = SimpleNamespace(send_runtime_capabilities=AsyncMock())
    session = SimpleNamespace(ws_manager=None, active_conversation_id="foreground", session_lifecycle=lifecycle,
        restore_default_model_selection=AsyncMock(return_value=True), send_llm_state=AsyncMock(),
        conversation_repo=SimpleNamespace(get_conversation_summary=Mock(return_value=SimpleNamespace(id="new-draft"))),
        emit_command_result=AsyncMock())
    await handle_model_command(session, {"selection_mode": "default", "conversation_id": "new-draft"})
    session.restore_default_model_selection.assert_awaited_once_with("new-draft")
    session.send_llm_state.assert_awaited_once_with(force=True, conversation_id="new-draft")
    lifecycle.send_runtime_capabilities.assert_not_awaited()
    session.emit_command_result.assert_awaited_once_with("model.set", "", level="success",
        data={"conversation_id": "new-draft", "selection_mode": "default"})

    session.active_conversation_id = "new-draft"
    session.send_llm_state.reset_mock()
    await handle_model_command(session, {"selection_mode": "default", "conversation_id": "new-draft"})
    session.send_llm_state.assert_awaited_once_with(force=True)
    lifecycle.send_runtime_capabilities.assert_awaited_once_with(source="llm.model.set", include_catalogs=False)


@pytest.mark.asyncio
@pytest.mark.parametrize("previous,default,expected", [("low", "high", "low"), ("medium", "low", "low")])
async def test_model_switch_uses_supported_effort_or_the_new_model_default_and_reset_restores_pair(tmp_path, monkeypatch, previous, default, expected):
    fixture = setup(tmp_path, monkeypatch, None)
    host, repo = controls(fixture, tmp_path, monkeypatch)
    host.run_manager.cleanup(conversation_id="conv_model_control", task=asyncio.current_task(),
        task_id="model-run", cancel_event=host.run_manager.cancel_events["conv_model_control"])
    original = host.catalog.get_model
    def definition(provider, model):
        value = original(provider, model)
        return replace(value, default_reasoning_effort=default) if model == "model-b" else replace(value, reasoning_effort_levels=("low", "medium", "high"))
    monkeypatch.setattr(host.catalog, "get_model", definition)
    repo.update_model_selection("conv_model_control", provider="custom", model="model-a", reasoning_effort=previous)
    try:
        await handle_model_command(host, {"model": "model-b", "conversation_id": "conv_model_control"})
        selected = repo.get_conversation_summary("conv_model_control").model_selection
        assert selected == {"provider": "custom", "model": "model-b", "reasoning_effort": expected, "selection_mode": "model"}
        host.emit_command_result.assert_awaited_with("model.set", "", level="success", data={"conversation_id": "conv_model_control", "selection_mode": "model"})
        await handle_model_command(host, {"selection_mode": "default", "conversation_id": "conv_model_control"})
        restored = {"provider": "custom", "model": "model-a", "reasoning_effort": "low", "selection_mode": "default"}
        assert repo.get_conversation("conv_model_control").model_selection == restored
        assert host.selected_model == "model-a" and host.config.llm.reasoning_effort == "low"
        assert fixture.config.llm.model == "model-a" and fixture.config.llm.reasoning_effort == "low"
        assert repo.get_conversation_summary("conv_other_control").model_selection == {"provider": "custom", "model": "model-a", "reasoning_effort": "low"}
        projection = host.send_payload.call_args.args[0]
        assert projection["default_model_selection"] == {"provider": "custom", "model": "model-a", "reasoning_effort": "low", "conversation_id": "conv_model_control", "working_directory": str(tmp_path)}
        assert projection["model_selection_mode"] == "default"
        assert next(option for option in projection["available_model_options"] if option["model"] == "model-b")["default_reasoning_effort"] == default
    finally:
        await host.run_manager.shutdown_notification_wakes()
        fixture.runtime.close(release_lease=True)
