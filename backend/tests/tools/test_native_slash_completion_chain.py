from __future__ import annotations

import asyncio
import subprocess
from types import SimpleNamespace
from unittest.mock import ANY, AsyncMock, Mock

import httpx

import pytest
import pytest_asyncio

from backend.agent.message import AgentEvent, UserCommand
from backend.artifact.store import ArtifactStore
from backend.commands.catalog import get_composer_command_catalog
from backend.commands.slash_commands import (
    _handle_compact, _handle_goal, _handle_permissions, _handle_plan, _handle_skills,
    build_slash_command_handler,
)
from backend.config import AppConfig, LLMSettings, PermissionSettings
from backend.conversations.repository import ConversationRepository
from backend.permissions.checker import PermissionChecker
from backend.tools.registry import ToolRegistry
from backend.ws.handler import WebSocketSession


class Socket:
    def __init__(self):
        self.sent = []

    async def send_json(self, payload):
        self.sent.append(payload)


@pytest_asyncio.fixture
async def native_session(tmp_path, monkeypatch):
    monkeypatch.setenv("MINICODE_ENABLE_NETWORK_MARKETPLACE", "0")
    monkeypatch.setattr("backend.workspace.trust.is_workspace_trusted", lambda _root: True)
    session = WebSocketSession(
        "native-completion", Socket(), SimpleNamespace(), ArtifactStore(storage_dir=tmp_path / "artifacts"),
        ToolRegistry(), PermissionChecker(PermissionSettings()), AppConfig(llm=LLMSettings(api_key="")),
        mcp_manager=None,
    )
    session.session_lifecycle.schedule_task_runtime_update = lambda: None
    session._ensure_extension_commands_for_conversation = AsyncMock()
    session.start_agent_run = AsyncMock()
    monkeypatch.setattr("backend.hooks.runtime.run_session_end_hook", AsyncMock())
    session.command_registry.clear_slash_handlers()
    for name, handler in {"goal": _handle_goal, "permissions": _handle_permissions,
                          "plan": _handle_plan, "skills": _handle_skills, "compact": _handle_compact}.items():
        session.command_registry.register_slash(f"/{name}", handler)
    conversation = session.conversation_repo.create_conversation(permission_mode="confirm")
    session.active_conversation_id = conversation.id
    session.permission_context = session.permission_checker.build_context(mode="confirm")
    yield session
    await session.session_lifecycle.shutdown(reason="native_completion_fixture")


def command(session, content, suffix="one"):
    return UserCommand("user_message", {
        "content": content, "display_content": content, "conversation_id": session.active_conversation_id,
        "client_command_id": f"native-{suffix}", "user_message_id": f"user-{suffix}",
        "assistant_message_id": f"assistant-{suffix}",
    })


async def dispatch(session, request):
    assert await session.command_dispatcher._dispatch_client_command(request, session.connection_generation)
    await session.event_outbox.drain_delivery()
    await session.event_outbox.drain_persistence()
    return [event for event in session.ws.sent if event["type"] == "command.result"
            and event.get("client_command_id") == request.data["client_command_id"]]


def completion(events):
    receipts = [event for event in events if event["command"] == "user_message"]
    assert len(receipts) == 1
    return receipts[0]


@pytest.mark.asyncio
async def test_goal_completion_follows_real_durable_mutation_without_a_model_admission(native_session):
    # Native completion acknowledges the mutation independently of the
    # automatic goal continuation dispatched by the existing turn scheduler.
    native_session.schedule_next_queued_user_message = Mock()
    request = command(native_session, "/goal 原生持久目标 中文🙂")
    owner_workspace = native_session.session_lifecycle.workspace_root_for_conversation()
    owner_workspace_root = str(owner_workspace) if owner_workspace is not None else ""
    events = await dispatch(native_session, request)
    receipt = completion(events)
    assert receipt["data"] == {
        "admitted": False, "native_completion": "completed", "native_completed": True,
        "slash_command": "/goal", "conversation_id": request.data["conversation_id"],
        "client_command_id": request.data["client_command_id"], "workspace_root": owner_workspace_root,
        "user_message_id": request.data["user_message_id"],
        "assistant_message_id": request.data["assistant_message_id"], "command_results": [
            {key: events[0].get(key, "info" if key == "level" else "") for key in ("command", "level", "message")},
        ],
    }
    assert receipt["client_command_id"] == request.data["client_command_id"]
    assert receipt["conversation_id"] == request.data["conversation_id"]
    assert receipt["workspace_root"] == owner_workspace_root
    assert events[0]["command"] == "goal"
    assert events.index(receipt) > events.index(events[0])
    recovered = ConversationRepository(native_session.conversation_repo.storage_root).get_conversation(request.data["conversation_id"])
    assert recovered.goal["text"] == "原生持久目标 中文🙂"
    assert recovered.transcript == []
    goal_input = recovered.context_snapshot["history"][-1]
    assert goal_input["accepted_input"]["kind"] == "user.goal"
    assert not goal_input.get("is_user_input", False)
    retained = recovered.context_snapshot["guardian_evidence"]["retained_context"]["user_messages"][-1]
    assert retained["text"] == goal_input["content"] and retained["complete"]
    assert "原生持久目标 中文🙂" in retained["text"]
    native_session.start_agent_run.assert_not_awaited()
    native_session.schedule_next_queued_user_message.assert_called_with(request.data["conversation_id"])


