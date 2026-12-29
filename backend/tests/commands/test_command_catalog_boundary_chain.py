from unittest.mock import AsyncMock, Mock
from types import SimpleNamespace
import asyncio
import threading

import pytest

from backend.commands import catalog, slash_commands
from backend.commands.catalog import _parse_file_command
from backend.commands.registry import CommandRegistry
from backend.commands.slash_commands import _substitute_command_arguments
from backend.feature_flags import load_feature_flags
from backend.tests.protocol.test_user_input_presentation_chain import session_for
from backend.agent.message import UserCommand
from backend.ws.handlers import conversation as conversation_handlers


@pytest.mark.asyncio
async def test_catalog_read_reuses_published_context_but_dispatch_rebinds_current_owner(tmp_path, monkeypatch):
    session, conversation, _ = session_for(tmp_path, monkeypatch)
    runner = SimpleNamespace(active=True, extensions=[object()])
    monkeypatch.setattr(session, "_ensure_lifecycle_runtime", AsyncMock(return_value=runner))
    monkeypatch.setattr(session, "_conversation_tool_registry", lambda *args, **kwargs: session.tool_registry)
    bind = AsyncMock()
    monkeypatch.setattr(session, "_bind_lifecycle_runtime_command_snapshot", bind)
    monkeypatch.setattr(session, "_mark_lifecycle_runtime_host_actions_bound", Mock())
    foreground = threading.get_ident()
    def load(**kwargs):
        assert threading.get_ident() != foreground
        return session.config
    monkeypatch.setattr("backend.ws.agent_runner.load_config", load)
    try:
        assert await session._ensure_extension_commands_for_conversation(conversation.id, bind_command_context=False) is runner
        bind.assert_not_called()
        assert await session._ensure_extension_commands_for_conversation(conversation.id) is runner
        bind.assert_called_once()
        assert bind.call_args.kwargs["conversation"].id == conversation.id
        assert bind.call_args.kwargs["config"] is session.config
        assert session._ensure_lifecycle_runtime.call_args.kwargs["config"] is session.config
    finally:
        await session.session_lifecycle.shutdown(reason="catalog_audit")


@pytest.mark.asyncio
async def test_slow_file_command_scan_yields_and_keeps_the_requested_workspace(tmp_path, monkeypatch):
    monkeypatch.setattr("backend.commands.catalog._file_command_sources", lambda root:
        [(root / ".minicode" / "commands", "project", False)] if root is not None else [])
    from backend.commands.catalog import get_enabled_composer_command_catalog
    from backend.ws.handlers.commands import handle_commands_list

    session, conversation, _ = session_for(tmp_path, monkeypatch)
    directory = tmp_path / "workspace" / ".minicode" / "commands"
    directory.mkdir(parents=True)
    (tmp_path / "workspace" / ".git").mkdir()
    (directory / "owned.md").write_text("Original workspace command", encoding="utf-8")
    entered, release = threading.Event(), threading.Event()
    foreground = threading.get_ident()
    def scan(root, **kwargs):
        assert threading.get_ident() != foreground
        entered.set()
        assert release.wait(5)
        return get_enabled_composer_command_catalog(root, **kwargs)
    monkeypatch.setattr("backend.commands.catalog.get_enabled_composer_command_catalog", scan)
    monkeypatch.setattr(session, "_ensure_extension_commands_for_conversation", AsyncMock())
    session.send_payload = AsyncMock()
    task = asyncio.create_task(handle_commands_list(session, {}))
    try:
        assert await asyncio.to_thread(entered.wait, 3)
        assert not task.done()
        session.active_conversation_id = "new-owner"
        release.set()
        await task
        payload = session.send_payload.call_args.args[0]
        assert payload["conversation_id"] == conversation.id
        command, = [item for item in payload["commands"] if item["name"] == "owned"]
        assert command["template"] == "Original workspace command"
    finally:
        release.set()
        await asyncio.gather(task, return_exceptions=True)
        await session.session_lifecycle.shutdown(reason="catalog-worker")


