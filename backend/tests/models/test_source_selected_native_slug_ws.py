from __future__ import annotations

import asyncio
import inspect
import json
import os
import threading
from contextlib import asynccontextmanager
from dataclasses import asdict, replace
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest
from fastapi import FastAPI

from backend.agent.message import UserCommand
from backend.agent.model_execution import ModelExecutionSnapshot
from backend.api import _state, routes_chat
from backend.bootstrap.app import AppBootstrap
from backend.config_layers import ConfigLayer
from backend.conversations.repository import ConversationRepository
from backend.extensions.loader import clear_extension_cache
from backend.feature_flags import FeatureFlags
from backend.llm.model_registry import create_session_llm
from backend.services.llm_provider_service import RefreshStrategy
from backend.services.tool_registry_factory import build_tool_registry
from backend.tests.context.test_codex_context_window_ws import release_window_session
from backend.tests.context.test_context_fork_activation_chain import _connected_fork_session
from backend.tests.providers.test_source_native_provider_catalog_chain import native_model
from backend.tests.providers.test_source_rate_limit_chain import _reported, _response
from backend.ws import agent_runner

CASES = [
    ("native-default-unknown", True),
    ("native-default-prefix", True),
    ("native-default-namespace", True),
    ("native-default-known", True),
    ("native-explicit-loaded-unknown", True),
    ("native-explicit-empty-unknown", True),
    ("legacy-unknown", False),
    ("legacy-known", True),
    ("extension-unknown", False),
    ("extension-known", True),
    ("extension-override-native-unknown", False),
    ("models-json-override-native-unknown", False),
    ("models-json-override-native-known", True),
    ("models-json-metadata-native-unknown", False),
]


def _evidence(value):
    if isinstance(value, dict):
        return {str(key): "<redacted>" if str(key).lower() in {
            "api_key", "authorization", "access", "refresh", "token", "key",
        } else _evidence(item) for key, item in value.items()}
    if isinstance(value, (tuple, list)):
        return [_evidence(item) for item in value]
    return value


@pytest.fixture
def endpoint():
    state = SimpleNamespace(requests=[], catalog=[native_model(
        slug="advertised-model", display_name="Advertised Model",
        context_window=180_000, max_context_window=180_000,
        model_messages={"instructions_template": "ACTUAL_ADVERTISED_MODEL_INSTRUCTIONS"},
        default_reasoning_level=None, supported_reasoning_levels=[],
    )])

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def do_GET(self):
            body = json.dumps({"models": state.catalog}).encode()
            state.requests.append({"method": "GET", "target": self.path,
                "response": {"models": state.catalog}})
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("ETag", '"selected-slug-source-catalog"')
            self.end_headers()
            self.wfile.write(body)

        def do_POST(self):
            payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            event = _response("actual-selected-slug-response", usage=_reported(),
                text="Actual selected slug consumer reply.")
            body = ("data: " + json.dumps(event) + "\n\n").encode()
            state.requests.append({"method": "POST", "target": self.path,
                "body": payload, "response_sse": body.decode()})
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    state.url = f"http://127.0.0.1:{server.server_port}/v1"
    state.catalog_url = f"http://127.0.0.1:{server.server_port}/catalog/snapshot"
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield state
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


def _settings(case, endpoint):
    provider, selected = "openai", "unadvertised-native-model"
    if case == "native-default-prefix":
        selected = "gpt-6.1-sol-future"
    elif case == "native-default-namespace":
        selected = "custom/gpt-6.1-sol-future"
    elif case == "native-default-known":
        selected = "gpt-6.1-sol"
    elif case.endswith("-known"):
        selected = "advertised-model"
    common = {"features": {"hooks": False, "memories": False, "token_budget": False, "goals": False},
        "include_environment_context": False, "include_environment_context_time": False}
    if case.startswith(("native-default", "models-json")) or case == "extension-override-native-unknown":
        settings = {**common, "model_provider": provider, "model": "advertised-model", "openai_base_url": endpoint.url}
    elif case.startswith("native-explicit"):
        provider = "native-local"
        settings = {**common, "model_provider": provider, "model": "advertised-model",
            "model_providers": {provider: {"name": "Native Local", "wire_api": "responses",
                "base_url": endpoint.url, "model_catalog_url": endpoint.catalog_url,
                "env_key": "MINICODE_SELECTED_SLUG_TEST_KEY", "supports_websockets": False}}}
    else:
        if case.startswith("extension"):
            provider = "extension-local"
        settings = {**common, "llm": {"provider": "openai", "openai": {
            "model": "advertised-model", "available_models": ["advertised-model"],
            "base_url": endpoint.url, "wire_api": "responses", "responses_websocket": False,
            "proxy_mode": "direct"}}}
    return provider, selected, settings


