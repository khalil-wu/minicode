import asyncio
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
import threading
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from backend import config, config_helpers
from backend.agent.message import UserCommand
from backend.config import AppConfig, LLMSettings
from backend.conversations.repository import ConversationRepository
from backend.llm.model_runtime import ModelRuntime
from backend.official_agents.session_store import OfficialSessionStore
from backend.permissions.checker import PermissionChecker
from backend.tools.registry import ToolRegistry
from backend.ws.command_handlers import SessionCommandHandlersMixin
from backend.ws.handlers.conversation import _resolve_side_query_model
from backend.ws.handlers.model import handle_llm_config_set
from backend.ws.manager import WebSocketManager
from backend.workspace.context import WorkspaceContext
from backend.tests.ws.test_ws_cold_connection import _connection, _release_session


@pytest.mark.asyncio
@pytest.mark.parametrize("active_owner", ["conv-originA", "conv-targetB"])
async def test_provider_profile_applies_only_to_its_original_conversation(tmp_path, monkeypatch, active_owner):
    repository = ConversationRepository(tmp_path / "conversations")
    origin = repository.create_conversation(conversation_id="conv-originA", workspace_root=str(tmp_path), model_selection={"provider": "openai", "model": "old-A"})
    other = repository.create_conversation(conversation_id="conv-targetB", workspace_root=str(tmp_path), model_selection={"provider": "custom", "model": "pinned-B"})
    config = AppConfig(llm=LLMSettings(api_key=""))
    monkeypatch.setattr("backend.config.load_config", lambda **_kwargs: config)
    monkeypatch.setattr("backend.ws.agent_runner._config_with_runtime_model_budget", lambda config, **_kwargs: config)
    build = Mock(side_effect=AssertionError("An idle provider save must not construct an adapter"))
    monkeypatch.setattr("backend.ws.agent_runner._get_or_create_session_llm", build)
    session = SessionCommandHandlersMixin()
    session.ws_manager = None
    session.run_manager = SimpleNamespace(running_task_for=lambda _: None, context_for=lambda _: None)
    session.conversation_repo = repository
    session.active_conversation_id = active_owner
    session.provider = "custom"
    session.selected_model = "pinned-B"
    session._resolve_llm_provider = lambda *_args: "openai"
    session._resolve_available_models = lambda *_args: ["new-A"]
    session._resolve_models_source = lambda *_args: "saved"
    session._model_runtime_for_conversation = lambda _owner: None
    session.context_builder = SimpleNamespace(bind_llm=Mock(), bind_budget=Mock())
    session.session_lifecycle = SimpleNamespace(workspace_root_for_conversation=lambda _conversation: tmp_path, send_runtime_capabilities=AsyncMock())
    session.publish_live_model_execution = Mock()
    session.send_llm_state = AsyncMock()
    session.emit_command_result = AsyncMock()
    session.send_event = AsyncMock()
    await handle_llm_config_set(session, {
        "source": "settings.provider.save", "conversation_id": origin.id,
        "workspace_root": str(tmp_path), "provider": "openai", "model": "new-A",
    })
    assert repository.get_conversation(origin.id).model_selection["model"] == "new-A"
    assert repository.get_conversation(other.id).model_selection["model"] == "pinned-B"
    build.assert_not_called()
    session.publish_live_model_execution.assert_not_called()
    session.context_builder.bind_llm.assert_not_called()
    if active_owner == origin.id:
        assert session.selected_model == "new-A"
        session.send_llm_state.assert_awaited_once()
    else:
        assert session.provider == "custom"
        assert session.selected_model == "pinned-B"
        session.context_builder.bind_llm.assert_not_called()
        session.send_llm_state.assert_not_awaited()
    assert session.emit_command_result.await_args.kwargs["level"] == "success"