@pytest.mark.asyncio
async def test_ws_command_uses_its_workspace_and_replay_retains_accepted_template(tmp_path, monkeypatch):
    monkeypatch.setattr("backend.commands.catalog._file_command_sources", lambda root:
        [(root / ".minicode" / "commands", "project", False)] if root is not None else [])
    a, b = tmp_path / "workspace-a", tmp_path / "workspace-b"
    for root, body in ((a, "A owned prompt"), (b, "B foreign prompt")):
        directory = root / ".minicode" / "commands"
        directory.mkdir(parents=True)
        (root / ".git").mkdir()
        (directory / "owned.md").write_text(body, encoding="utf-8")
    monkeypatch.setenv("MINICODE_CONFIG_DIR", str(tmp_path / "config"))
    monkeypatch.setattr("backend.commands.catalog.get_explicit_active_workspace_root", lambda: b)
    session, conversation, _ = session_for(tmp_path, monkeypatch)
    session.conversation_repo.update_workspace_binding(conversation.id, workspace_root=str(a), execution_cwd=str(a))
    monkeypatch.setattr(session, "_ensure_extension_commands_for_conversation", AsyncMock(return_value=None))
    start = AsyncMock()
    monkeypatch.setattr(session, "start_agent_run", start)
    packet = {"content": "/owned", "display_content": "/owned", "conversation_id": conversation.id,
        "client_command_id": "source-command", "user_message_id": "source-user", "assistant_message_id": "source-assistant"}
    try:
        await session.command_dispatcher._handle_command_inner(UserCommand("user_message", dict(packet)))
        assert start.await_args.args[0] == "A owned prompt"
        metadata = start.await_args.kwargs["metadata"]
        assert metadata["submitted_content"] == "/owned"
        session.conversation_repo.commit_turn_admission(conversation.id,
            user_message={"id": "source-user", "role": "user", "content": "A owned prompt",
                "display_content": "/owned", "submitted_content": "/owned", "attachments": []},
            context_snapshot={"turn_admissions": {"source-user": {
                "client_command_id": metadata["client_command_id"],
                "client_queue_key": metadata["_client_queue_key"],
                "assistant_message_id": metadata["assistant_message_id"],
            }}})
        (a / ".minicode" / "commands" / "owned.md").write_text("A changed after admission", encoding="utf-8")
        await session.command_dispatcher._handle_command_inner(UserCommand("user_message", dict(packet)))
        assert start.await_args.args[0] == "A owned prompt"
        assert start.await_args.kwargs["metadata"]["_turn_admission_restored"] is True
    finally:
        await session.session_lifecycle.shutdown(reason="catalog_audit")


@pytest.mark.asyncio
async def test_command_preparation_keeps_context_prefix_and_original_display(tmp_path, monkeypatch):
    monkeypatch.setattr("backend.commands.catalog._file_command_sources", lambda root:
        [(root / ".minicode" / "commands", "project", False)] if root is not None else [])
    root = tmp_path / "command-workspace"
    directory = root / ".minicode" / "commands"
    directory.mkdir(parents=True)
    (root / ".git").mkdir()
    (directory / "owned.md").write_text("Prepared $ARGUMENTS", encoding="utf-8")
    monkeypatch.setenv("MINICODE_CONFIG_DIR", str(tmp_path / "config"))
    session, conversation, _ = session_for(tmp_path, monkeypatch)
    session.conversation_repo.update_workspace_binding(conversation.id, workspace_root=str(root), execution_cwd=str(root))
    monkeypatch.setattr(session, "_ensure_extension_commands_for_conversation", AsyncMock(return_value=None))
    start = AsyncMock()
    monkeypatch.setattr(session, "start_agent_run", start)
    prefix = "<context>file reference</context>\n\nQuoted message (assistant): fixture\n\n"
    command_line = "/owned literal"
    try:
        await session.command_dispatcher._handle_command_inner(UserCommand("user_message", {
            "conversation_id": conversation.id, "content": prefix + command_line,
            "display_content": command_line, "user_message_id": "prefix-user", "assistant_message_id": "prefix-assistant"}))
        assert start.await_args.args[0] == prefix + "Prepared literal"
        assert start.await_args.kwargs["metadata"]["display_content"] == command_line
        assert start.await_args.kwargs["metadata"]["submitted_content"] == prefix + command_line
    finally:
        await session.session_lifecycle.shutdown(reason="catalog_audit")