@asynccontextmanager
async def _selected_session(tmp_path, monkeypatch, case, endpoint, failure_mode=None, *,
                            configured_tier=None, thread_tier="default"):
    monkeypatch.setenv("MINICODE_CONFIG_DIR", str(tmp_path / "config"))
    monkeypatch.setenv("OPENAI_API_KEY", "fixture-key")
    monkeypatch.setenv("MINICODE_SELECTED_SLUG_TEST_KEY", "fixture-key")
    monkeypatch.setattr("backend.llm.model_runtime._DEFAULT_MODELS_CONFIG_FILE", tmp_path / "models.json")
    monkeypatch.setattr(agent_runner, "is_workspace_trusted", lambda _path: True)
    clear_extension_cache()
    session, connection, parent = await _connected_fork_session(tmp_path, monkeypatch)
    provider, selected, settings = _settings(case, endpoint)
    if configured_tier is not None:
        settings["service_tier"] = configured_tier
    session.conversation_repo.update_memory_mode(parent.id, "disabled")
    session.conversation_repo.update_model_selection(parent.id,
        provider=provider, model=selected, reasoning_effort="off", service_tier=thread_tier)
    workspace = Path(parent.workspace_root)
    declaration = {"api": "openai-responses", "base_url": endpoint.url, "api_key": "fixture-key",
        "models": [{"id": "advertised-model", "name": "Advertised Model", "context_window": 180_000, "max_tokens": 2048}]}
    if case.startswith("extension"):
        target = workspace / ".minicode/extensions/selected_slug_provider.py"
        target.parent.mkdir(parents=True, exist_ok=True)
        source = "def extension(api):\n    api.register_provider(" + repr(provider) + ", " + repr(declaration) + ")\n"
        if failure_mode in {"auth", "oauth"}:
            source = "from pathlib import Path\nimport json\n"
            source += "marker = Path(" + repr(str(workspace / "fail-selected-slug")) + ")\n"
            source += "calls = Path(" + repr(str(workspace / "selected-slug-callbacks.json")) + ")\n"
            source += '''
def note(name):
    values = json.loads(calls.read_text()) if calls.exists() else []
    calls.write_text(json.dumps([*values, name]))

async def resolve(_input):
    note("resolve")
    if marker.exists():
        raise RuntimeError("fixture auth failure")
    return {"auth": {"api_key": "fixture-key"}}

async def login(_callbacks):
    return {"type": "oauth", "access": "fixture-access", "refresh": "fixture-refresh", "expires": 4102444800000}

async def refresh(credentials):
    return credentials

async def to_auth(_credentials):
    return {"api_key": "fixture-key"}

def modify_models(models, _credentials):
    note("modify_models")
    if marker.exists():
        raise RuntimeError("fixture OAuth projection failure")
    return models

def extension(api):
'''
            source += "    declaration = " + repr(declaration) + "\n"
            if failure_mode == "auth":
                source += "    declaration['auth'] = {'api_key': {'resolve': resolve}}\n"
            else:
                source += "    declaration['auth'] = {'oauth': {'name': 'Fixture OAuth', 'login': login, 'refresh': refresh, 'to_auth': to_auth, 'modify_models': modify_models}}\n"
            source += "    api.register_provider(" + repr(provider) + ", declaration)\n"
        target.write_text(source)
    if case.startswith("models-json"):
        if case.startswith("models-json-metadata"):
            declaration.pop("models")
        (tmp_path / "models.json").write_text(json.dumps({"providers": {"openai": declaration}}))
    stack = session.config.config_layer_stack
    stack = replace(stack, layers=(ConfigLayer(stack.layers[0].source, settings), *stack.layers[1:]))
    session.config = replace(session.config, config_layer_stack=stack,
        feature_flags=FeatureFlags(settings["features"]),
        include_environment_context=False, include_environment_context_time=False,
        llm=replace(session.config.llm, provider="openai" if case.startswith("extension") else provider,
            model="advertised-model", api_key="fixture-key", base_url=endpoint.url,
            wire_api="responses", responses_websocket=False),
        agent=replace(session.config.agent, max_iterations=2, max_turn_seconds=30,
            stream_max_attempts=0, code_mode_only=False))
    monkeypatch.setattr(agent_runner, "load_config", lambda **_kwargs: session.config)

    async def unused_mcp_status(*_args):
        return None

    bootstrap = AppBootstrap(build_tool_registry=build_tool_registry, create_session_llm=create_session_llm,
        ws_manager=session.ws_manager, on_mcp_status_change=unused_mcp_status)
    bootstrap.config = session.config
    monkeypatch.setattr(_state, "bootstrap", bootstrap)
    try:
        await session._ensure_lifecycle_runtime(conversation_id=parent.id, workspace_root=workspace,
            tool_registry=session._conversation_tool_registry(parent.id, workspace_root=workspace, config=session.config),
            config=session.config)
        runtime = session._model_runtime_for_conversation(parent.id)
        assert runtime is not None
        if case.startswith("native-explicit"):
            if "empty" in case:
                endpoint.catalog = []
            await runtime.refresh_native_models(provider, strategy=RefreshStrategy.ONLINE)
            refresh = session._extension_runtime_state(parent.id).get("model_refresh_task")
            if refresh is not None:
                await asyncio.shield(refresh)
        await session.event_outbox.drain_delivery()
        connection["websocket"].sent.clear()
        yield SimpleNamespace(session=session, connection=connection, conversation=parent, runtime=runtime,
            provider=provider, selected=selected, settings=settings, workspace=workspace)
    finally:
        await release_window_session(session, parent.id)
        clear_extension_cache()