@pytest.mark.asyncio
@pytest.mark.parametrize("arguments", ["", " ignored arguments"])
async def test_source_init_dispatches_exact_prompt_with_original_display_and_owner(native_session, tmp_path, arguments):
    root = tmp_path / "init-repository"
    root.mkdir()
    original = root / "AGENTS.md"
    original.write_text("Keep the contributor's existing instructions.\n", encoding="utf-8")
    native_session.conversation_repo.update_workspace_binding(native_session.active_conversation_id, workspace_root=str(root))
    native_session.session_lifecycle.workspace_root = root
    entry = next(item for item in get_composer_command_catalog(None, resolve_active_workspace=False) if item["command"] == "init")
    native_session.command_registry.register_slash("/init", build_slash_command_handler(entry))
    request = command(native_session, "/init" + arguments)
    events = await dispatch(native_session, request)
    native_session.start_agent_run.assert_awaited_once()
    call = native_session.start_agent_run.await_args
    assert call.args[0] == entry["template"]
    assert call.kwargs["metadata"]["display_content"] == request.data["display_content"]
    assert call.kwargs["metadata"]["user_message_id"] == request.data["user_message_id"]
    assert call.kwargs["metadata"]["client_command_id"] == request.data["client_command_id"]
    assert original.read_text() == "Keep the contributor's existing instructions.\n"
    assert not (root / ".minicode" / "INSTRUCTIONS.md").exists()
    assert not any(event["command"] in {"init", "user_message"} for event in events)


@pytest.mark.asyncio
@pytest.mark.parametrize("content,level", [("/goal pause", "error"), ("/permissions invalid-mode", "warning")])
async def test_real_handler_refusal_keeps_its_level_without_a_fabricated_model_turn(native_session, content, level):
    events = await dispatch(native_session, command(native_session, content))
    receipt = completion(events)
    assert receipt["level"] == level
    assert receipt["data"]["native_completion"] == "refused"
    assert receipt["data"]["native_completed"] is False
    assert receipt["message"] == events[0]["message"]
    assert native_session.conversation_repo.get_conversation(native_session.active_conversation_id).transcript == []
    native_session.start_agent_run.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("second_level", ["success", "error"])
async def test_skills_waits_for_all_real_handler_steps_and_preserves_an_inner_refusal(native_session, second_level):
    entered, release = asyncio.Event(), asyncio.Event()

    async def marketplace_leaf(_payload):
        entered.set()
        await release.wait()
        await native_session.emit_command_result("skills.marketplace.list", "Fixture marketplace outcome", level=second_level)
        return True

    # Only the marketplace I/O leaf is substituted. The real /skills handler,
    # first skills.list, command registry, event outbox and dispatcher run.
    native_session.command_registry.register("skills.marketplace.list", marketplace_leaf)
    task = asyncio.create_task(dispatch(native_session, command(native_session, "/skills")))
    await asyncio.wait_for(entered.wait(), timeout=5)
    assert any(event.get("command") == "skills.list" for event in native_session.ws.sent)
    assert not any(event.get("command") == "user_message" for event in native_session.ws.sent)
    release.set()
    events = await task
    receipt = completion(events)
    assert [result["command"] for result in receipt["data"]["command_results"]] == [
        "skills.list", "skills.marketplace.list", "skills",
    ]
    assert receipt["data"]["native_completion"] == ("completed" if second_level == "success" else "refused")
    assert receipt["level"] == (events[-2]["level"] if second_level == "success" else "error")
    native_session.start_agent_run.assert_not_awaited()


@pytest.mark.asyncio
async def test_silent_native_extension_reports_unknown_instead_of_inventing_success(native_session):
    async def silent(_session, _arg, _attachments):
        return True, ""

    native_session.command_registry.replace_extension_slash_handlers(
        native_session.active_conversation_id,
        {"/silent-extension": (silent, {
            "name": "silent-extension", "command": "silent-extension", "label": "/silent-extension",
            "description": "Silent fixture extension", "type": "protocol", "source": "extension", "enabled": True,
        })},
    )
    receipt = completion(await dispatch(native_session, command(native_session, "/silent-extension 原参数")))
    assert receipt["data"]["native_completion"] == "unknown"
    assert receipt["data"]["native_completed"] is False
    assert receipt["data"]["command_results"] == []
    assert receipt["level"] == "warning"
    native_session.start_agent_run.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("content", ["/plan inspect the source", "/permissions auto inspect the source", "/review inspect the source"])