@pytest.mark.parametrize("body", ["---\ndescription: [unfinished\nbody", "---\n- list\n---\nbody", "---\n42\n---\nbody"])
def test_invalid_command_frontmatter_is_not_an_executable_prompt(tmp_path, body):
    path = tmp_path / "command.md"
    path.write_text(body, encoding="utf-8")
    assert _parse_file_command(path, "project") is None


def test_argument_text_is_literal_in_the_single_template_pass():
    assert _substitute_command_arguments("value=$name; other=$ARGUMENTS[1]", '"$ARGUMENTS[1]" second',
        argument_names=["name"]) == "value=$ARGUMENTS[1]; other=second"
    assert _substitute_command_arguments("first=$0 all=$ARGUMENTS", '"$ARGUMENTS"') == 'first=$ARGUMENTS all="$ARGUMENTS"'


@pytest.mark.parametrize("source,error", [("settings", OSError), ("requirements", ValueError)])
def test_unreadable_feature_policy_cannot_enable_default_capabilities(monkeypatch, source, error):
    if source == "settings":
        monkeypatch.setattr("backend.config._load_effective_settings_json", lambda: (_ for _ in ()).throw(error("unreadable")))
        kwargs = {"managed_requirements": {}}
    else:
        monkeypatch.setattr("backend.config.get_config_requirements", lambda: (_ for _ in ()).throw(error("unreadable")))
        kwargs = {"settings_data": {}}
    with pytest.raises(error, match="unreadable"):
        load_feature_flags(**kwargs)


def _bind_fast_model(session, conversation, tmp_path, monkeypatch, *, tiers=None):
    from dataclasses import replace
    from backend.llm.model_runtime import ModelRuntime

    model_id = "gpt-6-astra"
    runtime = ModelRuntime(settings_snapshot={"llm": {"provider": "openai", "openai": {
        "model": model_id, "available_models": [model_id], "wire_api": "responses",
    }}}, provider_configs={}, models_path=tmp_path / "absent-models.json", cwd=tmp_path)
    definition = runtime.get_model("openai", model_id)
    if tiers is not None:
        definition = replace(definition, extra={**definition.extra, "service_tiers": tiers})
        monkeypatch.setattr(runtime, "get_model", lambda provider, model: definition
            if (provider, model) == ("openai", model_id) else None)
        monkeypatch.setattr(runtime, "get_models", lambda provider: [definition] if provider == "openai" else [])
    session.conversation_repo.update_model_selection(conversation.id, provider="openai", model=model_id)
    session.conversation_repo.update_workspace_binding(conversation.id,
        workspace_root=str(tmp_path / "workspace"), execution_cwd=str(tmp_path / "workspace"))
    session.conversation_runtime._conversation_repo = session.conversation_repo
    monkeypatch.setattr(session, "_model_runtime_for_conversation", lambda _owner: runtime)
    monkeypatch.setattr(session, "_ensure_extension_commands_for_conversation", AsyncMock(return_value=None))
    monkeypatch.setattr(session, "send_llm_state", AsyncMock())
    monkeypatch.setattr(session.session_lifecycle, "send_runtime_capabilities", AsyncMock())
    monkeypatch.setattr(session, "start_agent_run", AsyncMock())
    return runtime


async def _submit_fast(session, conversation_id, *, suffix="", text="/fast"):
    await session.command_dispatcher._handle_command_inner(UserCommand("user_message", {
        "conversation_id": conversation_id, "content": text, "display_content": text,
        "client_command_id": f"fast-client-{conversation_id}{suffix}",
        "user_message_id": f"fast-user{suffix}", "assistant_message_id": f"fast-assistant{suffix}",
    }))


@pytest.mark.asyncio
async def test_hidden_fast_command_toggles_actual_model_catalog_id_in_live_ws(tmp_path, monkeypatch):
    from backend.commands.catalog import get_composer_command_catalog

    session, conversation, _ = session_for(tmp_path, monkeypatch)
    runtime = _bind_fast_model(session, conversation, tmp_path, monkeypatch)
    try:
        assert not any(item["command"] == "fast" for item in get_composer_command_catalog(
            tmp_path / "workspace", resolve_active_workspace=False))
        await _submit_fast(session, conversation.id)
        assert session.conversation_repo.get_conversation_summary(conversation.id).model_selection["service_tier"] == "priority"
        await _submit_fast(session, conversation.id, suffix="-second")
        assert session.conversation_repo.get_conversation_summary(conversation.id).model_selection.get("service_tier", "") == ""
        session.start_agent_run.assert_not_awaited()
    finally:
        runtime.retire()
        await session.session_lifecycle.shutdown(reason="fast-catalog")