async def _dispatch(fixture, monkeypatch, endpoint, case):
    session, conversation = fixture.session, fixture.conversation
    errors, policies, thinking, snapshots, adapters = [], [], [], [], []
    classify = agent_runner.classify_llm_error
    create = agent_runner._get_or_create_session_llm
    snapshot_init = ModelExecutionSnapshot.__init__
    thinking_levels = agent_runner.model_thinking_levels
    from backend.llm import model_request_policy
    request_policy = model_request_policy.resolve_model_request_policy

    def record_error(error):
        errors.append(error)
        return classify(error)

    def record_adapter(host, **kwargs):
        assert kwargs["model_runtime"] is fixture.runtime
        adapter = create(host, **kwargs)
        adapters.append(adapter)
        return adapter

    def record_snapshot(snapshot, *args, **kwargs):
        snapshot_init(snapshot, *args, **kwargs)
        if snapshot.provider == fixture.provider and snapshot.model == fixture.selected:
            snapshots.append(snapshot)

    def record_thinking(definition, adapter):
        thinking.append(definition)
        return thinking_levels(definition, adapter)

    def record_policy(*args, **kwargs):
        if inspect.currentframe().f_back.f_globals.get("__name__") == agent_runner.__name__:
            policies.append(kwargs.get("definition"))
        return request_policy(*args, **kwargs)

    monkeypatch.setattr(agent_runner, "classify_llm_error", record_error)
    monkeypatch.setattr(agent_runner, "_get_or_create_session_llm", record_adapter)
    monkeypatch.setattr(ModelExecutionSnapshot, "__init__", record_snapshot)
    monkeypatch.setattr(agent_runner, "model_thinking_levels", record_thinking)
    monkeypatch.setattr(model_request_policy, "resolve_model_request_policy", record_policy)
    accepted = await asyncio.create_task(session.command_dispatcher._dispatch_client_command(UserCommand("user_message", {
        "conversation_id": conversation.id, "workspace_root": conversation.workspace_root, "permission_mode": "bypass",
        "client_command_id": "selected-slug-command", "user_message_id": "selected-slug-user",
        "assistant_message_id": "selected-slug-answer", "content": "Exercise the actual selected model consumer.",
    }), session.connection_generation))
    running = session.run_manager.running_task_for(conversation.id)
    if running is not None:
        await running
    await session.event_outbox.drain_delivery()
    record = session.conversation_repo.get_conversation(conversation.id)
    reopened = ConversationRepository(session.conversation_repo.storage_root).get_conversation(conversation.id)
    monkeypatch.setattr(_state, "ws_manager", session.ws_manager)
    app = FastAPI()
    app.include_router(routes_chat.router)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://selected-slug-local") as client:
        response = await client.get(f"/api/conversations/{conversation.id}/messages", params={"session_id": session.session_id})
    assert accepted is True and response.status_code == 200
    assert record.transcript == reopened.transcript == response.json()["transcript"]
    assert reopened.model_selection["provider"] == fixture.provider
    assert reopened.model_selection["model"] == fixture.selected
    events = fixture.connection["websocket"].sent
    assert any(event["type"] == "done" for event in events)
    evidence_root = os.environ.get("MINICODE_SELECTED_SLUG_EVIDENCE_ROOT")
    if evidence_root:
        destination = Path(evidence_root) / case
        destination.mkdir(parents=True, exist_ok=True)
        callback_log = fixture.workspace / "selected-slug-callbacks.json"
        extension_source = fixture.workspace / ".minicode/extensions/selected_slug_provider.py"
        (destination / "receipt.json").write_text(json.dumps(_evidence({"case": case,
            "provider": fixture.provider, "selected_slug": fixture.selected, "settings": fixture.settings,
            "source_root": str(Path(agent_runner.__file__).parents[2]),
            "runtime_id": id(fixture.runtime), "raw_errors": [{"type": type(error).__name__, "message": str(error)} for error in errors],
            "model_runtime_error": fixture.runtime.get_error(),
            "callback_log": json.loads(callback_log.read_text()) if callback_log.exists() else [],
            "extension_source": extension_source.read_text() if extension_source.exists() else None,
            "http_requests": endpoint.requests, "actual_ws_events": events,
            "actual_rest": {"status": response.status_code, "body": response.json()},
            "durable_record": asdict(record), "reopened_record": asdict(reopened),
            "adapter_models": [asdict(adapter.provider_adapter_spec.model) for adapter in adapters],
            "adapter_runtime_ids": [id(adapter._model_runtime) for adapter in adapters],
            "policy_model_ids": [id(model) for model in policies], "thinking_model_ids": [id(model) for model in thinking],
            "snapshot_model_ids": [id(snapshot.model_info) for snapshot in snapshots],
            "snapshot_model_info": [asdict(snapshot.model_info) for snapshot in snapshots if snapshot.model_info is not None],
        }), ensure_ascii=False, indent=2) + "\n")
    return SimpleNamespace(errors=errors, policies=policies, thinking=thinking, snapshots=snapshots,
        adapters=adapters, events=events, record=record)


