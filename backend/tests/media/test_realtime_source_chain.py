"""Public Source realtime protocol over actual loopback WS and thread owners."""
from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
from dataclasses import replace
import json
from types import SimpleNamespace
from urllib.parse import parse_qs, urlsplit

import pytest
from websockets.asyncio.server import serve

from backend.agent.message import UserCommand
from backend.config import AppConfig, LLMSettings
from backend.llm.base import LLMAdapter, StreamEvent, StreamEventType
from backend.llm.provider_contracts import ProviderAdapterSpec
from backend.realtime.protocol import AudioChunk, Start
from backend.realtime.runtime import Delegation, RealtimeRuntime
from backend.realtime.session import capture_config, project_capabilities, start_runtime, thread_runtime
from backend.realtime.transport import RealtimeConfig, RealtimeConnection, session_config, websocket_url
from backend.tests.ws.test_ws_cold_connection import _connection, _release_session
from backend.ws.manager import WebSocketManager
from backend.ws.payload_contracts import is_non_replayable_event_type


async def until(predicate, seconds=10):
    async with asyncio.timeout(seconds):
        while not predicate():
            await asyncio.sleep(.01)


@asynccontextmanager
async def peer(version="v2"):
    state = SimpleNamespace(request=None, messages=[], socket=None, connected=asyncio.Event())
    async def receive(socket):
        state.socket, state.request = socket, socket.request
        state.connected.set()
        if version == "v3":
            initial = json.loads(await socket.recv())
            state.messages.append(initial)
            await socket.send(json.dumps({"type": "session.started", "session": {"id": "actual-upstream-session"}}))
        async for message in socket:
            value = json.loads(message)
            state.messages.append(value)
            if value["type"] == "session.close":
                await socket.close()
    async with serve(receive, "127.0.0.1", 0) as server:
        state.base_url = f"http://127.0.0.1:{server.sockets[0].getsockname()[1]}/v1"
        yield state


@pytest.mark.asyncio
@pytest.mark.parametrize("version", ["v1", "v2", "v3"])
async def test_real_transport_keeps_version_headers_session_and_utf8_wire(version):
    async with peer(version) as remote:
        params = Start(threadId="thread-original", outputModality="audio", version=version,
            includeStartupContext=False, prompt="explicit startup")
        connection = RealtimeConnection(RealtimeConfig(remote.base_url, {"Authorization": "Bearer isolated-key"}, version=version), params, "instructions")
        await connection.open()
        try:
            await connection.audio(AudioChunk(data="AAAA", sampleRate=24000, numChannels=1, samplesPerChannel=1))
            await connection.text("中文" * 300, "user")
            await until(lambda: len(remote.messages) >= (6 if version == "v3" else 3))
            parsed = urlsplit(remote.request.path)
            assert parsed.path == ("/v1/live" if version == "v3" else "/v1/realtime")
            assert parse_qs(parsed.query)["model"] == (["gpt-live-1.1-codex"] if version == "v3" else ["gpt-realtime-1.5"])
            assert remote.request.headers["authorization"] == "Bearer isolated-key"
            assert remote.request.headers["x-session-id"] == "thread-original"
            if version in {"v1", "v3"}:
                assert remote.request.headers["openai-alpha"] == ("quicksilver=v2" if version == "v3" else "quicksilver=v1")
            assert remote.messages[0]["type"] == "session.update"
            session = remote.messages[0]["session"]
            if version == "v3":
                assert "audio" not in session
            else:
                assert session["audio"]["output"]["voice"] == ("marin" if version == "v2" else "cove")
            assert remote.messages[1] == {"type": "input_audio.append" if version == "v3" else "input_audio_buffer.append", "audio": "AAAA"}
            if version == "v3":
                chunks = [value["content"][0]["text"] for value in remote.messages[2:]]
                assert "".join(chunks) == "中文" * 300
                assert all(len(text.encode()) <= 500 for text in chunks)
            else:
                assert remote.messages[2]["item"]["content"][0]["text"] == ("[USER] " if version == "v2" else "") + "中文" * 300
                assert not any(value["type"] == "response.create" for value in remote.messages)
        finally:
            await connection.close()


def test_source_option_gates_prompt_presence_and_transport_capability():
    config = RealtimeConfig("http://127.0.0.1:1/v1", {}, voice="marin", prompt="configured prompt")
    assert config.capabilities()["transports"] == ["websocket"]
    assert replace(config, version="v3").capabilities()["transports"] == ["websocket", "webrtc", "existingCall"]
    assert replace(config, version="v3", session_type="transcription").capabilities()["transports"] == ["websocket", "existingCall"]
    assert "headers" not in config.capabilities()
    for version, transport in (("v2", {"type": "webrtc", "sdp": "offer"}), ("v2", {"type": "existingCall", "callId": "rtc_owned"})):
        with pytest.raises(ValueError, match="v1 or v3"):
            RealtimeConnection(config, Start(threadId="t", outputModality="audio", version=version, transport=transport, includeStartupContext=False), "")
    with pytest.raises(ValueError, match="configuration options"):
        RealtimeConnection(config, Start(threadId="t", outputModality="audio", version="v1",
            transport={"type": "existingCall", "callId": "rtc_owned"}, includeStartupContext=False, prompt=None), "")
    accepted = RealtimeConnection(config, Start(threadId="t", outputModality="audio",
        transport={"type": "webrtc", "sdp": "offer"}), "")
    assert accepted.version == "v1" and accepted.session["audio"]["output"]["voice"] == "cove"
    from backend.realtime.prompts import backend_prompt
    assert backend_prompt(Start(threadId="t", outputModality="audio", prompt=None), config) == "configured prompt"
    assert backend_prompt(Start(threadId="t", outputModality="audio", prompt=None), replace(config, prompt="")) == ""
    assert backend_prompt(Start(threadId="t", outputModality="audio"), replace(config, prompt="")).startswith("## Identity, tone, and role")
    normalized = Start.model_validate({"threadId": "t", "outputModality": "audio", "transport": None, "clientManagedHandoffs": None})
    assert normalized.transport.type == "websocket" and normalized.client_managed_handoffs is False