@pytest.mark.asyncio
@pytest.mark.parametrize("tier", [
    {"id": "EnterpriseCapacity", "name": "FaSt", "description": "Declared capacity"},
    {"id": "EnterpriseCapacity", "name": "  FaSt\t ", "description": "Declared capacity"},
    {"id": "priority", "description": "Fast capacity without a display name"},
    {"id": "fast", "name": "Reserved capacity", "description": "Catalog Fast ID"},
])
async def test_registered_fast_keeps_custom_tier_id_case_and_rejects_undeclared_id(tmp_path, monkeypatch, tier):
    session, conversation, _ = session_for(tmp_path, monkeypatch)
    runtime = _bind_fast_model(session, conversation, tmp_path, monkeypatch, tiers=[tier])
    try:
        assert session.command_registry.get_slash("/fast") is not None
        await session.command_registry.dispatch_slash(session, "/fast", "", None, scope_id=conversation.id)
        assert session.conversation_repo.get_conversation_summary(conversation.id).model_selection["service_tier"] == tier["id"]
        await session.command_registry.dispatch_slash(session, "/fast", "undeclared-capacity", None, scope_id=conversation.id)
        assert session.conversation_repo.get_conversation_summary(conversation.id).model_selection["service_tier"] == tier["id"]
        await session.command_registry.dispatch_slash(session, "/fast", "", None, scope_id=conversation.id)
        assert session.conversation_repo.get_conversation_summary(conversation.id).model_selection.get("service_tier", "") == ""
    finally:
        runtime.retire()
        await session.session_lifecycle.shutdown(reason="fast-case")


@pytest.mark.asyncio
@pytest.mark.parametrize("unavailable", ["no-tiers", "feature-disabled"])
async def test_hidden_fast_does_not_dispatch_without_current_catalog_capability(tmp_path, monkeypatch, unavailable):
    from dataclasses import replace
    from backend.feature_flags import FeatureFlags

    session, conversation, _ = session_for(tmp_path, monkeypatch)
    runtime = _bind_fast_model(session, conversation, tmp_path, monkeypatch,
        tiers=[] if unavailable == "no-tiers" else None)
    if unavailable == "feature-disabled":
        session.config = replace(session.config, feature_flags=FeatureFlags({"fast_mode": False}))
    try:
        await _submit_fast(session, conversation.id)
        session.start_agent_run.assert_awaited_once()
        assert session.start_agent_run.await_args.args[0] == "/fast"
        assert not session.conversation_repo.get_conversation_summary(conversation.id).model_selection.get("service_tier")
    finally:
        runtime.retire()
        await session.session_lifecycle.shutdown(reason="fast-unavailable")


@pytest.mark.asyncio
async def test_file_fast_command_shadows_hidden_runtime_command(tmp_path, monkeypatch):
    session, conversation, _ = session_for(tmp_path, monkeypatch)
    runtime = _bind_fast_model(session, conversation, tmp_path, monkeypatch)
    commands = tmp_path / "workspace" / ".minicode" / "commands"
    commands.mkdir(parents=True)
    (tmp_path / "workspace" / ".git").mkdir()
    (commands / "fast.md").write_text("A user-owned fast prompt", encoding="utf-8")
    # Desktop does not enable recursive file-command discovery. Exercise the
    # existing catalog ingestion with an explicit source, without enabling it.
    monkeypatch.setattr("backend.commands.catalog._file_command_sources", lambda root:
        [(root / ".minicode" / "commands", "project", False)] if root is not None else [])
    try:
        await _submit_fast(session, conversation.id)
        session.start_agent_run.assert_awaited_once()
        assert session.start_agent_run.await_args.args[0] == "A user-owned fast prompt", session.start_agent_run.await_args.kwargs
        assert not session.conversation_repo.get_conversation_summary(conversation.id).model_selection.get("service_tier")
    finally:
        runtime.retire()
        await session.session_lifecycle.shutdown(reason="fast-shadow")