@pytest.mark.asyncio
@pytest.mark.parametrize("source", ["settings.provider.save", "settings.provider.activate"])
@pytest.mark.parametrize("active_owner", ["conv-official", "conv-other"])
async def test_api_provider_save_cannot_apply_to_an_official_conversation(tmp_path, monkeypatch, source, active_owner):
    repository = ConversationRepository(tmp_path / "conversations")
    official = repository.create_conversation(conversation_id="conv-official", workspace_root=str(tmp_path),
        model_selection={"provider": "openai", "model": "preserved-api-default"})
    other = repository.create_conversation(conversation_id="conv-other", workspace_root=str(tmp_path),
        model_selection={"provider": "custom", "model": "preserved-other"})
    bindings = OfficialSessionStore(repository)
    bindings.bind(official.id, connection_id="account-fixture", provider="codex", label="Codex", model="native-model")
    bindings.update(official.id, native_session_id="preserved-native-session")
    before = bindings.get(official.id)
    load = Mock(side_effect=AssertionError("A bound official conversation must not apply an API profile"))
    monkeypatch.setattr("backend.config.load_config", load)
    owner = Mock(side_effect=AssertionError("An official account must not enter the API model owner"))
    monkeypatch.setattr("backend.ws.handlers.model._model_execution_owner", owner)
    session = SimpleNamespace(conversation_repo=repository, active_conversation_id=active_owner,
        provider="custom", selected_model="preserved-other", send_event=AsyncMock(), send_llm_state=AsyncMock(),
        emit_command_result=AsyncMock(), session_lifecycle=SimpleNamespace(send_runtime_capabilities=AsyncMock()))
    assert await handle_llm_config_set(session, {"source": source, "conversation_id": official.id,
        "workspace_root": str(tmp_path), "provider": "openai", "model": "new-api-model"})
    assert bindings.get(official.id) == before
    assert repository.get_conversation(official.id).model_selection["model"] == "preserved-api-default"
    assert repository.get_conversation(other.id).model_selection["model"] == "preserved-other"
    assert session.provider == "custom"
    assert session.selected_model == "preserved-other"
    load.assert_not_called()
    owner.assert_not_called()
    session.send_llm_state.assert_not_awaited()
    session.session_lifecycle.send_runtime_capabilities.assert_not_awaited()
    session.emit_command_result.assert_not_awaited()
    event = session.send_event.await_args.args[0]
    assert event.type == "command.result"
    assert event.data["command"] == "llm.config.set"
    assert event.data["level"] == "error"
    assert "官方智能体" in event.data["message"]


def test_side_chat_retry_reuses_committed_id_without_overwriting_content(tmp_path):
    repository = ConversationRepository(tmp_path)
    original = repository.create_conversation(
        conversation_id="side-retry01", conversation_type="side_chat", workspace_root="workspace-A",
        transcript=[{"role": "user", "content": "keep this text"}], context_snapshot={"keep": "context"}, reuse_existing=True,
    )
    retried = repository.create_conversation(
        conversation_id=original.id, conversation_type="side_chat", workspace_root="workspace-A", reuse_existing=True,
    )
    assert retried.id == original.id
    assert retried.transcript == original.transcript
    assert retried.context_snapshot == original.context_snapshot
    assert retried.revision == original.revision


def test_side_chat_retry_creates_uncommitted_id_but_never_reuses_deleted_id(tmp_path):
    repository = ConversationRepository(tmp_path)
    created = repository.create_conversation(conversation_id="side-retry02", conversation_type="side_chat", reuse_existing=True)
    assert created.id == "side-retry02"
    repository.delete_conversation(created.id)
    with pytest.raises(ValueError, match="deleted or unavailable"):
        repository.create_conversation(conversation_id=created.id, conversation_type="side_chat", reuse_existing=True)


def test_side_chat_retry_cannot_claim_another_workspace_or_main_conversation(tmp_path):
    repository = ConversationRepository(tmp_path)
    repository.create_conversation(conversation_id="side-retry03", workspace_root="workspace-A")
    with pytest.raises(ValueError, match="does not match"):
        repository.create_conversation(conversation_id="side-retry03", conversation_type="side_chat", workspace_root="workspace-A", reuse_existing=True)