async def test_intermediate_native_or_template_result_cannot_complete_a_real_model_input(native_session, content, tmp_path):
    if content.startswith("/review"):
        root = tmp_path / "review-repository"
        root.mkdir()
        subprocess.run(["git", "init", "-b", "main"], cwd=root, check=True, capture_output=True)
        (root / "actual.py").write_text("value = 1\n", encoding="utf-8")
        native_session.conversation_repo.update_workspace_binding(native_session.active_conversation_id, workspace_root=str(root))
        native_session.session_lifecycle.workspace_root = root
        options = await dispatch(native_session, UserCommand.from_ws_message({"type": "review.options", "execution_cwd": str(root),
            "conversation_id": native_session.active_conversation_id, "client_command_id": "review-options"}))
        assert options[-1]["command"] == "review.options"
        assert options[-1]["data"]["gitRoot"] == str(root)
        prepared = await dispatch(native_session, UserCommand.from_ws_message({"type": "review.prepare", "execution_cwd": str(root),
            "conversation_id": native_session.active_conversation_id, "client_command_id": "review-prepare", "mode": "uncommitted"}))
        assert prepared[-1]["command"] == "review.prepare"
        assert prepared[-1]["data"]["scope"]["mode"] == "uncommitted"
        assert "actual.py" in prepared[-1]["data"]["diff"]
    review = next(entry for entry in get_composer_command_catalog(None, resolve_active_workspace=False) if entry["command"] == "review")
    native_session.command_registry.register_slash("/review", build_slash_command_handler(review))
    events = await dispatch(native_session, command(native_session, content))
    assert events
    assert not any(event["command"] == "user_message" for event in events)
    native_session.start_agent_run.assert_awaited_once()
    call = native_session.start_agent_run.await_args
    assert call.kwargs["metadata"]["user_message_id"] == "user-one"
    assert call.kwargs["metadata"]["assistant_message_id"] == "assistant-one"
    assert call.kwargs["metadata"]["client_command_id"] == "native-one"
    assert "inspect the source" in call.args[0]
    if content.startswith("/review"):
        assert call.kwargs["metadata"]["code_review"]["mode"] == "uncommitted"
        assert call.kwargs["metadata"]["code_review"]["cwd"] == str(root)
        assert "Review Guidelines" in call.args[0]
        assert "Review Guidelines" not in call.kwargs["metadata"]["display_content"]
        assert "agent_mode" not in call.kwargs["metadata"]


@pytest.mark.asyncio
async def test_result_capture_excludes_nested_other_commands_and_closed_inherited_scopes(native_session):
    events = native_session.event_outbox
    release = asyncio.Event()
    with events.bind_client_command("captured", "user_message"):
        with events.capture_command_results() as scope:
            await native_session.emit_command_result("first", "actual first result", level="success")
            with events.bind_client_command("other", "settings"):
                await native_session.emit_command_result("other", "other owner", level="error")

            async def detached():
                await release.wait()
                await native_session.emit_command_result("late", "late inherited context", level="error")

            late = asyncio.create_task(detached())
        release.set()
        await late
    assert scope.results == [{"command": "first", "level": "success", "message": "actual first result"}]
    await events.drain_delivery()
    await events.drain_persistence()


async def prepare_native_compaction(session, monkeypatch, http_handler):
    from backend.agent.model_execution import ModelExecutionSnapshot
    from backend.agent.state import AgentState
    from backend.llm.openai_adapter import OpenAIAdapter

    settings = LLMSettings(api_key="native-fixture", provider="openai", model="compact-model",
        wire_api="responses", base_url="https://compact-native.invalid/v1", native_compaction=True)
    client = httpx.AsyncClient(transport=httpx.MockTransport(http_handler))
    adapter = OpenAIAdapter(settings, http_client=client)
    execution = ModelExecutionSnapshot(config=AppConfig(llm=settings), llm=adapter, provider="openai", model="compact-model")
    builder = session.context_builder
    builder.bind_llm(adapter)
    state = AgentState(user_message="Preserve original compact task")
    await builder.start_turn(state.user_message, state)
    builder.append_assistant("Actual prior work")
    session.conversation_repo.save_context_snapshot(session.active_conversation_id, builder.export_snapshot())
    monkeypatch.setattr("backend.ws.handlers.conversation._capture_manual_compaction_model", lambda *_args: (execution, None, []))
    return client