def test_provider_capture_uses_original_selection_auth_proxy_and_never_publishes_secrets(monkeypatch):
    from backend.realtime import session as module
    config = AppConfig(llm=LLMSettings(api_key="base-provider-secret", provider="base", base_url="https://base.example/v1", wire_api="anthropic"))
    spec = ProviderAdapterSpec(provider_id="original-provider", model_id="original-model", api="openai-responses",
        api_key="original-provider-secret", base_url="https://original.example/v1", headers={"x-runtime-auth": "actual-header-secret"},
        auth_header=True, proxy_mode="disabled", max_tokens=0)
    resolved = []
    def resolve(provider, model): resolved.append((provider, model)); return spec
    provider_reads = []
    runtime = SimpleNamespace(get_provider=lambda provider: provider_reads.append(provider) or SimpleNamespace(configured=True),
        provider_payload=lambda provider, model: {"base_url": "https://original.example/v1", "wire_api": "responses", "models_source": "extension"},
        _provider_aws_config=lambda provider: None,
        get_model=lambda provider, model: SimpleNamespace(api="openai-responses", base_url="https://original.example/v1"), resolve_adapter_spec=resolve)
    session = SimpleNamespace(conversation_repo=SimpleNamespace(get_conversation_summary=lambda _owner: SimpleNamespace(
        model_selection={"provider": "original-provider", "model": "original-model"})),
        session_lifecycle=SimpleNamespace(workspace_root_for_conversation=lambda _conversation: "original-workspace"),
        _model_runtime_for_conversation=lambda _owner: runtime)
    monkeypatch.setattr(module, "load_config", lambda **_kwargs: config)
    public = project_capabilities(session, "original-thread")
    assert public["configured"] and not resolved and not provider_reads
    assert not any(secret in json.dumps(public) for secret in ("base-provider-secret", "original-provider-secret", "actual-header-secret"))
    captured = capture_config(session, "original-thread")
    assert provider_reads == ["original-provider"]
    assert resolved == [("original-provider", "original-model")]
    assert captured.base_url == "https://original.example/v1" and captured.proxy_mode == "disabled"
    assert captured.headers == {"x-runtime-auth": "actual-header-secret", "Authorization": "Bearer original-provider-secret"}


@pytest.mark.parametrize("provider,wire_api,models_source,aws,endpoint,configured", [
    ("custom", "responses", "settings", None, None, True),
    ("custom", "anthropic", "settings", None, None, False),
    ("Removed-Provider", "", "unavailable", None, None, False),
    ("custom", "responses", "settings", {"region": "us-east-1"}, None, False),
    ("custom", "anthropic", "settings", None, "http://127.0.0.1:8091/v1", True),
])
def test_capability_projection_reuses_selected_snapshot_without_startup_or_credentials(
    monkeypatch, provider, wire_api, models_source, aws, endpoint, configured,
):
    from backend.realtime import session as module

    settings = {"llm": {provider: {"aws": aws}}, "experimental_realtime_ws_base_url": endpoint}
    config = AppConfig(llm=LLMSettings(api_key="unrelated-provider-secret", provider="openai",
        base_url="https://unrelated.example/v1", default_headers=(("Authorization", "unrelated-header-secret"),)),
        config_layer_stack=SimpleNamespace(effective_config=lambda: settings))
    session = SimpleNamespace(_model_runtime_for_conversation=lambda owner: None)
    selected = {"provider": provider, "base_url": "https://selected.example/v1" if wire_api else "",
        "wire_api": wire_api, "models_source": models_source}
    monkeypatch.setattr(module, "load_config", lambda **kwargs: pytest.fail("The captured metadata must not reload config"))
    monkeypatch.setattr(module, "capture_config", lambda *_args, **_kwargs: pytest.fail("A projection must not prepare a realtime start"))

    public = project_capabilities(session, "original-thread", config=config, model_selection=selected)

    assert public["configured"] is configured
    assert public["transports"] == (["websocket"] if configured else [])
    assert public["enabled"] is True
    assert "headers" not in public
    assert "secret" not in json.dumps(public)


def test_actual_realtime_capture_rejects_removed_provider_without_borrowing_global_auth(monkeypatch):
    from backend.realtime import session as module

    config = AppConfig(llm=LLMSettings(api_key="unrelated-provider-secret", provider="openai",
        base_url="https://unrelated.example/v1", wire_api="responses"))
    runtime = SimpleNamespace(get_provider=lambda _provider: None, get_model=lambda _provider, _model: None,
        resolve_adapter_spec=lambda *_args: pytest.fail("A removed provider has no adapter specification"))
    session = SimpleNamespace(conversation_repo=SimpleNamespace(get_conversation_summary=lambda _owner: SimpleNamespace(
        model_selection={"provider": "Removed-Provider", "model": "removed-model"})),
        session_lifecycle=SimpleNamespace(workspace_root_for_conversation=lambda _conversation: "original-workspace"),
        _model_runtime_for_conversation=lambda _owner: runtime)
    monkeypatch.setattr(module, "load_config", lambda **_kwargs: config)

    with pytest.raises(ValueError, match="selected provider is unavailable"):
        capture_config(session, "original-thread")


@pytest.mark.asyncio
async def test_endpoint_projection_does_not_replace_actual_start_authentication(monkeypatch):
    from backend.realtime import session as module

    config = AppConfig(llm=LLMSettings(api_key="", provider="openai",
        base_url="https://selected.example/v1", wire_api="responses"))
    conversation = SimpleNamespace(archived=False, model_selection={"provider": "openai", "model": "text-model"})
    owner = SimpleNamespace(realtime_runtime=None)
    session = SimpleNamespace(conversation_repo=SimpleNamespace(get_conversation=lambda _owner: conversation,
        get_conversation_summary=lambda _owner: conversation),
        session_lifecycle=SimpleNamespace(workspace_root_for_conversation=lambda _conversation: "original-workspace"),
        _model_runtime_for_conversation=lambda _owner: None)
    monkeypatch.setattr(module, "load_config", lambda **_kwargs: config)
    monkeypatch.setattr(module, "thread_runtime", lambda _session, _owner: owner)
    selected = {"provider": "openai", "base_url": config.llm.base_url, "wire_api": "responses", "models_source": "settings"}

    assert project_capabilities(session, "original-thread", config=config, model_selection=selected)["configured"] is True
    with pytest.raises(ValueError, match="no configured realtime endpoint/authentication"):
        await start_runtime(session, Start(threadId="original-thread", outputModality="audio"))
    assert owner.realtime_runtime is None


@pytest.mark.asyncio
async def test_existing_call_joins_original_sideband_without_changing_session_configuration():
    async with peer() as remote:
        connection = RealtimeConnection(RealtimeConfig(remote.base_url, {}, version="v3", voice="marin", session_type="transcription"),
            Start(threadId="original", outputModality="audio", version="v3", includeStartupContext=False,
                transport={"type": "existingCall", "callId": "rtc_original"}), "unused")
        await connection.open()
        try:
            assert urlsplit(remote.request.path).path == "/v1/live/rtc_original"
            assert not remote.messages
            await connection.text("original thread context", "developer")
            await until(lambda: len(remote.messages) == 1)
            assert remote.messages[0] == {"type": "session.context.append", "content": [{"type": "input_text", "text": "original thread context"}]}
        finally:
            await connection.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("version", ["v1", "v3"])