class _LoopbackGateway:
    """真实本地 loopback HTTP API 桩，同时支持 Chat Completions 与 Responses。"""

    def __init__(self, label: str) -> None:
        self.label = label
        self.requests: list[dict] = []
        gateway = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_args):
                pass

            def do_POST(self):
                length = int(self.headers.get("Content-Length") or 0)
                body = json.loads(self.rfile.read(length).decode("utf-8"))
                gateway.requests.append({
                    "path": self.path,
                    "authorization": self.headers.get("Authorization", ""),
                    "x_service_tag": self.headers.get("X-Service-Tag", ""),
                    "body": body,
                    "serialized": json.dumps(body, ensure_ascii=False),
                })
                is_responses = self.path.endswith("/responses")
                stream = bool(body.get("stream", False))
                reply_text = f"reply-from-{gateway.label}:{len(gateway.requests)}"
                if is_responses:
                    completed = {
                        "id": f"resp-{gateway.label}-{len(gateway.requests)}",
                        "status": "completed",
                        "output": [{
                            "id": "msg-1",
                            "type": "message",
                            "role": "assistant",
                            "status": "completed",
                            "content": [{"type": "output_text", "text": reply_text}],
                        }],
                        "usage": {"input_tokens": 10, "output_tokens": 5},
                    }
                    if stream:
                        payload = (
                            "data: " + json.dumps({"type": "response.output_text.delta", "item_id": "msg-1", "delta": reply_text}) + "\n\n"
                            + "data: " + json.dumps({"type": "response.completed", "response": completed}) + "\n\n"
                        ).encode("utf-8")
                        content_type = "text/event-stream"
                    else:
                        payload = json.dumps(completed).encode("utf-8")
                        content_type = "application/json"
                else:
                    if stream:
                        chunk1 = {"id": f"chat-{gateway.label}", "object": "chat.completion.chunk",
                                  "choices": [{"index": 0, "delta": {"role": "assistant", "content": reply_text}, "finish_reason": None}]}
                        chunk2 = {"id": f"chat-{gateway.label}", "object": "chat.completion.chunk",
                                  "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}],
                                  "usage": {"prompt_tokens": 10, "completion_tokens": 5}}
                        payload = (
                            "data: " + json.dumps(chunk1) + "\n\n"
                            + "data: " + json.dumps(chunk2) + "\n\n"
                            + "data: [DONE]\n\n"
                        ).encode("utf-8")
                        content_type = "text/event-stream"
                    else:
                        payload = json.dumps({
                            "id": f"chat-{gateway.label}",
                            "object": "chat.completion",
                            "choices": [{"index": 0, "message": {"role": "assistant", "content": reply_text}, "finish_reason": "stop"}],
                            "usage": {"prompt_tokens": 10, "completion_tokens": 5},
                        }).encode("utf-8")
                        content_type = "application/json"
                self.send_response(200)
                self.send_header("Content-Type", content_type)
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)

    def __enter__(self):
        self.thread.start()
        return self

    def __exit__(self, *_args):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join()

    @property
    def url(self) -> str:
        return f"http://127.0.0.1:{self.server.server_port}/v1"


def _isolate_settings_env(monkeypatch, tmp_path):
    settings_file = tmp_path / "settings.json"
    vault_file = tmp_path / "vault.json"
    monkeypatch.setattr(config_helpers, "SETTINGS_FILE", settings_file)
    monkeypatch.setattr("backend.vault.store.VAULT_FILE", vault_file)
    monkeypatch.setenv("MINICODE_SYSTEM_CONFIG_FILE", str(tmp_path / "absent-system.toml"))
    monkeypatch.setenv("MINICODE_MANAGED_SETTINGS_DIR", str(tmp_path / "absent-managed"))
    monkeypatch.setenv("MINICODE_REQUIREMENTS_FILE", str(tmp_path / "absent-requirements.toml"))
    monkeypatch.delenv("MINICODE_PROFILE", raising=False)
    monkeypatch.setattr("backend.workspace.trust.is_workspace_trusted", lambda _p: True)
    monkeypatch.setattr("backend.api.routes_health.get_mcp_manager", lambda: None)
    from backend.api import _state
    monkeypatch.setattr(_state, "bootstrap", None)
    return settings_file