@pytest.mark.asyncio
async def test_direct_compact_slash_uses_bound_agent_and_persists_receipt(native_session, monkeypatch, tmp_path):
    from backend.official_agents.session_store import OfficialSessionStore

    repo = native_session.conversation_repo
    tid = native_session.active_conversation_id
    repo.update_workspace_binding(tid, workspace_root=str(tmp_path))
    native_session.session_lifecycle.workspace_root = tmp_path
    store = OfficialSessionStore(repo)
    store.bind(tid, connection_id="official", provider="antigravity", label="Gemini", model="gemini-4-neon")
    store.update(tid, native_session_id="native-session", reasoning_effort="high")
    service = SimpleNamespace(turn_launch_spec=AsyncMock(return_value={"provider": "antigravity"}),
                              register_session=Mock(return_value=Mock()))
    async def complete(spec, *, session_id, model, on_started):
        await on_started()
        return {"status": "completed", "usage": {}}

    compact = AsyncMock(side_effect=complete)
    monkeypatch.setattr("backend.services.official_agents_service.get_official_agents_service", lambda: service)
    monkeypatch.setattr("backend.official_agents.compaction.compact_official_session", compact)
    monkeypatch.setattr("backend.ws.handlers.conversation._capture_manual_compaction_model",
                        lambda *_: pytest.fail("official slash command must not create an API adapter"))
    events = await dispatch(native_session, command(native_session, "/compact"))
    assert completion(events)["data"]["native_completion"] == "completed"
    assert events[0]["command"] == "context.compact" and events[0]["level"] == "success"
    compact.assert_awaited_once_with(service.turn_launch_spec.return_value,
                                     session_id="native-session", model="gemini-4-neon", on_started=ANY)
    assert compact.await_args.args[0]["reasoning_effort"] == "high"
    cold = ConversationRepository(repo.storage_root)
    saved = cold.get_conversation(tid)
    assert saved.transcript[-1]["blocks"][0]["itemKind"] == "context_compaction"
    assert len(saved.committed_compaction_commands) == 1
    assert OfficialSessionStore(cold).get(tid)["native_session_id"] == "native-session"
    native_session.start_agent_run.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("status", [200, 400])
async def test_real_compact_terminal_result_drives_the_native_slash_completion(native_session, monkeypatch, status):
    entered, release = asyncio.Event(), asyncio.Event()

    async def provider(request):
        assert request.url.path == "/v1/responses/compact"
        entered.set()
        await release.wait()
        if status == 400:
            return httpx.Response(400, json={"error": {"message": "actual compact refusal"}})
        return httpx.Response(200, json={"id": "compact-response", "output": [
            {"type": "compaction", "encrypted_content": "actual-retained-window"}],
            "usage": {"input_tokens": 100, "output_tokens": 10}})

    client = await prepare_native_compaction(native_session, monkeypatch, provider)
    owner = native_session.active_conversation_id
    before = native_session.conversation_repo.get_conversation(owner)
    task = asyncio.create_task(dispatch(native_session, command(native_session, "/compact")))
    try:
        await asyncio.wait_for(entered.wait(), timeout=10)
        await native_session.event_outbox.drain_delivery()
        assert any(event.get("state") == "compacting" for event in native_session.ws.sent)
        assert not any(event.get("command") in {"context.compact", "user_message"} for event in native_session.ws.sent)
        release.set()
        events = await task
        receipt = completion(events)
        assert receipt["data"]["native_completion"] == ("completed" if status == 200 else "refused")
        assert receipt["level"] == ("success" if status == 200 else "error")
        assert receipt["data"]["command_results"] == [{
            "command": "context.compact", "level": events[0]["level"], "message": events[0]["message"],
        }]
        assert events[0]["command"] == "context.compact"
        assert events.index(receipt) > events.index(events[0])
        after = native_session.conversation_repo.get_conversation(owner)
        if status == 200:
            assert after.transcript[:-1] == before.transcript
            compaction = after.transcript[-1]
            assert compaction["role"] == "system" and compaction["content"] == ""
            assert len(compaction["blocks"]) == 1
            block = compaction["blocks"][0]
            assert block["type"] == "process" and block["itemKind"] == "context_compaction"
            assert block["source"] == "manual" and block["status"] == "completed"
            assert block["id"].startswith("context-compaction-")
            completed = next(event for event in native_session.ws.sent if event["type"] == "item.completed" and event["item"]["id"] == block["id"])
            assert completed["conversation_id"] == owner
            assert compaction["id"] == block["id"]
            assert compaction["turn_id"] == completed["turn_id"]
            assert completed["item"]["type"] == "context_compaction" and completed["item"]["status"] == "completed"
            assert block["startedAt"] == completed["item"]["started_at"]
            assert block["finishedAt"] == completed["item"]["finished_at"]
            assert after.compaction_state == "compacted"
            assert events[0]["message"] == ""
        else:
            assert after.transcript == before.transcript
            assert after.context_snapshot == before.context_snapshot
            assert "400 Bad Request" in receipt["message"]
        native_session.start_agent_run.assert_not_awaited()
    finally:
        release.set()
        await task
        await client.aclose()