async def test_actual_webrtc_http_offer_and_original_call_sideband(version):
    requests = []
    async def http_peer(reader, writer):
        raw_headers = await reader.readuntil(b"\r\n\r\n")
        header_lines = raw_headers.decode().split("\r\n")
        headers = {name.lower(): value.strip() for name, value in (line.split(":", 1) for line in header_lines[1:] if ":" in line)}
        body = await reader.readexactly(int(headers["content-length"]))
        requests.append((header_lines[0], headers, body))
        answer = b"v=0\r\nactual-loopback-answer"
        writer.write(b"HTTP/1.1 201 Created\r\nLocation: /v1/realtime/calls/rtc_actual\r\nContent-Type: application/sdp\r\nContent-Length: "
            + str(len(answer)).encode() + b"\r\nConnection: close\r\n\r\n" + answer)
        await writer.drain()
        writer.close()
        await writer.wait_closed()
    async with peer() as remote:
        server = await asyncio.start_server(http_peer, "127.0.0.1", 0)
        async with server:
            base = f"http://127.0.0.1:{server.sockets[0].getsockname()[1]}/v1?deployment=fixture"
            params = Start(threadId="original-thread", outputModality="audio", version=version,
                transport={"type": "webrtc", "sdp": "v=0\r\nactual-offer"})
            config = RealtimeConfig(remote.base_url, {"Authorization": "Bearer original-call-auth"}, version=version, call_base_url=base)
            connection = RealtimeConnection(config, params, "actual session instructions")
            await connection.open()
            try:
                assert connection.sdp == "v=0\r\nactual-loopback-answer"
                method, headers, body = requests[0]
                verb, target, protocol = method.split()
                call_url = urlsplit(target)
                assert verb == "POST" and protocol == "HTTP/1.1"
                assert call_url.path == f"/v1/{'live' if version == 'v3' else 'realtime/calls'}"
                assert parse_qs(call_url.query) == {"deployment": ["fixture"], **(
                    {"intent": ["quicksilver"], "architecture": ["avas"]} if version == "v1" else {})}
                assert headers["authorization"] == "Bearer original-call-auth"
                assert b'actual-offer' in body and b'actual session instructions' in body
                assert b'name="sdp"' in body and b'name="session"' in body
                parsed = urlsplit(remote.request.path)
                if version == "v3":
                    assert parsed.path == "/v1/live/rtc_actual" and not remote.messages
                else:
                    assert parse_qs(parsed.query)["call_id"] == ["rtc_actual"]
                    await until(lambda: bool(remote.messages))
                    assert remote.messages[0]["type"] == "session.update"
            finally:
                await connection.close()


@pytest.mark.asyncio
async def test_v3_response_item_prefix_bem_channel_and_speakable_chunk_bounds():
    async with peer("v3") as remote:
        params = Start(threadId="A", outputModality="audio", version="v3", codexResponsesAsItems=True,
            codexResponseItemPrefix="Original executor", codexResponseHandoffMode="bemTags",
            codexResponseHandoffChannelPrefixes={"final": ["<final>"]})
        connection = RealtimeConnection(RealtimeConfig(remote.base_url, {}, version="v3"), params, "")
        await connection.open()
        try:
            await connection.handoff("delegation-A", "<final>" + "中文" * 900, final=True)
            await until(lambda: len(remote.messages) > 1)
            values = remote.messages[1:]
            assert all(value["type"] == "session.context.append" and value["channel"] == "speakable" for value in values)
            texts = [value["content"][0]["text"] for value in values]
            assert "".join(texts).startswith("Original executor\n\n<final>")
            assert all(len(text.encode()) <= 500 for text in texts)
            assert len("".join(texts).encode()) <= 4000
        finally:
            await connection.close()


@pytest.mark.asyncio
async def test_v2_real_function_item_admission_output_and_response_queue():
    async with peer() as remote:
        committed, emitted, admissions = [], [], []
        async def emit(payload): emitted.append(payload)
        async def commit(item): committed.append(item)
        async def delegate(prompt, record): admissions.append((prompt, record))
        async def record_tail(text, identity): committed.append({"tail": text, "identity": identity})
        service = RealtimeRuntime(RealtimeConfig(remote.base_url, {}), Start(threadId="A", outputModality="audio"),
            emit=emit, commit=commit, delegate=delegate, record_tail=record_tail, track_admission=lambda _task: None,
            startup_context="", active_changed=lambda: None)
        service.launch()
        await until(lambda: service.started)
        try:
            await remote.socket.send(json.dumps({"type": "conversation.item.done", "item": {"type": "function_call", "id": "call-item",
                "call_id": "call-real", "name": "background_agent", "arguments": '{"prompt":"Read original file"}'}}))
            await until(lambda: len(admissions) == 1)
            prompt, record = admissions[0]
            assert prompt == "Read original file" and record.identity == "call-real"
            await service.observe_backend_event("item.completed", {"conversation_id": "A", "message_id": record.assistant_message_id, "turn_id": "real-turn",
                "item": {"id": "process", "type": "agent_message", "source": "commentary", "text": "reading"}})
            assert not record.final_sent
            await service._receive({"type": "response.created", "response": {"id": "voice-answer"}})
            await service.observe_backend_event("item.completed", {"conversation_id": "A", "message_id": record.assistant_message_id, "turn_id": "real-turn",
                "item": {"id": "actual-final", "type": "agent_message", "source": "model_final", "text": "File actually read"}})
            assert not record.final_sent
            await service.observe_backend_event("done", {"conversation_id": "A", "message_id": record.assistant_message_id, "turn_id": "real-turn", "status": "completed"})
            await until(lambda: any(value.get("item", {}).get("type") == "function_call_output" for value in remote.messages))
            assert not any(value["type"] == "response.create" for value in remote.messages)
            await service._receive({"type": "response.done", "response": {"id": "voice-answer"}})
            await until(lambda: any(value["type"] == "response.create" for value in remote.messages))
            assert any(value.get("item", {}).get("content", [{}])[0].get("text") == "[BACKEND] File actually read" for value in remote.messages)
            promoted = next(item for item in committed if item["type"] == "bemItemPromoted")
            assert (promoted["turnId"], promoted["itemId"]) == ("real-turn", "actual-final")
            assert emitted[-1]["type"] == "thread/realtime/item/completed"
            assert not any("audio" in item for item in committed)
        finally:
            await service.aclose()