@pytest.mark.asyncio
@pytest.mark.parametrize(("case", "succeeds"), CASES, ids=[case for case, _succeeds in CASES])
async def test_selected_slug_uses_existing_metadata_owner_before_catalog_membership(
    tmp_path, monkeypatch, endpoint, case, succeeds,
):
    async with _selected_session(tmp_path, monkeypatch, case, endpoint) as fixture:
        catalog = [model.id for model in fixture.runtime.get_models(fixture.provider)]
        definition = fixture.runtime.get_model(fixture.provider, fixture.selected)
        assert bool(definition) is succeeds
        if "unknown" in case or "prefix" in case or "namespace" in case:
            assert fixture.selected not in catalog
        result = await _dispatch(fixture, monkeypatch, endpoint, case)
        posts = [request for request in endpoint.requests if request["method"] == "POST"]
        assert len(posts) == int(succeeds)
        assert [model.id for model in fixture.runtime.get_models(fixture.provider)] == catalog
        if succeeds:
            assert not result.errors and len(result.adapters) == 1
            assert posts[0]["target"] == "/v1/responses" and posts[0]["body"]["model"] == fixture.selected
            assert result.adapters[0]._model_runtime is fixture.runtime
            assert result.adapters[0].provider_adapter_spec.model == definition
            assert len(result.record.transcript) == 4
            assert result.record.transcript[-1]["content"] == "Actual selected slug consumer reply."
            assert result.policies and result.thinking and result.snapshots
            resolved = result.snapshots[-1].model_info
            assert resolved == definition
            assert all(model is resolved for model in result.policies + result.thinking)
            assert any(event["type"] == "agent_message.delta" for event in result.events)
        else:
            assert not result.adapters and len(result.errors) == 1
            assert str(result.errors[0]) == f"provider_error_type=model: Selected model '{fixture.provider}/{fixture.selected}' is unavailable in the active provider model catalog"
            assert any(event["type"] == "error" and event["error_type"] == "model" for event in result.events)
            assert len(result.record.transcript) == 2