@pytest.mark.asyncio
async def test_compact_busy_refusal_is_confirmed_without_a_provider_call_or_fake_start(native_session, monkeypatch):
    monkeypatch.setattr("backend.ws.handlers.conversation._conversation_has_active_run", lambda *_args: True)
    before = native_session.conversation_repo.get_conversation(native_session.active_conversation_id)
    capture = AsyncMock()
    monkeypatch.setattr("backend.ws.handlers.conversation._capture_manual_compaction_model", capture)
    receipt = completion(await dispatch(native_session, command(native_session, "/compact")))
    assert receipt["data"]["native_completion"] == "refused"
    assert receipt["level"] == "error"
    assert receipt["data"]["command_results"][0]["command"] == "context.compact"
    assert not any(event["type"] == "conversation.compaction.updated" for event in native_session.ws.sent)
    assert native_session.conversation_repo.get_conversation(before.id).context_snapshot == before.context_snapshot
    capture.assert_not_called()
    native_session.start_agent_run.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("entry", ["direct", "slash"])
async def test_committed_compaction_cold_replay_reuses_result_without_repeat_model_or_rollover(
    tmp_path,
    monkeypatch,
    entry: str,
):
    from copy import deepcopy
    from backend.agent.model_execution import ModelExecutionSnapshot
    from backend.agent.state import AgentState
    from backend.llm.openai_adapter import OpenAIAdapter
    from backend.ws import compaction_coordinator
    from backend.ws.durable_user_queue import DurableUserMessageQueue

    monkeypatch.setenv("MINICODE_ENABLE_NETWORK_MARKETPLACE", "0")
    monkeypatch.setattr("backend.workspace.trust.is_workspace_trusted", lambda _root: True)
    monkeypatch.setattr("backend.hooks.runtime.run_session_end_hook", AsyncMock())

    repo_root = tmp_path / "conversations"
    artifacts_root = tmp_path / "artifacts"
    queue_root = tmp_path / "durable_client_queue"
    queue_root.mkdir(parents=True, exist_ok=True)

    http_calls: list[str] = []
    model_settings = LLMSettings(
        api_key="native-fixture",
        provider="openai",
        model="compact-model",
        wire_api="responses",
        base_url="https://compact-cold-replay.invalid/v1",
        native_compaction=True,
    )

    async def http_handler(request):
        assert request.url.path == "/v1/responses/compact"
        idx = len(http_calls) + 1
        http_calls.append(request.url.path)
        return httpx.Response(
            200,
            json={
                "id": f"compact-response-{idx}",
                "output": [{"type": "compaction", "encrypted_content": f"window-{idx}"}],
                "usage": {"input_tokens": 120, "output_tokens": 15},
            },
        )

    client = httpx.AsyncClient(transport=httpx.MockTransport(http_handler))

    def make_session(session_id: str, shared_repo: ConversationRepository) -> tuple[WebSocketSession, Socket]:
        sock = Socket()
        sess = WebSocketSession(
            session_id,
            sock,
            SimpleNamespace(),
            ArtifactStore(storage_dir=artifacts_root),
            ToolRegistry(),
            PermissionChecker(PermissionSettings()),
            AppConfig(llm=model_settings),
            mcp_manager=None,
        )
        sess.conversation_repo = shared_repo
        sess.conversation_runtime._conversation_repo = shared_repo
        sess.session_lifecycle.schedule_task_runtime_update = lambda: None
        sess._ensure_extension_commands_for_conversation = AsyncMock()
        sess.start_agent_run = AsyncMock()
        sess.command_registry.clear_slash_handlers()
        for name, handler in {
            "goal": _handle_goal,
            "permissions": _handle_permissions,
            "plan": _handle_plan,
            "skills": _handle_skills,
            "compact": _handle_compact,
        }.items():
            sess.command_registry.register_slash(f"/{name}", handler)
        return sess, sock

    repo_warm = ConversationRepository(repo_root)
    warm, _warm_sock = make_session("r38-a-warm", repo_warm)
    warm_queue = DurableUserMessageQueue(session_id="r38-a-warm", root_dir=queue_root)
    warm.run_manager._durable_client_commands = warm_queue

    conv_a = repo_warm.create_conversation(title="Owner A", permission_mode="confirm")
    conv_b = repo_warm.create_conversation(title="Owner B", permission_mode="confirm")
    b_baseline = repo_warm.get_conversation(conv_b.id)

    adapter = OpenAIAdapter(model_settings, http_client=client)
    execution = ModelExecutionSnapshot(
        config=AppConfig(llm=model_settings),
        llm=adapter,
        provider="openai",
        model="compact-model",
    )
    warm.context_builder.bind_llm(adapter)
    st = AgentState(user_message="Preserve R38 constraint", conversation_id=conv_a.id)
    await warm.context_builder.start_turn(st.user_message, st)
    warm.context_builder.append_assistant("R38 effect executed once.")
    repo_warm.save_context_snapshot(conv_a.id, warm.context_builder.export_snapshot())
    warm.active_conversation_id = conv_a.id
    warm.permission_context = warm.permission_checker.build_context(mode="confirm")

    monkeypatch.setattr(
        "backend.ws.handlers.conversation._capture_manual_compaction_model",
        lambda *_args: (execution, None, []),
    )

    cmd_id = "R38_COMPACT-cmd"
    if entry == "direct":
        compact_cmd = UserCommand("context.compact", {
            "conversation_id": conv_a.id,
            "focus": "Keep R38 constraints",
            "client_command_id": cmd_id,
        })
    else:
        compact_cmd = UserCommand("user_message", {
            "content": "/compact Keep R38 constraints",
            "display_content": "/compact Keep R38 constraints",
            "conversation_id": conv_a.id,
            "client_command_id": cmd_id,
            "user_message_id": "u-r38-compact",
            "assistant_message_id": "a-r38-compact",
        })

    # Freeze right before _commit_client_completion while failing _publish_snapshot_to_live_builder
    # so live builder stays unrefreshed and durable client queue remains in inflight/pending state.
    orig_publish = compaction_coordinator._publish_snapshot_to_live_builder
    post_cas_reached = asyncio.Event()
    release_frozen_warm = asyncio.Event()
    freeze_warm = True
    orig_commit_completion = warm.command_dispatcher._commit_client_completion

    async def freeze_before_client_completion(durable_q, cmd, cid, deliveries):
        if freeze_warm and cid == cmd_id:
            post_cas_reached.set()
            await release_frozen_warm.wait()
            return
        await orig_commit_completion(durable_q, cmd, cid, deliveries)

    monkeypatch.setattr(warm.command_dispatcher, "_commit_client_completion", freeze_before_client_completion)
    monkeypatch.setattr(
        compaction_coordinator,
        "_publish_snapshot_to_live_builder",
        lambda *args, **kwargs: (_ for _ in ()).throw(ConnectionAbortedError("pre-live Crash"))
        if freeze_warm and args and args[0] is warm
        else orig_publish(*args, **kwargs),
    )

    assert warm_queue.persist_client_command(compact_cmd)
    warm_task = asyncio.create_task(
        warm.command_dispatcher._run_durable_client_command(cmd_id, warm.connection_generation)
    )
    cold = None
    second_cold = None
    try:
        await asyncio.wait_for(post_cas_reached.wait(), timeout=10.0)
        assert len(http_calls) == 1

        # Durable disk state already committed generation 1 with command receipt, while queue entry is still inflight!
        disk_at_crash = ConversationRepository(repo_root).get_conversation(conv_a.id)
        assert disk_at_crash is not None
        assert disk_at_crash.context_snapshot["compaction_count"] == 1
        compaction_entries = [
            m for m in disk_at_crash.transcript
            if m.get("role") == "system" and m.get("blocks") and m["blocks"][0].get("itemKind") == "context_compaction"
        ]
        assert len(compaction_entries) == 1
        committed_item_id = compaction_entries[0]["id"]
        assert f"r38-a-warm:{cmd_id}" in disk_at_crash.committed_compaction_commands

        # New unrelated cold session reading A sees committed generation=1 with 0 model HTTP.
        cold_reader_repo = ConversationRepository(repo_root)
        cold_reader_record = cold_reader_repo.get_conversation(conv_a.id)
        assert cold_reader_record is not None
        assert cold_reader_record.context_snapshot["compaction_count"] == 1
        assert len(http_calls) == 1

        # Cold restart of original session "r38-a-warm" replays the uncompleted durable queue entry!
        warm_queue.close()
        freeze_warm = False
        repo_cold = ConversationRepository(repo_root)
        cold, cold_sock = make_session("r38-a-warm", repo_cold)
        cold_queue = DurableUserMessageQueue(session_id="r38-a-warm", root_dir=queue_root)
        pending_on_boot = cold_queue.pending_client_commands()
        assert [c.data.get("client_command_id") for c in pending_on_boot] == [cmd_id]
        cold.run_manager._durable_client_commands = cold_queue
        cold.active_conversation_id = conv_a.id
        cold.permission_context = cold.permission_checker.build_context(mode="confirm")

        await cold.command_dispatcher._replay_pending_client_commands(cold.connection_generation)
        replay_tasks = tuple(cold.command_dispatcher._command_tasks) + tuple(cold.command_dispatcher.execution_command_tasks)
        assert replay_tasks
        await asyncio.wait_for(asyncio.gather(*replay_tasks), timeout=10.0)
        await cold.event_outbox.drain_delivery()
        await cold.event_outbox.drain_persistence()

        # Critical assertions: 0 extra model calls, count stays 1, unique compaction item preserved, B untouched, queue settled!
        assert len(http_calls) == 1
        after_replay = ConversationRepository(repo_root).get_conversation(conv_a.id)
        assert after_replay is not None
        assert after_replay.context_snapshot["compaction_count"] == 1
        after_entries = [
            m for m in after_replay.transcript
            if m.get("role") == "system" and m.get("blocks") and m["blocks"][0].get("itemKind") == "context_compaction"
        ]
        assert len(after_entries) == 1 and after_entries[0]["id"] == committed_item_id
        assert cold.context_builder.export_snapshot()["compaction_count"] == 1
        assert ConversationRepository(repo_root).get_conversation(conv_b.id).to_dict() == b_baseline.to_dict()

        results = [
            ev for ev in cold_sock.sent
            if ev.get("type") == "command.result" and ev.get("client_command_id") == cmd_id
        ]
        if entry == "direct":
            assert any(ev["command"] == "context.compact" and ev["level"] == "success" for ev in results)
        else:
            receipt = next(ev for ev in results if ev["command"] == "user_message")
            assert receipt["level"] == "success"
            assert receipt["data"]["native_completion"] == "completed"
            assert receipt["data"]["command_results"] == [
                {"command": "context.compact", "level": "success", "message": ""},
            ]

        assert cold_queue.is_client_command_completed(cmd_id) is True
        assert cold_queue.pending_client_commands() == []

        # Second cold reconnect must also make 0 HTTP calls.
        cold_queue.close()
        repo_cold2 = ConversationRepository(repo_root)
        second_cold, _sock2 = make_session("r38-a-warm", repo_cold2)
        second_cold.run_manager._durable_client_commands = DurableUserMessageQueue(
            session_id="r38-a-warm", root_dir=queue_root
        )
        second_cold.active_conversation_id = conv_a.id
        second_cold.permission_context = second_cold.permission_checker.build_context(mode="confirm")
        await second_cold.command_dispatcher._replay_pending_client_commands(second_cold.connection_generation)
        assert len(http_calls) == 1

        # A distinct follow-up compact command with a new client_command_id DOES execute normally.
        second_cold.context_builder.load_snapshot(
            deepcopy(repo_cold2.get_conversation(conv_a.id).context_snapshot)
        )
        next_state = AgentState(user_message="Follow-up work after crash recovery", conversation_id=conv_a.id)
        await second_cold.context_builder.start_turn(next_state.user_message, next_state)
        second_cold.context_builder.append_assistant("More context to compact")
        repo_cold2.save_context_snapshot(conv_a.id, second_cold.context_builder.export_snapshot())

        second_cmd_id = "R38_COMPACT_2-cmd"
        if entry == "direct":
            second_cmd = UserCommand("context.compact", {
                "conversation_id": conv_a.id,
                "focus": "Second compact",
                "client_command_id": second_cmd_id,
            })
        else:
            second_cmd = UserCommand("user_message", {
                "content": "/compact Second compact",
                "display_content": "/compact Second compact",
                "conversation_id": conv_a.id,
                "client_command_id": second_cmd_id,
                "user_message_id": "u-r38-2",
                "assistant_message_id": "a-r38-2",
            })
        await second_cold.command_dispatcher._dispatch_client_command(second_cmd, second_cold.connection_generation)
        assert len(http_calls) == 2
        final_record = ConversationRepository(repo_root).get_conversation(conv_a.id)
        assert final_record is not None and final_record.context_snapshot["compaction_count"] == 2
        assert len([
            m for m in final_record.transcript
            if m.get("role") == "system" and m.get("blocks") and m["blocks"][0].get("itemKind") == "context_compaction"
        ]) == 2
    finally:
        release_frozen_warm.set()
        await asyncio.gather(warm_task, return_exceptions=True)
        await warm.session_lifecycle.shutdown(reason="r38-warm-test")
        if cold is not None:
            await cold.session_lifecycle.shutdown(reason="r38-cold-test")
        if second_cold is not None:
            await second_cold.session_lifecycle.shutdown(reason="r38-cold2-test")
        await client.aclose()