class FinalModel(LLMAdapter):
    model = "isolated-script-model"
    def __init__(self):
        self.inputs = []
        self.requests = []
        self.owner = None
        self.gate = None
    async def stream_chat(self, messages, tools=None, metadata=None):
        self.requests.append((metadata, messages))
        # The same provider also serves independently owned memory work. Only
        # this actual thread's requests belong to the voice query gate/count.
        if metadata["session_id"] == self.owner:
            self.inputs.append(messages)
            if self.gate is not None:
                await self.gate.wait()
        yield StreamEvent(StreamEventType.TEXT_CHUNK, content="Actual backing query completed.", phase="final_answer")
        yield StreamEvent(StreamEventType.DONE, finish_reason="stop", end_turn=True)
    async def simple_chat(self, messages, *, max_tokens=None): return "unused"


@pytest.mark.asyncio
async def test_actual_thread_owner_query_timeline_cold_read_and_stop_after_switch(tmp_path, monkeypatch):
    monkeypatch.setattr("backend.workspace.trust.is_workspace_trusted", lambda _root: True)
    from backend.realtime import session as module
    from backend.ws import agent_runner
    from backend.conversations.repository import ConversationRepository
    async with peer() as remote:
        config = AppConfig(llm=LLMSettings(api_key="", provider="custom", base_url=remote.base_url,
            model="isolated-script-model", wire_api="chat"))
        model = FinalModel()
        monkeypatch.setattr(module, "load_config", lambda **_: config)
        monkeypatch.setattr(agent_runner, "load_config", lambda **_: config)
        monkeypatch.setattr(agent_runner, "_get_or_create_session_llm", lambda *_args, **_kwargs: model)
        connection = _connection(tmp_path, "realtime-real-owner")
        connection.update(config=config, llm=model)
        manager = WebSocketManager()
        session, _ = await manager.connect(**connection)
        monkeypatch.setattr(session, "_model_runtime_for_conversation", lambda _owner: None)
        monkeypatch.setattr(session, "_resolve_available_models", lambda *_args: [])
        monkeypatch.setattr(session, "_resolve_llm_provider", lambda *_args: "custom")
        monkeypatch.setattr(session, "_conversation_tool_registry", lambda *_args, **_kwargs: session.tool_registry)
        first = session.conversation_repo.create_conversation(workspace_root=str(tmp_path), permission_mode="bypass", memory_mode="disabled")
        second = session.conversation_repo.create_conversation(workspace_root=str(tmp_path), permission_mode="bypass", memory_mode="disabled")
        model.owner = first.id
        session.active_conversation_id = first.id
        captured = RealtimeConfig(remote.base_url, {"Authorization": "Bearer isolated-realtime"}, configured=True)
        monkeypatch.setattr(module, "capture_config", lambda *_args, **_kwargs: captured)
        try:
            await session.command_dispatcher._dispatch_client_command(UserCommand(type="thread/realtime/start", data={
                "threadId": first.id, "conversation_id": first.id, "outputModality": "audio", "flushTranscriptTailOnSessionEnd": True,
                "client_command_id": "live-start"}), session.connection_generation)
            owner = thread_runtime(session, first.id)
            await until(lambda: owner.realtime_runtime.started)
            session.active_conversation_id = second.id
            await remote.socket.send(json.dumps({"type": "conversation.item.input_audio_transcription.completed", "transcript": "Run the original task"}))
            await remote.socket.send(json.dumps({"type": "conversation.item.done", "item": {"type": "function_call", "id": "original-call",
                "call_id": "original-handoff", "name": "background_agent", "arguments": '{"prompt":"Run the original task"}'}}))
            await until(lambda: any(value.get("item", {}).get("type") == "function_call_output" for value in remote.messages), seconds=30)
            assert len(model.inputs) == 1
            assert any(message.role == "developer" and "Realtime conversation started." in message.content for message in model.inputs[0])
            assert any("Run the original task" in message.content for message in model.inputs[0])
            assert session.active_conversation_id == second.id
            assert session.conversation_repo.get_conversation(second.id).transcript == []
            original_service = owner.realtime_runtime
            manager.disconnect(session.session_id, connection_generation=session.connection_generation)
            await remote.socket.send(json.dumps({"type": "conversation.item.input_audio_transcription.completed", "transcript": "speech while the renderer was disconnected"}))
            await until(lambda: original_service.last_user_item_id != original_service.last_handoff_user_item_id)
            reconnect = _connection(tmp_path / "reconnect", "realtime-real-owner")
            restored, _ = await manager.connect(**reconnect)
            assert restored is session and owner.realtime_runtime is original_service and original_service.active
            await until(lambda: session.running_agent_task_for(first.id) is None)
            model.gate = asyncio.Event()
            await remote.socket.send(json.dumps({"type": "conversation.item.input_audio_transcription.completed", "transcript": "Second voice request"}))
            await remote.socket.send(json.dumps({"type": "conversation.item.done", "item": {"type": "function_call", "id": "second-call",
                "call_id": "second-handoff", "name": "background_agent", "arguments": '{"prompt":"Second voice request"}'}}))
            await until(lambda: len(model.inputs) == 2, seconds=30)
            await remote.socket.send(json.dumps({"type": "conversation.item.input_audio_transcription.completed", "transcript": "Additional unsubmitted user speech"}))
            await until(lambda: original_service.last_user_item_id != original_service.last_handoff_user_item_id)
            await session.command_dispatcher._dispatch_client_command(UserCommand(type="thread/realtime/appendAudio", data={
                "threadId": first.id, "conversation_id": first.id, "audio": {"data": "AAAA", "sampleRate": 24000, "numChannels": 1}}), session.connection_generation)
            async with asyncio.timeout(5):
                await session.command_dispatcher._dispatch_client_command(UserCommand(type="thread/realtime/stop", data={
                    "threadId": first.id, "conversation_id": first.id, "client_command_id": "live-stop"}), session.connection_generation)
            assert not owner.realtime_runtime.active and owner.realtime_runtime.task.done()
            assert session.running_agent_task_for(first.id) is not None
            model.gate.set()
            await until(lambda: session.running_agent_task_for(first.id) is None, seconds=30)
            assert len(model.inputs) == 2
            cold = ConversationRepository(session.conversation_repo._base_dir).get_conversation(first.id)
            facts = [block["item"] for message in cold.transcript for block in message.get("blocks", []) if block["type"] == "realtime"]
            assert any(item["type"] == "bemItemPromoted" for item in facts)
            assert facts[-1]["type"] == "realtimeSessionClosed"
            assert sum(message["content"] == "Actual backing query completed." for message in cold.transcript) == 2, cold.transcript
            tail = next(message for message in cold.context_snapshot["history"] if message.get("content_kind") == "realtime_conversation.delegation")
            assert "Additional unsubmitted user speech" in tail["content"]
            assert not tail.get("is_user_input", False) and tail["private_model_only"]
            assert not any("<realtime_delegation>" in message["content"] for message in cold.transcript)
            await session.event_outbox.drain_delivery()
            assert not any(event.get("command") == "thread/realtime/appendAudio" for event in connection["websocket"].sent)
            assert is_non_replayable_event_type("thread/realtime/outputAudio/delta")
            assert not any(command.type.startswith("thread/realtime/") for command in session.run_manager.durable_client_commands.pending_client_commands())
        finally:
            if model.gate is not None:
                model.gate.set()
            await _release_session(session)


