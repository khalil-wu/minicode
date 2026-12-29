"""Real catalog HTTP consumers reached from desktop draft/lifecycle entry points."""
from __future__ import annotations

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import threading
from types import SimpleNamespace
from urllib.parse import urlsplit
from unittest.mock import AsyncMock
import asyncio

from fastapi import FastAPI
import httpx
import pytest

from backend.api import routes_llm
from backend.conversations.repository import ConversationRepository
from backend.llm.model_runtime import ModelRuntime
from backend.services import draft_model_selection_service
from backend.tests.app_server.test_app_server_prompt_and_shell_lifecycle import _isolate_settings_env
from backend.tests.providers.test_source_native_provider_catalog_chain import native_model
from backend.ws.agent_runner import SessionAgentRunnerMixin
from backend.ws.command_handlers import SessionCommandHandlersMixin
from backend.ws.handlers.model import handle_llm_config_set, handle_model_command


@pytest.fixture
def native_desktop_catalog(tmp_path, monkeypatch):
    settings_file = _isolate_settings_env(monkeypatch, tmp_path)
    monkeypatch.setenv("MINICODE_STATE_ROOT", str(tmp_path / "state"))
    monkeypatch.setattr(ModelRuntime, "_stored_credential", lambda *_: None)
    requests = []
    response = {"status": 200, "models": [native_model(slug="fixture-selected", display_name="Selected"),
        native_model(slug="fixture-other", display_name="Other", priority=1)]}

    class Endpoint(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_GET(self):
            requests.append({"path": self.path, "headers": dict(self.headers)})
            body = json.dumps({"models": response["models"]}).encode()
            self.send_response(response["status"])
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    server = ThreadingHTTPServer(("127.0.0.1", 0), Endpoint)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    base = f"http://127.0.0.1:{server.server_port}"
    settings = {"model_provider": "fixture", "model": "fixture-selected", "model_providers": {"fixture": {
        "name": "Fixture", "base_url": base + "/v1", "wire_api": "responses",
        "model_catalog_url": base + "/catalog", "experimental_bearer_token": "fixture-catalog-owner"}}}
    settings_file.write_text(json.dumps(settings))
    project = tmp_path / "project"
    project.mkdir()
    app = FastAPI()
    app.include_router(routes_llm.router)
    yield SimpleNamespace(app=app, project=project, requests=requests, response=response, settings=settings,
        settings_file=settings_file, root=tmp_path, cache=tmp_path / "state" / "models_cache.json")
    (tmp_path / "actual-http-requests.json").write_text(json.dumps(requests, indent=2))
    server.shutdown()
    server.server_close()
    thread.join(timeout=2)


@pytest.mark.asyncio
async def test_cold_draft_entry_fetches_catalog_and_warm_read_reuses_it_without_creating_thread(
    native_desktop_catalog, monkeypatch,
):
    fixture = native_desktop_catalog
    retired = []
    retire = ModelRuntime.retire
    def record_retire(runtime):
        retire(runtime)
        retired.append(runtime)
    monkeypatch.setattr(ModelRuntime, "retire", record_retire)
    def no_thread(*_args, **_kwargs):
        pytest.fail("reading draft catalog created a thread")
    monkeypatch.setattr(ConversationRepository, "create_conversation", no_thread)
    before = fixture.settings_file.read_bytes()
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=fixture.app), base_url="http://desktop") as client:
        first = await client.get("/api/llm/draft-selection", params={"workspace_root": str(fixture.project)})
        assert first.status_code == 200, first.text
        payload = first.json()
        assert payload["available_models"] == ["fixture-selected", "fixture-other"]
        assert payload["current_model"] == "fixture-selected"
        assert payload["default_model_selection"]["model"] == "fixture-selected"
        assert {item["model"] for item in payload["available_model_options"]} == set(payload["available_models"])
        assert len(fixture.requests) == 1
        assert urlsplit(fixture.requests[0]["path"]).path == "/catalog"
        assert httpx.Headers(fixture.requests[0]["headers"])["Authorization"] == "Bearer fixture-catalog-owner"
        second = await client.get("/api/llm/draft-selection", params={"workspace_root": str(fixture.project), "model": "fixture-other"})
        assert second.status_code == 200 and second.json()["current_model"] == "fixture-other"
        assert len(fixture.requests) == 1
    assert fixture.settings_file.read_bytes() == before
    assert len(retired) == 2 and all(not runtime.active for runtime in retired)
    assert "fixture-catalog-owner" not in first.text
    assert "fixture-catalog-owner" not in fixture.cache.read_text()


@pytest.mark.asyncio
@pytest.mark.parametrize("status", [500, 403])
async def test_cold_draft_does_not_republish_expired_cache_and_invalidates_only_access_denial(
    native_desktop_catalog, status,
):
    fixture = native_desktop_catalog
    await draft_model_selection_service.draft_model_selection(str(fixture.project))
    cached = json.loads(fixture.cache.read_text())
    cached["fetched_at"] = "2000-01-01T00:00:00Z"
    fixture.cache.write_text(json.dumps(cached))
    fixture.response["status"] = status
    result = await draft_model_selection_service.draft_model_selection(str(fixture.project))
    assert len(fixture.requests) == (6 if status == 500 else 2)
    assert result["available_models"] == []
    after = json.loads(fixture.cache.read_text())
    if status == 500:
        assert after == cached
    else:
        assert after["models"] == [] and after["fetched_at"] == "1970-01-01T00:00:00+00:00"
    # Source construct_model_info preserves explicitly selected synthetic models.
    assert result["current_model"] == "fixture-selected"