@pytest.mark.asyncio
async def test_hidden_fast_uses_requested_conversation_running_owner(tmp_path, monkeypatch):
    from backend.ws.manager import WebSocketManager

    owner_root, requester_root = tmp_path / "owner", tmp_path / "requester"
    owner_root.mkdir()
    requester_root.mkdir()
    owner, conversation, _ = session_for(owner_root, monkeypatch)
    owner.session_id = "fast-owner"
    manager = WebSocketManager()
    owner.ws_manager = manager
    monkeypatch.setattr(manager, "running_session_for_conversation", lambda cid: owner if cid == conversation.id else None)
    requester, active, _ = session_for(requester_root, monkeypatch)
    requester.session_id = "fast-requester"
    requester.ws_manager = manager
    runtime = _bind_fast_model(owner, conversation, owner_root, monkeypatch,
        tiers=[{"id": "OwnerCapacity", "name": "Fast", "description": "Owning model"}])
    requester.conversation_repo = owner.conversation_repo
    monkeypatch.setattr(requester, "_ensure_extension_commands_for_conversation", AsyncMock(return_value=None))
    monkeypatch.setattr(requester, "_model_runtime_for_conversation", lambda _owner: pytest.fail("requester model was consulted"))
    monkeypatch.setattr(requester, "start_agent_run", AsyncMock())
    monkeypatch.setattr(requester, "send_llm_state", AsyncMock())
    monkeypatch.setattr(requester.session_lifecycle, "send_runtime_capabilities", AsyncMock())
    apply = AsyncMock(wraps=owner.set_service_tier)
    monkeypatch.setattr(owner, "set_service_tier", apply)
    try:
        await _submit_fast(requester, conversation.id)
        apply.assert_awaited_once_with("OwnerCapacity", conversation_id=conversation.id)
        assert requester.active_conversation_id == active.id
        assert owner.conversation_repo.get_conversation_summary(conversation.id).model_selection["service_tier"] == "OwnerCapacity"
        assert getattr(requester, "_service_tier_override", "") == ""
        requester.start_agent_run.assert_not_awaited()
    finally:
        runtime.retire()
        admission = manager.execution_contexts.admission_for(asyncio.current_task())
        if admission is not None:
            manager.execution_contexts.finish_admission(admission)
        await manager.shutdown(reason="fast-owner-test")
        await requester.session_lifecycle.shutdown(reason="fast-requester")
        await owner.session_lifecycle.shutdown(reason="fast-owner")