def test_late_setup_reuses_durable_private_tail_once_after_cold_history_restore():
    from backend.agent.context import ContextBuilder
    from backend.agent.run_context import RunContext
    from backend.realtime.protocol import transcript_tail_fragment
    identity = "019a17a0-0203-7000-8000-000000000001"
    text = transcript_tail_fragment("assistant: no additional user action\nuser: real final words")
    first = ContextBuilder()
    first.append_realtime_transcript_tail(text, identity)
    cold = ContextBuilder()
    cold.load_snapshot(first.export_snapshot())
    run = RunContext(realtime_history_fragments=[(identity, text)])
    cold._tool_execution_context = SimpleNamespace(run_context=run)
    cold._sync_realtime_world_state()
    messages = [message for message in cold.export_snapshot()["history"] if message.get("content_kind") == "realtime_conversation.delegation"]
    assert len(messages) == 1 and run.realtime_history_fragments == []
    assert messages[0]["role"] == "user" and messages[0]["private_model_only"]
    assert not messages[0].get("is_user_input", False)


@pytest.mark.asyncio
async def test_realtime_end_context_waits_for_terminal_speech_commit_and_never_infers():
    async with peer() as remote:
        entered, persisted = asyncio.Event(), asyncio.Event()
        committed, emitted, admissions = [], [], []
        async def commit(item): committed.append(item)
        async def emit(event): emitted.append(event)
        async def record_tail(text, identity):
            entered.set()
            await persisted.wait()
            committed.append({"tail": text, "identity": identity})
        async def delegate(_prompt, _record): raise AssertionError("A terminal tail must not start inference")
        service = RealtimeRuntime(RealtimeConfig(remote.base_url, {}),
            Start(threadId="original", outputModality="audio", flushTranscriptTailOnSessionEnd=True),
            emit=emit, commit=commit, delegate=delegate, record_tail=record_tail,
            track_admission=admissions.append, startup_context="", active_changed=lambda: None)
        service.launch()
        await until(lambda: service.started)
        await remote.socket.send(json.dumps({"type": "conversation.item.input_audio_transcription.completed", "transcript": "actual terminal speech"}))
        await until(lambda: bool(service.transcript_tail))
        closing = asyncio.create_task(service.aclose())
        try:
            await asyncio.wait_for(entered.wait(), 5)
            assert not service.active and service.context_active
            assert not any(event["type"] == "thread/realtime/closed" for event in emitted)
            persisted.set()
            await closing
            assert not service.context_active and admissions == []
            assert any("actual terminal speech" in item.get("tail", "") for item in committed)
            assert emitted[-1]["type"] == "thread/realtime/closed" and emitted[-1]["reason"] == "requested"
        finally:
            persisted.set()
            await closing


def test_session_summary_and_lightweight_capability_updates_include_realtime_projection(tmp_path):
    from backend.permissions.context import PermissionContext
    from backend.tools.registry import ToolRegistry
    from backend.tools.toolsets import ToolsetPolicy
    from backend.ws.handler import WebSocketSession

    selection = {"provider": "custom", "base_url": "https://anthropic.example/v1", "wire_api": "anthropic", "models_source": "settings"}
    owner = SimpleNamespace(
        session_id="realtime-owner",
        active_conversation_id="",
        config=AppConfig(llm=LLMSettings(api_key="", provider="custom", base_url="https://anthropic.example/v1", wire_api="anthropic")),
        tool_registry=ToolRegistry(),
        _mcp_registry_version_snapshot=0,
        permission_checker=None,
        permission_context=PermissionContext(mode="confirm"),
        session_lifecycle=SimpleNamespace(workspace_root_for_conversation=lambda: tmp_path),
        refresh_tool_registry_if_mcp_changed=lambda **_kwargs: False,
        runtime_toolset_policy=lambda *args, **kwargs: ToolsetPolicy(),
        _llm_selection_payload=lambda **_kwargs: dict(selection),
        _provider_capabilities_payload=lambda *_: {},
        _runtime_permission_payload=lambda: {},
        _model_runtime_for_conversation=lambda _cid: None,
    )

    initial_summary = WebSocketSession.runtime_capability_summary(owner)
    assert initial_summary["realtime"]["enabled"] is True
    assert initial_summary["realtime"]["configured"] is False
    assert initial_summary["realtime"]["transports"] == []

    selection.update(provider="openai", base_url="https://api.openai.com/v1", wire_api="responses", models_source="settings")
    updated = WebSocketSession.runtime_capability_snapshot(owner, config_snapshot=owner.config, include_catalogs=False)
    assert "skills" not in updated
    assert updated["realtime"]["enabled"] is True
    assert updated["realtime"]["configured"] is True
    assert updated["realtime"]["transports"] == ["websocket"]


def test_realtime_delegation_fragment_bounds_utf8_and_xml_entities():
    from backend.realtime.protocol import handoff_delegation_fragment

    fragment = handoff_delegation_fragment("pick <amber & gold>", "user: earlier <blue>\nassistant: noted & saved")
    assert "<realtime_delegation>" in fragment
    assert "<input>pick &lt;amber &amp; gold&gt;</input>" in fragment
    assert "<transcript_delta>user: earlier &lt;blue&gt;\nassistant: noted &amp; saved</transcript_delta>" in fragment

    no_delta = handoff_delegation_fragment("just prompt", "")
    assert "<transcript_delta>" not in no_delta

    oversized = handoff_delegation_fragment("p", ("<" + "测" * 20) * 150)
    delta_inner = oversized.split("<transcript_delta>", 1)[1].split("</transcript_delta>", 1)[0]
    assert len(delta_inner.encode("utf-8")) <= 4096
    assert delta_inner.startswith("…")
    assert "&lt;" not in delta_inner or not delta_inner.startswith("lt;")