@pytest.mark.asyncio
async def test_published_conversation_catalog_reaches_real_http_and_preserves_hidden_owner(native_desktop_catalog):
    fixture = native_desktop_catalog
    repo = ConversationRepository(fixture.root / "conversations")
    conversation = repo.create_conversation(conversation_id="conv_catalog_owner", workspace_root=str(fixture.project),
        model_selection={"provider": "fixture", "model": "fixture-selected"})
    runtime = ModelRuntime(settings_snapshot=fixture.settings, provider_configs={}, cwd=fixture.project)
    host = SimpleNamespace(_extension_runtime_states={conversation.id: {"model_runtime": runtime}},
        conversation_repo=repo, active_conversation_id="another-visible-conversation")
    try:
        assert runtime.get_models("fixture") == ()
        await SessionAgentRunnerMixin._refresh_model_runtime_projection(host, conversation.id, runtime,
            provider_id="*", action="publish")
        assert [item.id for item in runtime.get_models("fixture")] == ["fixture-selected", "fixture-other"]
        assert len(fixture.requests) == 1
        assert host.active_conversation_id == "another-visible-conversation"
        assert repo.get_conversation_summary(conversation.id).model_selection["model"] == "fixture-selected"
        await SessionAgentRunnerMixin._refresh_model_runtime_projection(host, conversation.id, runtime,
            provider_id="*", action="refresh")
        assert len(fixture.requests) == 1
    finally:
        runtime.retire()


@pytest.mark.asyncio
async def test_hidden_unstarted_thread_settings_publish_its_catalog_without_replacing_visible_owner(
    native_desktop_catalog,
):
    from backend.config import get_available_models, get_llm_provider, get_models_source, load_config

    fixture = native_desktop_catalog
    repo = ConversationRepository(fixture.root / "conversations")
    main = repo.create_conversation(conversation_id="conv_visible_catalog", workspace_root=str(fixture.project))
    side = repo.create_conversation(conversation_id="conv_hidden_catalog", conversation_type="side_chat",
        workspace_root=str(fixture.project), parent_conversation_id=main.id)
    config = load_config(cwd=fixture.project, resolve_credentials=False)
    frames = []
    materialized = []

    class Host(SessionCommandHandlersMixin, SessionAgentRunnerMixin):
        async def _ensure_extension_commands_for_conversation(self, owner_id, *, bind_command_context=True):
            assert not bind_command_context
            materialized.append(owner_id)
            runtime = ModelRuntime(settings_snapshot=fixture.settings, provider_configs={}, cwd=fixture.project)
            self._extension_runtime_states[owner_id] = {"model_runtime": runtime}
            work = asyncio.create_task(self._refresh_model_runtime_projection(owner_id, runtime,
                provider_id="*", action="publish"))
            self._extension_runtime_states[owner_id]["model_refresh_task"] = work

        async def send_payload(self, payload, **_):
            frames.append(payload)
            return True

        async def emit_command_result(self, command, message, **kwargs):
            frames.append({"type": "command.result", "command": command, "message": message, **kwargs})

    host = Host()
    host.conversation_repo = repo
    host.active_conversation_id = main.id
    host.config = config
    host.provider, host.selected_model = "fixture", "fixture-selected"
    host.available_models, host.models_source = ["fixture-selected"], "configured"
    host._model_override_active = host._provider_override_active = False
    host._last_llm_state_payload = {"visible": True}
    host._extension_runtime_states = {}
    host._resolve_llm_provider = get_llm_provider
    host._resolve_available_models = get_available_models
    host._resolve_models_source = get_models_source
    host.ws_manager = None
    host.session_lifecycle = SimpleNamespace(workspace_root_for_conversation=lambda *_: fixture.project,
        send_runtime_capabilities=AsyncMock())
    settings_before = fixture.settings_file.read_bytes()
    try:
        await handle_llm_config_set(host, {"conversation_id": side.id,
            "reasoning_effort": "high", "source": "frontend.footer"})
        assert materialized == [side.id]
        assert len(fixture.requests) == 1
        assert frames[-2]["type"] == "llm.model.updated"
        assert frames[-2]["conversation_id"] == side.id
        assert frames[-2]["effective_reasoning_effort"] == "high"
        assert frames[-2]["available_models"] == ["fixture-selected", "fixture-other"]
        assert frames[-1]["command"] == "effort"
        await handle_model_command(host, {"conversation_id": side.id, "model": "fixture-other"})
        assert frames[-2]["current_model"] == "fixture-other"
        assert frames[-2]["effective_reasoning_effort"] == "high"
        assert frames[-1]["command"] == "model.set"
        await handle_model_command(host, {"conversation_id": side.id, "selection_mode": "default"})
        assert frames[-2]["current_model"] == "fixture-selected"
        assert frames[-2]["model_selection_mode"] == "default"
        assert frames[-2]["default_model_selection"]["conversation_id"] == side.id
        assert len(fixture.requests) == 1 and materialized == [side.id]
        assert all(frame["conversation_id"] == side.id for frame in frames if frame["type"] == "llm.model.updated")
        assert host.config is config
        assert host.active_conversation_id == main.id and host.selected_model == "fixture-selected"
        assert host._last_llm_state_payload == {"visible": True}
        assert repo.get_conversation_summary(main.id).model_selection == {}
        assert fixture.settings_file.read_bytes() == settings_before
        host.session_lifecycle.send_runtime_capabilities.assert_not_awaited()
    finally:
        for state in host._extension_runtime_states.values():
            state["model_runtime"].retire()