def _attach_runtime(session, conversation_id: str, models_path):
    runtimes = getattr(session, "_test_model_runtimes", None)
    if not isinstance(runtimes, dict):
        runtimes = {}
        session._test_model_runtimes = runtimes
        session._model_runtime_for_conversation = lambda cid: runtimes.get(str(cid or "").strip())
    clean_id = str(conversation_id or "").strip()
    runtime = runtimes.get(clean_id)
    if runtime is None or not getattr(runtime, "active", False):
        runtime = ModelRuntime(
            settings_snapshot=config.load_config(resolve_credentials=False).config_layer_stack.effective_config(),
            models_path=models_path,
        )
        runtimes[clean_id] = runtime
    return runtime


async def _open_session(tmp_path, session_id: str, settings_file):
    workspace = tmp_path / "workspace"
    workspace.mkdir(exist_ok=True)
    manager = WebSocketManager()
    connection = _connection(tmp_path, session_id=session_id)
    connection["config"] = config.load_config(cwd=workspace, resolve_credentials=False)
    connection["permission_checker"] = PermissionChecker(connection["config"].permissions, workspace_root=workspace)
    session, _ = await manager.connect(**connection)
    runtimes: dict[str, ModelRuntime] = {}
    session._test_model_runtimes = runtimes
    session._model_runtime_for_conversation = lambda cid: runtimes.get(str(cid or "").strip())
    session._build_conversation_tool_registry = lambda *_, **__: session.tool_registry
    session.session_lifecycle.schedule_runtime_capabilities = lambda **_: None
    session.session_lifecycle.workspace_root = workspace
    session.session_lifecycle.workspace_context = WorkspaceContext(workspace)
    return manager, session, connection["websocket"], workspace


async def _shutdown_test_session(session):
    for _, task in list(getattr(session, "_model_prewarm_tasks", {}).values()):
        if not task.done():
            task.cancel()
            try:
                await asyncio.wait_for(asyncio.shield(task), timeout=2.0)
            except (BaseException, asyncio.TimeoutError):
                pass
    await session.event_outbox.drain_delivery()
    await session.event_outbox.drain_persistence()
    try:
        await _release_session(session)
    except RuntimeError as exc:
        manager = session.ws_manager
        owner = manager.execution_contexts.retain_host(session) if manager else None
        contexts = manager.execution_contexts.contexts_for_host(owner) if manager and owner else ()
        details = [
            (
                ctx.conversation_id,
                [
                    (
                        t.get_name(),
                        t.done(),
                        repr(t.get_coro()),
                        [f"{fr.f_code.co_filename}:{fr.f_lineno}:{fr.f_code.co_name}" for fr in t.get_stack(limit=4)],
                    )
                    for t in ctx.pending_tasks()
                ],
            )
            for ctx in contexts
        ]
        raise RuntimeError(f"{exc}; pending_tasks={details}") from exc


_TURN_COUNTER = 0


async def _switch_and_run_turn(session, websocket, conversation_id: str, prompt: str, *, runtime_models_path, workspace_root: str = "", expect_error: bool = False):
    global _TURN_COUNTER
    _TURN_COUNTER += 1
    cmd_id = f"turn-{conversation_id}-{_TURN_COUNTER}"
    _attach_runtime(session, conversation_id, runtime_models_path)
    await asyncio.create_task(
        session.command_dispatcher._dispatch_client_command(
            UserCommand("conversation.switch", {"conversation_id": conversation_id, "workspace_root": workspace_root}),
            session.connection_generation,
        )
    )
    await session.conversation_runtime.wait_for_hydration(conversation_id)
    _attach_runtime(session, conversation_id, runtime_models_path)
    websocket.sent.clear()
    await asyncio.create_task(
        session.command_dispatcher._dispatch_client_command(
            UserCommand("user_message", {
                "conversation_id": conversation_id,
                "workspace_root": workspace_root,
                "permission_mode": "bypass",
                "client_command_id": cmd_id,
                "user_message_id": f"{cmd_id}-u",
                "assistant_message_id": f"{cmd_id}-a",
                "content": prompt,
            }),
            session.connection_generation,
        )
    )
    running = session.run_manager.running_task_for(conversation_id)
    if running is not None:
        await asyncio.wait_for(asyncio.shield(running), 10)
    await session.event_outbox.drain_delivery()
    await session.event_outbox.drain_persistence()
    events = list(websocket.sent)
    if expect_error:
        assert any(
            event.get("provider_error_type") == "model"
            or event.get("data", {}).get("provider_error_type") == "model"
            for event in events
        ), f"Expected provider_error_type=model in {events}"
    else:
        assert any(event.get("type") == "done" and event.get("status") == "completed" for event in events), events
    return events