@pytest.mark.asyncio
async def test_realtime_handoff_carries_prior_transcript_and_preserves_tail_on_failure(tmp_path, monkeypatch):
    monkeypatch.setattr("backend.workspace.trust.is_workspace_trusted", lambda _root: True)
    from backend.realtime import session as module
    from backend.ws import agent_runner
    from backend.conversations.repository import ConversationRepository

    async with peer() as remote:
        # 1. Verify failed delegate() does not clear transcript_tail
        async def failing_delegate(_prompt, _delegation):
            raise RuntimeError("injected handoff admission failure")

        failing_rt = RealtimeRuntime(
            RealtimeConfig(remote.base_url, {}),
            Start(threadId="fail-thread", outputModality="audio"),
            emit=lambda _p: asyncio.sleep(0),
            commit=lambda _i: asyncio.sleep(0),
            delegate=failing_delegate,
            record_tail=lambda _t, _i: asyncio.sleep(0),
            track_admission=lambda _t: None,
            startup_context="",
            active_changed=lambda: None,
        )
        failing_rt.launch()
        await until(lambda: failing_rt.started)
        try:
            await remote.socket.send(json.dumps({
                "type": "conversation.item.input_audio_transcription.completed",
                "transcript": "KEEP_THIS_PRIOR_SPEECH",
            }))
            await until(lambda: len(failing_rt.transcript_tail) == 1)
            await remote.socket.send(json.dumps({
                "type": "conversation.item.done",
                "item": {
                    "type": "function_call",
                    "id": "fail-call",
                    "call_id": "fail-handoff",
                    "name": "background_agent",
                    "arguments": '{"prompt":"RUN_FAIL"}',
                },
            }))
            await until(lambda: not failing_rt.admissions)
            assert any(item["text"] == "KEEP_THIS_PRIOR_SPEECH" for item in failing_rt.transcript_tail)
        finally:
            await failing_rt.aclose()

    # 2. End-to-end WS + start_runtime + FinalModel verifying prior transcript enters model request cleanly
    async with peer() as remote:
        config = AppConfig(llm=LLMSettings(api_key="", provider="custom", base_url=remote.base_url,
            model="isolated-script-model", wire_api="chat"))
        model = FinalModel()
        monkeypatch.setattr(module, "load_config", lambda **_: config)
        monkeypatch.setattr(agent_runner, "load_config", lambda **_: config)
        monkeypatch.setattr(agent_runner, "_get_or_create_session_llm", lambda *_args, **_kwargs: model)
        connection = _connection(tmp_path, "realtime-prior-context")
        connection.update(config=config, llm=model)
        manager = WebSocketManager()
        session, _ = await manager.connect(**connection)
        monkeypatch.setattr(session, "_model_runtime_for_conversation", lambda _owner: None)
        monkeypatch.setattr(session, "_resolve_available_models", lambda *_args: [])
        monkeypatch.setattr(session, "_resolve_llm_provider", lambda *_args: "custom")
        monkeypatch.setattr(session, "_conversation_tool_registry", lambda *_args, **_kwargs: session.tool_registry)
        conv = session.conversation_repo.create_conversation(workspace_root=str(tmp_path), permission_mode="bypass", memory_mode="disabled")
        model.owner = conv.id
        session.active_conversation_id = conv.id
        monkeypatch.setattr(module, "capture_config", lambda *_args, **_kwargs:
            RealtimeConfig(remote.base_url, {"Authorization": "Bearer isolated-realtime"}, configured=True))
        try:
            await session.command_dispatcher._dispatch_client_command(UserCommand(type="thread/realtime/start", data={
                "threadId": conv.id, "conversation_id": conv.id, "outputModality": "audio", "flushTranscriptTailOnSessionEnd": True,
                "client_command_id": "live-prior-start"}), session.connection_generation)
            owner = thread_runtime(session, conv.id)
            await until(lambda: owner.realtime_runtime.started)
            await remote.socket.send(json.dumps({
                "type": "conversation.item.input_audio_transcription.completed",
                "transcript": "R9_PRIOR_CONTEXT <amber & gold>",
            }))
            await remote.socket.send(json.dumps({
                "type": "response.output_audio_transcript.done",
                "transcript": "R9_PRIOR_ASSISTANT: noted",
            }))
            await until(lambda: len(owner.realtime_runtime.transcript_tail) == 2)
            await remote.socket.send(json.dumps({
                "type": "conversation.item.input_audio_transcription.completed",
                "transcript": "R9_HANDOFF: read evidence",
            }))
            await until(lambda: len(owner.realtime_runtime.transcript_tail) == 3)
            handoff_pkt = {
                "type": "conversation.item.done",
                "item": {
                    "type": "function_call",
                    "id": "call-prior-1",
                    "call_id": "handoff-prior-1",
                    "name": "background_agent",
                    "arguments": '{"prompt":"R9_HANDOFF: read evidence"}',
                },
            }
            await remote.socket.send(json.dumps(handoff_pkt))
            await remote.socket.send(json.dumps(handoff_pkt))
            await until(lambda: any(v.get("item", {}).get("call_id") == "handoff-prior-1" for v in remote.messages), seconds=30)
            await until(lambda: session.running_agent_task_for(conv.id) is None, seconds=30)

            assert len(model.inputs) == 1
            joined = "\n".join(str(m.content) for m in model.inputs[0] if m.role == "user")
            assert "<realtime_delegation>" in joined
            assert "<input>R9_HANDOFF: read evidence</input>" in joined
            assert "R9_PRIOR_CONTEXT &lt;amber &amp; gold&gt;" in joined
            assert "R9_PRIOR_ASSISTANT: noted" in joined
            assert joined.index("R9_PRIOR_CONTEXT") < joined.index("R9_PRIOR_ASSISTANT")

            # Stop session with no new speech: tail flush must not re-inject already-handed-off items
            await session.command_dispatcher._dispatch_client_command(UserCommand(type="thread/realtime/stop", data={
                "threadId": conv.id, "conversation_id": conv.id, "client_command_id": "live-prior-stop"}), session.connection_generation)
            cold = ConversationRepository(session.conversation_repo._base_dir).get_conversation(conv.id)
            assert not any("<realtime_delegation>" in m.get("content", "") for m in cold.transcript)
            tail_items = [m for m in cold.context_snapshot["history"] if m.get("content_kind") == "realtime_conversation.delegation"]
            assert tail_items == []
        finally:
            await _release_session(session)