@pytest.mark.asyncio
@pytest.mark.parametrize("selection", ["", "EnterpriseCapacity"])
async def test_fast_owner_selection_survives_reconnect_and_next_provider_request(tmp_path, monkeypatch, selection):
    from dataclasses import replace
    import json
    import httpx
    from backend.config_layers import ConfigLayer, ConfigLayerSource, ConfigLayerStack
    from backend.conversations.repository import ConversationRepository
    from backend.llm.model_request_policy import resolve_model_request_policy
    from backend.llm.openai_adapter import OpenAIAdapter

    first_root, next_root = tmp_path / "first", tmp_path / "reconnect"
    first_root.mkdir()
    next_root.mkdir()
    first, conversation, _ = session_for(first_root, monkeypatch)
    tiers = [{"id": "priority", "name": "Fast", "description": "Fast capacity"},
        {"id": "EnterpriseCapacity", "name": "Capacity", "description": "Declared capacity"}]
    first_runtime = _bind_fast_model(first, conversation, first_root, monkeypatch, tiers=tiers)
    await first.set_service_tier(selection, conversation_id=conversation.id)
    await first.session_lifecycle.shutdown(reason="fast-before-reconnect")
    first_runtime.retire()
    restored = ConversationRepository(first_root / "conversations").get_conversation_summary(conversation.id)
    assert "service_tier" in restored.model_selection
    assert restored.model_selection["service_tier"] == selection

    session, _, _ = session_for(next_root, monkeypatch)
    session.conversation_repo = ConversationRepository(first_root / "conversations")
    session.active_conversation_id = conversation.id
    runtime = _bind_fast_model(session, conversation, next_root, monkeypatch, tiers=tiers)
    session.config = replace(session.config,
        llm=replace(session.config.llm, provider="openai", model="gpt-6-astra", wire_api="responses", base_url="https://example.test/v1"),
        config_layer_stack=ConfigLayerStack((ConfigLayer(ConfigLayerSource("user", file="global-settings.json"),
            {"service_tier": "priority"}),)))
    session.provider = "openai"
    session.selected_model = "gpt-6-astra"
    session.available_models = ["gpt-6-astra"]
    monkeypatch.setattr(session, "_resolve_llm_provider", lambda *_args, **_kwargs: "openai")
    monkeypatch.setattr(session, "_resolve_available_models", lambda *_args, **_kwargs: ["gpt-6-astra"])
    monkeypatch.setattr("backend.ws.agent_runner.load_config", lambda **_kwargs: session.config)
    requests = []
    async def respond(request):
        requests.append(json.loads(request.content))
        event = {"type": "response.completed", "response": {"id": "fast-provider-fixture", "status": "completed",
            "model": "gpt-6-astra", "output": [{"type": "message", "id": "answer", "role": "assistant", "status": "completed",
                "content": [{"type": "output_text", "text": "Done", "annotations": []}]}]}}
        return httpx.Response(200, headers={"content-type": "text/event-stream"},
            content=("data: " + json.dumps(event) + "\n\ndata: [DONE]\n\n").encode(), request=request)
    async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
        adapter = OpenAIAdapter(session.config.llm, http_client=client)
        session.llm = adapter
        adapter.apply_model_request_policy(resolve_model_request_policy(session.config, model="gpt-6-astra",
            definition=runtime.get_model("openai", "gpt-6-astra"), root_service_tier="priority"))
        assert adapter.current_service_tier() == "priority"
        monkeypatch.setattr("backend.ws.agent_runner._get_or_create_session_llm", lambda *_args, **_kwargs: adapter)
        try:
            assert not hasattr(session, "_service_tier_override")
            assert session._llm_selection_payload(config_snapshot=session.config)["service_tier"] == selection
            await asyncio.wait_for(session._run_agent("A restored owner request", conversation_id=conversation.id,
                metadata={"user_message_id": "restored-fast-user", "assistant_message_id": "restored-fast-assistant"}), 20)
            assert requests
            assert requests[-1].get("service_tier") == (selection or None)
            stored = ConversationRepository(first_root / "conversations").get_conversation(conversation.id)
            assert any(row.get("role") == "assistant" and row.get("content") == "Done" for row in stored.transcript)
            assert session.conversation_runtime.hydration_error is None
        finally:
            await adapter.aclose()
            runtime.retire()
            await session.session_lifecycle.shutdown(reason="fast-restored-request")


@pytest.mark.asyncio
async def test_slash_archive_does_not_announce_success_after_real_handler_refuses(monkeypatch):
    from backend.tasks import scheduler as scheduler_module
    outcomes = []
    async def emit(command, message, **kwargs): outcomes.append((command, message, kwargs))
    ws = SimpleNamespace(active_conversation_id="conv", ws_manager=None, cleanup_tasks=set(), command_registry=CommandRegistry(), emit_command_result=emit,
                         conversation_repo=SimpleNamespace(get_conversation_summary=lambda _: SimpleNamespace(id="conv")))
    ws.command_registry.register("conversation.archive", lambda payload: conversation_handlers.handle_conversation_archive(ws, payload))
    monkeypatch.setattr(scheduler_module, "scheduler_for_archive", lambda _: None)
    monkeypatch.setattr(conversation_handlers, "_stop_conversation_run", AsyncMock(return_value=False))
    await slash_commands._handle_archive(ws, "", None)
    assert len(outcomes) == 1 and outcomes[0][2]["level"] == "error"
    memory = next(entry for entry in catalog._COMPOSER_COMMAND_CATALOG if entry["command"] == "memory")
    assert slash_commands._normalize_memory_mode(memory["template"].split()[1]) == "enabled"
    assert "args" not in next(entry for entry in catalog._COMPOSER_COMMAND_CATALOG if entry["command"] == "new")