@pytest.mark.asyncio
async def test_uncommitted_compaction_crash_before_cas_retries_once_on_cold_replay(tmp_path, monkeypatch):
    from backend.agent.model_execution import ModelExecutionSnapshot
    from backend.agent.state import AgentState
    from backend.llm.openai_adapter import OpenAIAdapter
    from backend.ws.durable_user_queue import DurableUserMessageQueue

    monkeypatch.setenv("MINICODE_ENABLE_NETWORK_MARKETPLACE", "0")
    monkeypatch.setattr("backend.workspace.trust.is_workspace_trusted", lambda _root: True)
    monkeypatch.setattr("backend.hooks.runtime.run_session_end_hook", AsyncMock())

    repo_root = tmp_path / "pre-cas-conv"
    artifacts_root = tmp_path / "pre-cas-artifacts"
    queue_root = tmp_path / "pre-cas-queue"
    queue_root.mkdir(parents=True, exist_ok=True)
    settings = LLMSettings(
        api_key="native-fixture",
        provider="openai",
        model="compact-model",
        wire_api="responses",
        base_url="https://pre-cas-retry.invalid/v1",
        native_compaction=True,
    )
    calls = 0

    async def handler(_request):
        nonlocal calls
        calls += 1
        return httpx.Response(
            200,
            json={"id": f"resp-{calls}", "output": [{"type": "compaction", "encrypted_content": "win"}]},
        )

    client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    adapter = OpenAIAdapter(settings, http_client=client)
    execution = ModelExecutionSnapshot(config=AppConfig(llm=settings), llm=adapter, provider="openai", model="compact-model")

    repo = ConversationRepository(repo_root)
    conv = repo.create_conversation(title="Pre-CAS retry", permission_mode="confirm")
    cold = WebSocketSession(
        "r38-pre-warm",
        Socket(),
        SimpleNamespace(),
        ArtifactStore(storage_dir=artifacts_root),
        ToolRegistry(),
        PermissionChecker(PermissionSettings()),
        AppConfig(llm=settings),
        mcp_manager=None,
    )
    cold.conversation_repo = repo
    cold.conversation_runtime._conversation_repo = repo
    cold.session_lifecycle.schedule_task_runtime_update = lambda: None
    cold._ensure_extension_commands_for_conversation = AsyncMock()
    cold.start_agent_run = AsyncMock()

    st = AgentState(user_message="Before uncommitted crash", conversation_id=conv.id)
    await cold.context_builder.start_turn(st.user_message, st)
    cold.context_builder.append_assistant("Prior response")
    repo.save_context_snapshot(conv.id, cold.context_builder.export_snapshot())

    # Simulate an inflight command left by a crash BEFORE commit_compaction ran (count is still 0).
    q = DurableUserMessageQueue(session_id="r38-pre-warm", root_dir=queue_root)
    cmd = UserCommand("context.compact", {
        "conversation_id": conv.id,
        "focus": "Retry pre-CAS",
        "client_command_id": "pre-cas-cmd",
    })
    assert q.persist_client_command(cmd)
    assert q.claim_client_command("pre-cas-cmd") is not None
    q.close()

    cold.run_manager._durable_client_commands = DurableUserMessageQueue(session_id="r38-pre-warm", root_dir=queue_root)
    cold.active_conversation_id = conv.id
    cold.permission_context = cold.permission_checker.build_context(mode="confirm")
    monkeypatch.setattr(
        "backend.ws.handlers.conversation._capture_manual_compaction_model",
        lambda *_args: (execution, None, []),
    )
    try:
        assert repo.get_conversation(conv.id).context_snapshot.get("compaction_count", 0) == 0
        await cold.command_dispatcher._replay_pending_client_commands(cold.connection_generation)
        tasks = tuple(cold.command_dispatcher._command_tasks) + tuple(cold.command_dispatcher.execution_command_tasks)
        assert tasks
        await asyncio.wait_for(asyncio.gather(*tasks), timeout=10.0)
        assert calls == 1
        saved = ConversationRepository(repo_root).get_conversation(conv.id)
        assert saved is not None and saved.context_snapshot["compaction_count"] == 1
        assert cold.run_manager.durable_client_commands.is_client_command_completed("pre-cas-cmd")
    finally:
        await cold.session_lifecycle.shutdown(reason="r38-pre-cas-test")
        await client.aclose()