@pytest.mark.asyncio
@pytest.mark.parametrize("version", ["v2", "v3"])
async def test_realtime_active_steer_acknowledges_and_emits_unique_final_and_promotion(tmp_path, monkeypatch, version):
    monkeypatch.setattr("backend.workspace.trust.is_workspace_trusted", lambda _root: True)
    from backend.realtime import session as module
    from backend.ws import agent_runner
    from backend.conversations.repository import ConversationRepository

    async with peer(version) as remote:
        config = AppConfig(llm=LLMSettings(api_key="", provider="custom", base_url=remote.base_url,
            model="isolated-script-model", wire_api="chat"))
        model = FinalModel()
        model.gate = asyncio.Event()
        monkeypatch.setattr(module, "load_config", lambda **_: config)
        monkeypatch.setattr(agent_runner, "load_config", lambda **_: config)
        monkeypatch.setattr(agent_runner, "_get_or_create_session_llm", lambda *_args, **_kwargs: model)
        connection = _connection(tmp_path, f"realtime-steer-{version}")
        connection.update(config=config, llm=model)
        manager = WebSocketManager()
        session, _ = await manager.connect(**connection)
        monkeypatch.setattr(session, "_model_runtime_for_conversation", lambda _owner: None)
        monkeypatch.setattr(session, "_resolve_available_models", lambda *_args: [])
        monkeypatch.setattr(session, "_resolve_llm_provider", lambda *_args: "custom")
        monkeypatch.setattr(session, "_conversation_tool_registry", lambda *_args, **_kwargs: session.tool_registry)
        conv = session.conversation_repo.create_conversation(workspace_root=str(tmp_path), permission_mode="bypass", memory_mode="disabled")
        model.owner = conv.id
        session.active_conversation_id = conv.id
        monkeypatch.setattr(module, "capture_config", lambda *_args, **_kwargs:
            RealtimeConfig(remote.base_url, {"Authorization": "Bearer isolated-realtime"}, version=version, configured=True))
        try:
            await session.command_dispatcher._dispatch_client_command(UserCommand(type="thread/realtime/start", data={
                "threadId": conv.id, "conversation_id": conv.id, "version": version, "outputModality": "audio",
                "client_command_id": "live-steer-start"}), session.connection_generation)
            owner = thread_runtime(session, conv.id)
            rt = owner.realtime_runtime
            await until(lambda: rt.started)

            first_pkt = (
                {"type": "delegation.created", "item": {"type": "delegation", "target": "client", "id": "del-first",
                    "content": [{"type": "input_text", "text": "FIRST_TASK"}]}}
                if version == "v3"
                else {"type": "conversation.item.done", "item": {"type": "function_call", "id": "fc-1",
                    "call_id": "del-first", "name": "background_agent", "arguments": '{"prompt":"FIRST_TASK"}'}}
            )
            await remote.socket.send(json.dumps(first_pkt))
            await until(lambda: len(model.inputs) == 1)

            steer_pkt = (
                {"type": "delegation.created", "item": {"type": "delegation", "target": "client", "id": "del-steer",
                    "content": [{"type": "input_text", "text": "STEER_AMBER"}]}}
                if version == "v3"
                else {"type": "conversation.item.done", "item": {"type": "function_call", "id": "fc-2",
                    "call_id": "del-steer", "name": "background_agent", "arguments": '{"prompt":"STEER_AMBER"}'}}
            )
            await remote.socket.send(json.dumps(steer_pkt))
            await until(lambda: len(rt.delegations) == 2 and not rt.admissions)

            if version == "v2":
                # Steered second handoff must receive immediate steer ack + response.create BEFORE turn completes
                await until(lambda: any(
                    m.get("item", {}).get("type") == "function_call_output"
                    and m.get("item", {}).get("call_id") == "del-steer"
                    and "steer the previous background agent task" in m.get("item", {}).get("output", "")
                    for m in remote.messages
                ))
                assert any(m.get("type") == "response.create" for m in remote.messages)
                assert rt.active_handoff_id == "del-first"
            else:
                assert rt.active_handoff_id == "del-steer"

            model.gate.set()
            await until(lambda: session.running_agent_task_for(conv.id) is None, seconds=30)
            await until(lambda: all(d.final_sent for d in rt.delegations))

            if version == "v2":
                finals = [
                    m for m in remote.messages
                    if m.get("item", {}).get("type") == "function_call_output"
                    and "Background agent finished" in m.get("item", {}).get("output", "")
                ]
                assert [m["item"]["call_id"] for m in finals] == ["del-first"]
                backend_msgs = [
                    m for m in remote.messages
                    if m.get("item", {}).get("type") == "message"
                    and "[BACKEND]" in json.dumps(m)
                ]
                assert len(backend_msgs) == 1
            else:
                appends = [m for m in remote.messages if m.get("type") == "delegation.context.append"]
                assert appends
                assert all(m.get("delegation_item_id") == "del-steer" for m in appends)

            cold = ConversationRepository(session.conversation_repo._base_dir).get_conversation(conv.id)
            promotions = [
                b["item"]
                for msg in cold.transcript
                for b in msg.get("blocks", [])
                if b.get("type") == "realtime" and b["item"].get("type") == "bemItemPromoted"
            ]
            assert len(promotions) == 1
        finally:
            model.gate.set()
            await _release_session(session)