@pytest.mark.asyncio
async def test_provider_cards_isolate_concurrent_chats_same_model_default_switch_edits_restart_and_delete(tmp_path, monkeypatch):
    _isolate_settings_env(monkeypatch, tmp_path)
    settings_file = config_helpers.SETTINGS_FILE
    models_path = tmp_path / "absent-models.json"
    env_before = set(os.environ)

    with _LoopbackGateway("A") as gw_a, _LoopbackGateway("B") as gw_b:
        try:
            saved_a = config.save_llm_settings({
                "profile_mode": "create",
                "custom": {
                    "display_name": "Gateway A",
                    "base_url": gw_a.url,
                    "api_key": "key-A-1",
                    "headers": {"X-Service-Tag": "tag-A"},
                    "auth_header": True,
                    "model": "shared-model",
                    "available_models": ["shared-model"],
                    "wire_api": "chat",
                },
            })
            pid_a = saved_a["saved_profile_id"]

            saved_b = config.save_llm_settings({
                "profile_mode": "create",
                "custom": {
                    "display_name": "Gateway B",
                    "base_url": gw_b.url,
                    "api_key": "key-B-1",
                    "headers": {"X-Service-Tag": "tag-B"},
                    "auth_header": True,
                    "model": "shared-model",
                    "available_models": ["shared-model"],
                    "wire_api": "chat",
                },
            })
            pid_b = saved_b["saved_profile_id"]
            assert pid_a != pid_b

            manager, session, socket, workspace = await _open_session(tmp_path, "multi-card-s1", settings_file)
            ws_str = str(workspace)
            try:
                conv1 = session.conversation_repo.create_conversation(
                    title="Chat 1",
                    workspace_root=ws_str,
                    permission_mode="bypass",
                    memory_mode="disabled",
                    model_selection={"provider": pid_a, "model": "shared-model"},
                )
                conv2 = session.conversation_repo.create_conversation(
                    title="Chat 2",
                    workspace_root=ws_str,
                    permission_mode="bypass",
                    memory_mode="disabled",
                    model_selection={"provider": pid_b, "model": "shared-model"},
                )

                await _switch_and_run_turn(session, socket, conv1.id, "SECRET_CTX_ALPHA", runtime_models_path=models_path, workspace_root=ws_str)
                assert len(gw_a.requests) == 1
                assert len(gw_b.requests) == 0
                assert gw_a.requests[-1]["authorization"] == "Bearer key-A-1"
                assert gw_a.requests[-1]["x_service_tag"] == "tag-A"
                assert "SECRET_CTX_ALPHA" in gw_a.requests[-1]["serialized"]

                # 将 B 设为默认后，新旧对话严格分流。
                config.save_llm_settings({"profile_mode": "activate", "profile_id": pid_b, "provider": "custom"})

                await _switch_and_run_turn(session, socket, conv2.id, "SECRET_CTX_BETA", runtime_models_path=models_path, workspace_root=ws_str)
                assert len(gw_b.requests) == 1
                assert gw_b.requests[-1]["authorization"] == "Bearer key-B-1"
                assert gw_b.requests[-1]["x_service_tag"] == "tag-B"
                assert "SECRET_CTX_BETA" in gw_b.requests[-1]["serialized"]
                assert "SECRET_CTX_ALPHA" not in gw_b.requests[-1]["serialized"]

                # 切回 Chat 1 继续续聊：绝不滑向新默认 B。
                await _switch_and_run_turn(session, socket, conv1.id, "FOLLOWUP_ALPHA", runtime_models_path=models_path, workspace_root=ws_str)
                assert len(gw_a.requests) == 2
                assert len(gw_b.requests) == 1
                assert "FOLLOWUP_ALPHA" in gw_a.requests[-1]["serialized"]

                # 新建未显式指定服务的 Chat 3 自动绑定新默认 B。
                conv3 = session.conversation_repo.create_conversation(
                    title="Chat 3",
                    workspace_root=ws_str,
                    permission_mode="bypass",
                    memory_mode="disabled",
                )
                await _switch_and_run_turn(session, socket, conv3.id, "NEW_CHAT_CHARLIE", runtime_models_path=models_path, workspace_root=ws_str)
                assert len(gw_b.requests) == 2
                assert len(gw_a.requests) == 2
                assert session.conversation_repo.get_conversation(conv3.id).model_selection["provider"] == pid_b

                # 编辑 A（重命名 + 轮换 Key + chat->responses），Chat 1 在原 profile_id 下刷新并命中新协议。
                config.save_llm_settings({
                    "profile_mode": "edit",
                    "profile_id": pid_a,
                    "custom": {
                        "display_name": "Gateway A v2",
                        "base_url": gw_a.url,
                        "api_key": "key-A-2",
                        "headers": {"X-Service-Tag": "tag-A-v2"},
                        "auth_header": True,
                        "model": "shared-model",
                        "available_models": ["shared-model"],
                        "wire_api": "responses",
                    },
                })
                await _switch_and_run_turn(session, socket, conv1.id, "AFTER_EDIT_ALPHA", runtime_models_path=models_path, workspace_root=ws_str)
                assert len(gw_a.requests) == 3
                assert gw_a.requests[-1]["path"].endswith("/responses")
                assert gw_a.requests[-1]["authorization"] == "Bearer key-A-2"
                assert gw_a.requests[-1]["x_service_tag"] == "tag-A-v2"
            finally:
                await _shutdown_test_session(session)

            # 冷重启验证：全新 WebSocketManager + ModelRuntime + ConversationRepository。
            manager2, session2, socket2, workspace2 = await _open_session(tmp_path, "multi-card-s2", settings_file)
            try:
                await _switch_and_run_turn(session2, socket2, conv1.id, "COLD_RESTART_ALPHA", runtime_models_path=models_path, workspace_root=ws_str)
                assert len(gw_a.requests) == 4
                assert gw_a.requests[-1]["path"].endswith("/responses")
                assert gw_a.requests[-1]["authorization"] == "Bearer key-A-2"

                await _switch_and_run_turn(session2, socket2, conv2.id, "COLD_RESTART_BETA", runtime_models_path=models_path, workspace_root=ws_str)
                assert len(gw_b.requests) == 3
                assert gw_b.requests[-1]["path"].endswith("/chat/completions")
                assert gw_b.requests[-1]["authorization"] == "Bearer key-B-1"
                assert "SECRET_CTX_ALPHA" not in gw_b.requests[-1]["serialized"]

                # 旁路查询同样各自路由到精确 profile。
                _attach_runtime(session2, conv1.id, models_path)
                side_cfg_a, side_llm_a = await _resolve_side_query_model(
                    session2, session2.conversation_repo.get_conversation(conv1.id), workspace2,
                )
                try:
                    assert side_cfg_a.llm.provider == pid_a
                    assert side_llm_a.provider_adapter_spec.base_url.rstrip("/") == gw_a.url.rstrip("/")
                    assert side_llm_a.provider_adapter_spec.api_key == "key-A-2"
                finally:
                    await side_llm_a.aclose()

                _attach_runtime(session2, conv2.id, models_path)
                side_cfg_b, side_llm_b = await _resolve_side_query_model(
                    session2, session2.conversation_repo.get_conversation(conv2.id), workspace2,
                )
                try:
                    assert side_cfg_b.llm.provider == pid_b
                    assert side_llm_b.provider_adapter_spec.base_url.rstrip("/") == gw_b.url.rstrip("/")
                    assert side_llm_b.provider_adapter_spec.api_key == "key-B-1"
                finally:
                    await side_llm_b.aclose()

                # 删除 A 后，Chat 1 主回合与旁路查询均严格报错，零出站流量滑向 B；Chat 2 仍正常运行。
                config.delete_llm_provider_history({"profile_id": pid_a, "provider": "custom", "clear_api_key": True})
                b_count_before = len(gw_b.requests)
                await _switch_and_run_turn(session2, socket2, conv1.id, "DELETED_ALPHA", runtime_models_path=models_path, workspace_root=ws_str, expect_error=True)
                assert len(gw_b.requests) == b_count_before

                _attach_runtime(session2, conv1.id, models_path)
                with pytest.raises(RuntimeError, match="provider_error_type=model"):
                    await _resolve_side_query_model(
                        session2, session2.conversation_repo.get_conversation(conv1.id), workspace2,
                    )
                assert len(gw_b.requests) == b_count_before

                await _switch_and_run_turn(session2, socket2, conv2.id, "STILL_WORKS_BETA", runtime_models_path=models_path, workspace_root=ws_str)
                assert len(gw_b.requests) == b_count_before + 1
            finally:
                await _shutdown_test_session(session2)
        finally:
            for key in set(os.environ) - env_before:
                monkeypatch.delenv(key, raising=False)