def test_repository_committed_compaction_command_idempotency_and_clone_clear_isolation(tmp_path) -> None:
    repo = ConversationRepository(tmp_path / "conversations")
    rec = repo.create_conversation(title="Idempotent compact")
    item = {
        "id": "context-compaction-item-1",
        "type": "context_compaction",
        "source": "manual",
        "status": "completed",
        "started_at": 1000,
        "finished_at": 2000,
    }
    first = repo.commit_compaction(
        rec.id,
        context_snapshot={"history": [], "compaction_count": 1},
        state="compacted",
        summary="summary once",
        expected_revision=rec.revision,
        compaction_item=item,
        operation_turn_id="compact-turn-1",
        compaction_command_id="sess-1:cmd-1",
    )
    assert first is not None
    rev_after_first = first.revision
    assert len(first.transcript) == 1
    assert "sess-1:cmd-1" in first.committed_compaction_commands

    # Duplicate commit with the same compaction_command_id is an atomic no-op regardless of expected_revision.
    duplicate = repo.commit_compaction(
        rec.id,
        context_snapshot={"history": [], "compaction_count": 2},
        state="compacted",
        summary="summary twice",
        expected_revision=rev_after_first,
        compaction_item={**item, "id": "context-compaction-item-2"},
        operation_turn_id="compact-turn-2",
        compaction_command_id="sess-1:cmd-1",
    )
    assert duplicate is not None
    assert duplicate.revision == rev_after_first
    assert duplicate.context_snapshot["compaction_count"] == 1
    assert len(duplicate.transcript) == 1 and duplicate.transcript[0]["id"] == "context-compaction-item-1"

    # Cloned conversations must NOT inherit committed_compaction_commands (neither clear_compaction True nor False).
    cloned_keep = repo.clone_conversation(rec.id, title="Clone keep", clear_compaction=False)
    cloned_clean = repo.clone_conversation(rec.id, title="Clone clean", clear_compaction=True)
    assert cloned_keep is not None and cloned_keep.committed_compaction_commands == {}
    assert cloned_clean is not None and cloned_clean.committed_compaction_commands == {}

    # clear_conversation resets committed_compaction_commands.
    cleared = repo.clear_conversation(rec.id)
    assert cleared is not None and cleared.committed_compaction_commands == {}