@pytest.mark.asyncio
@pytest.mark.parametrize("failure_mode", ["empty", "deleted", "auth", "oauth", "filter"])
async def test_selected_native_metadata_does_not_mask_existing_initialization_failures(
    tmp_path, monkeypatch, endpoint, failure_mode,
):
    case = "extension-known" if failure_mode in {"deleted", "auth", "oauth"} else "native-default-unknown"
    async with _selected_session(tmp_path, monkeypatch, case, endpoint, failure_mode=failure_mode) as fixture:
        callbacks = fixture.workspace / "selected-slug-callbacks.json"
        marker = fixture.workspace / "fail-selected-slug"
        if failure_mode == "empty":
            fixture.selected = ""
            fixture.settings = {**fixture.settings, "model": ""}
            stack = fixture.session.config.config_layer_stack
            fixture.session.config = replace(fixture.session.config,
                config_layer_stack=replace(stack, layers=(ConfigLayer(stack.layers[0].source, fixture.settings), *stack.layers[1:])),
                llm=replace(fixture.session.config.llm, model=""))
            fixture.session.conversation_repo.update_model_selection(fixture.conversation.id, model="")
        elif failure_mode == "deleted":
            assert fixture.runtime.get_provider(fixture.provider) is not None
            fixture.runtime.unregister_provider(fixture.provider)
            assert fixture.runtime.get_provider(fixture.provider) is None
        elif failure_mode == "oauth":
            fixture.runtime._auth_storage.set(fixture.provider, {"type": "oauth", "access": "fixture-access",
                "refresh": "fixture-refresh", "expires": 4102444800000})
            await fixture.runtime.refresh_provider_auth(fixture.provider)
            assert fixture.runtime.get_model(fixture.provider, fixture.selected) is not None
            callbacks.write_text("[]")
            marker.write_text("fail")
        elif failure_mode == "auth":
            await fixture.runtime.refresh_provider_auth(fixture.provider)
            callbacks.write_text("[]")
            marker.write_text("fail")
        else:
            def filter_models(models, _credential):
                values = json.loads(callbacks.read_text()) if callbacks.exists() else []
                callbacks.write_text(json.dumps([*values, "filter_models"]))
                if marker.exists():
                    raise RuntimeError("fixture model filter failure")
                return models

            load_base_providers = fixture.runtime._load_base_providers

            def with_native_filter_capability():
                providers = load_base_providers()
                providers[fixture.provider] = {**providers[fixture.provider], "filter_models": filter_models}
                return providers

            monkeypatch.setattr(fixture.runtime, "_load_base_providers", with_native_filter_capability)
            fixture.runtime.refresh()
            await fixture.runtime.refresh_provider_auth(fixture.provider)
            assert fixture.runtime.get_available_snapshot()
            preserved_snapshots = []
            refresh_available = fixture.runtime._refresh_available_snapshot

            def record_failed_filter_snapshot(*, apply_filters):
                before = fixture.runtime.get_available_snapshot()
                try:
                    return refresh_available(apply_filters=apply_filters)
                except RuntimeError:
                    after = fixture.runtime.get_available_snapshot()
                    preserved_snapshots.append((before, after))
                    raise

            monkeypatch.setattr(fixture.runtime, "_refresh_available_snapshot", record_failed_filter_snapshot)
            callbacks.write_text("[]")
            marker.write_text("fail")
        result = await _dispatch(fixture, monkeypatch, endpoint, "failure-" + failure_mode)
        assert not result.adapters and len(result.errors) == 1
        assert not [request for request in endpoint.requests if request["method"] == "POST"]
        assert len(result.record.transcript) == 2
        assert any(event["type"] == "error" for event in result.events)
        error = str(result.errors[0])
        if failure_mode == "empty":
            assert "requires an explicit model selection" in error
        elif failure_mode == "deleted":
            assert "no longer available or has been deleted" in error
        elif failure_mode == "auth":
            assert "fixture auth failure" in error
            assert "resolve" in json.loads(callbacks.read_text())
        elif failure_mode == "oauth":
            assert "OAuth model projection failed: fixture OAuth projection failure" in fixture.runtime.get_error()
            assert "modify_models" in json.loads(callbacks.read_text())
        else:
            assert "fixture model filter failure" in error
            assert "filter_models" in json.loads(callbacks.read_text())
            assert preserved_snapshots and all(before == after for before, after in preserved_snapshots)


@pytest.mark.asyncio
@pytest.mark.parametrize(("configured", "explicit", "expected"), [
    ("priority", None, "priority"), ("fast", None, "priority"), ("priority", "default", None), ("default", None, None),
    ("not-in-catalog", None, None), ("default", "priority", "priority"),
])
async def test_ws_turn_uses_profile_speed_unless_thread_explicitly_overrides_it(
    tmp_path, monkeypatch, endpoint, configured, explicit, expected,
):
    case = "native-default-known"
    async with _selected_session(tmp_path, monkeypatch, case, endpoint,
                                 configured_tier=configured, thread_tier=explicit) as fixture:
        result = await _dispatch(fixture, monkeypatch, endpoint, case)
        posts = [request["body"] for request in endpoint.requests if request["method"] == "POST"]
        assert not result.errors and len(posts) == 1
        assert posts[0].get("service_tier") == expected
        if expected is None:
            assert "service_tier" not in posts[0]
        if explicit is None:
            assert "service_tier" not in result.record.model_selection