@pytest.mark.asyncio
async def test_invalid_realtime_start_preserves_active_session_across_public_commands(tmp_path, monkeypatch):
    monkeypatch.setattr("backend.workspace.trust.is_workspace_trusted", lambda _root: True)
    from backend.realtime import session as module
    from websockets.asyncio.server import serve

    conns = []
    disconnected = []

    async def receive(socket):
        record = {"messages": [], "closed": False}
        conns.append(record)
        try:
            async for raw in socket:
                record["messages"].append(json.loads(raw))
        finally:
            record["closed"] = True
            disconnected.append(record)

    async with serve(receive, "127.0.0.1", 0) as server:
        base_url = f"http://127.0.0.1:{server.sockets[0].getsockname()[1]}/v1"
        config = AppConfig(llm=LLMSettings(api_key="", provider="custom", base_url=base_url,
            model="isolated-script-model", wire_api="chat"))
        connection = _connection(tmp_path, "realtime-start-validation-keeps-active")
        connection.update(config=config)
        manager = WebSocketManager()
        session, _ = await manager.connect(**connection)
        monkeypatch.setattr(module, "capture_config", lambda *_args, **_kwargs:
            RealtimeConfig(base_url, {"Authorization": "Bearer isolated-realtime"}, version="v2", configured=True))
        conv_a = session.conversation_repo.create_conversation(workspace_root=str(tmp_path), permission_mode="bypass", memory_mode="disabled")
        conv_b = session.conversation_repo.create_conversation(workspace_root=str(tmp_path), permission_mode="bypass", memory_mode="disabled")
        ws_sent = connection["websocket"].sent
        try:
            # 1. Start valid V1 connection on conv_a and confirm appendText works
            await session.command_dispatcher._dispatch_client_command(UserCommand(type="thread/realtime/start", data={
                "threadId": conv_a.id, "conversation_id": conv_a.id, "version": "v1", "outputModality": "audio",
                "client_command_id": "start-v1-ok"}), session.connection_generation)
            owner_a = thread_runtime(session, conv_a.id)
            conn0 = owner_a.realtime_runtime
            await until(lambda: conn0.started and len(conns) == 1)

            await session.command_dispatcher._dispatch_client_command(UserCommand(type="thread/realtime/appendText", data={
                "threadId": conv_a.id, "conversation_id": conv_a.id, "text": "CTRL_BEFORE_INVALID", "role": "user",
                "client_command_id": "append-before-invalid"}), session.connection_generation)
            await until(lambda: any("CTRL_BEFORE_INVALID" in json.dumps(m) for m in conns[0]["messages"]))
            sent_cursor = len(ws_sent)

            async def start_error(start_index):
                await session.event_outbox.drain_delivery()
                return next(
                    m for m in ws_sent[start_index:]
                    if m.get("type") == "command.result"
                    and m.get("command") == "thread/realtime/start"
                )

            # 2. Semantically invalid start (text outputModality requires v2) must fail WITHOUT closing conn0
            await session.command_dispatcher._dispatch_client_command(UserCommand(type="thread/realtime/start", data={
                "threadId": conv_a.id, "conversation_id": conv_a.id, "version": "v1", "outputModality": "text",
                "client_command_id": "start-invalid-text"}), session.connection_generation)
            err_text = await start_error(sent_cursor)
            assert err_text.get("level") == "error" and "requires realtime v2" in err_text.get("message", "")
            assert not any(m.get("type") == "thread/realtime/closed" or "realtimeSessionClosed" in json.dumps(m) for m in ws_sent[sent_cursor:])
            assert owner_a.realtime_runtime is conn0 and conn0.active and not conns[0]["closed"] and len(conns) == 1

            await session.command_dispatcher._dispatch_client_command(UserCommand(type="thread/realtime/appendText", data={
                "threadId": conv_a.id, "conversation_id": conv_a.id, "text": "STILL_ALIVE_AFTER_TEXT_ERR", "role": "user",
                "client_command_id": "append-after-invalid-text"}), session.connection_generation)
            await until(lambda: any("STILL_ALIVE_AFTER_TEXT_ERR" in json.dumps(m) for m in conns[0]["messages"]))
            sent_cursor = len(ws_sent)

            # 3. Semantically invalid start (v2 voice "marin" invalid on v1) must fail WITHOUT closing conn0
            await session.command_dispatcher._dispatch_client_command(UserCommand(type="thread/realtime/start", data={
                "threadId": conv_a.id, "conversation_id": conv_a.id, "version": "v1", "voice": "marin",
                "outputModality": "audio", "client_command_id": "start-invalid-voice"}), session.connection_generation)
            err_voice = await start_error(sent_cursor)
            assert err_voice.get("level") == "error" and "not supported by realtime v1" in err_voice.get("message", "")
            assert not any(m.get("type") == "thread/realtime/closed" or "realtimeSessionClosed" in json.dumps(m) for m in ws_sent[sent_cursor:])
            assert owner_a.realtime_runtime is conn0 and conn0.active and not conns[0]["closed"] and len(conns) == 1

            await session.command_dispatcher._dispatch_client_command(UserCommand(type="thread/realtime/appendSpeech", data={
                "threadId": conv_a.id, "conversation_id": conv_a.id, "text": "SPEECH_AFTER_VOICE_ERR",
                "client_command_id": "speech-after-invalid-voice"}), session.connection_generation)
            await until(lambda: any(m.get("output_text") == "SPEECH_AFTER_VOICE_ERR" for m in conns[0]["messages"]))
            sent_cursor = len(ws_sent)

            # 4. Structural unknown-field start & unconfigured capture_config also preserve conn0 and isolate conv_b
            await session.command_dispatcher._dispatch_client_command(UserCommand(type="thread/realtime/start", data={
                "threadId": conv_a.id, "conversation_id": conv_a.id, "version": "v1", "outputModality": "audio",
                "unknownExtra": True, "client_command_id": "start-invalid-structural"}), session.connection_generation)
            err_struct = await start_error(sent_cursor)
            assert err_struct.get("level") == "error"
            assert owner_a.realtime_runtime is conn0 and conn0.active and len(conns) == 1
            sent_cursor = len(ws_sent)

            with monkeypatch.context() as scoped:
                scoped.setattr(module, "capture_config", lambda *_args, **_kwargs:
                    RealtimeConfig(base_url, {}, version="v2", configured=False))
                await session.command_dispatcher._dispatch_client_command(UserCommand(type="thread/realtime/start", data={
                    "threadId": conv_a.id, "conversation_id": conv_a.id, "version": "v1", "outputModality": "audio",
                    "client_command_id": "start-invalid-unconfigured"}), session.connection_generation)
            err_unconf = await start_error(sent_cursor)
            assert err_unconf.get("level") == "error" and "no configured realtime endpoint" in err_unconf.get("message", "")
            assert owner_a.realtime_runtime is conn0 and conn0.active and not conns[0]["closed"] and len(conns) == 1
            assert thread_runtime(session, conv_b.id).realtime_runtime is None

            # 5. Valid restart cleanly closes conn0 and leaves exactly one active replacement conn1
            await session.command_dispatcher._dispatch_client_command(UserCommand(type="thread/realtime/start", data={
                "threadId": conv_a.id, "conversation_id": conv_a.id, "version": "v1", "voice": "cove",
                "outputModality": "audio", "client_command_id": "start-valid-restart"}), session.connection_generation)
            conn1 = owner_a.realtime_runtime
            await until(lambda: conn1 is not conn0 and conn1.started and conns[0]["closed"] and len(conns) == 2)
            assert not conn0.active and conn1.active

            await session.command_dispatcher._dispatch_client_command(UserCommand(type="thread/realtime/appendText", data={
                "threadId": conv_a.id, "conversation_id": conv_a.id, "text": "ON_REPLACED_CONN", "role": "user",
                "client_command_id": "append-on-conn1"}), session.connection_generation)
            await until(lambda: any("ON_REPLACED_CONN" in json.dumps(m) for m in conns[1]["messages"]))

            # 6. Stop and repeated stop cleanly close conn1 without errors
            for cid in ("stop-first", "stop-repeat"):
                await session.command_dispatcher._dispatch_client_command(UserCommand(type="thread/realtime/stop", data={
                    "threadId": conv_a.id, "conversation_id": conv_a.id, "client_command_id": cid}), session.connection_generation)
            await until(lambda: conns[1]["closed"] and not conn1.active)
        finally:
            await _release_session(session)