@pytest.mark.asyncio
async def test_legacy_custom_chat_never_crosses_to_new_default_and_rejects_after_origin_delete(tmp_path, monkeypatch):
    settings_file = _isolate_settings_env(monkeypatch, tmp_path)
    models_path = tmp_path / "absent-models.json"
    env_before = set(os.environ)

    with _LoopbackGateway("LegacyA") as gw_a, _LoopbackGateway("NewB") as gw_b:
        try:
            settings_file.write_text(
                json.dumps({
                    "llm": {
                        "provider": "custom",
                        "custom": {
                            "display_name": "Legacy A",
                            "base_url": gw_a.url,
                            "model": "shared-model",
                            "available_models": ["shared-model"],
                            "wire_api": "chat",
                            "auth_header": False,
                        },
                    }
                }),
                encoding="utf-8",
            )
            pid_legacy = next(iter(config.get_provider_profiles(resolve_credentials=False)))

            manager, session, socket, workspace = await _open_session(tmp_path, "legacy-custom-s1", settings_file)
            ws_str = str(workspace)
            try:
                legacy_conv = session.conversation_repo.create_conversation(
                    title="Legacy custom chat",
                    workspace_root=ws_str,
                    permission_mode="bypass",
                    memory_mode="disabled",
                    model_selection={"provider": "custom", "model": "shared-model"},
                )

                # 新增 B 并设 B 为默认：遗留聊天必须锚定到原 Legacy A，不得串到 B。
                saved_b = config.save_llm_settings({
                    "profile_mode": "create",
                    "provider": "custom",
                    "custom": {
                        "display_name": "New B",
                        "base_url": gw_b.url,
                        "model": "shared-model",
                        "available_models": ["shared-model"],
                        "wire_api": "chat",
                        "auth_header": False,
                    },
                })
                assert saved_b["saved_profile_id"] != pid_legacy

                await _switch_and_run_turn(session, socket, legacy_conv.id, "LEGACY_CTX_STAY_ON_A", runtime_models_path=models_path, workspace_root=ws_str)
                assert len(gw_a.requests) == 1
                assert len(gw_b.requests) == 0
                assert "LEGACY_CTX_STAY_ON_A" in gw_a.requests[0]["serialized"]
                assert session.conversation_repo.get_conversation(legacy_conv.id).model_selection["provider"] == pid_legacy

                # 删除原 Legacy A 后，遗留聊天必须明确拒发，零出站滑向 B。
                config.delete_llm_provider_history({"profile_id": pid_legacy, "provider": "custom", "clear_api_key": True})
                await _switch_and_run_turn(session, socket, legacy_conv.id, "AFTER_LEGACY_DELETE", runtime_models_path=models_path, workspace_root=ws_str, expect_error=True)
                assert len(gw_b.requests) == 0
            finally:
                await _shutdown_test_session(session)
        finally:
            for key in set(os.environ) - env_before:
                monkeypatch.delenv(key, raising=False)
