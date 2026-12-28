"""Connected editor owners use current public provider settings on each request."""
from __future__ import annotations

import asyncio
from contextlib import AsyncExitStack, asynccontextmanager
import json
import os
from pathlib import Path
import socket
from types import SimpleNamespace

from fastapi import FastAPI, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import JSONResponse, StreamingResponse
import httpx
import pytest
import pytest_asyncio
import uvicorn
from websockets.asyncio.client import connect

from backend.agent.environment_runtime import resolve_environment_config, thread_environment_defaults
from backend.agent.environment_selection import ThreadEnvironments, TurnEnvironmentRequest, TurnEnvironmentSelection
from backend.api import _state, routes_llm
from backend.artifact.store import ArtifactStore
from backend.config import PermissionSettings, load_config
from backend.permissions.checker import PermissionChecker
from backend.tests.executor.test_executor_tool_admission import executor_host
from backend.workspace.api import create_workspace_router
from backend.workspace.trust import trust_created_task_directory
from backend.ws.handler import WebSocketSession
from backend.ws.manager import WebSocketManager

MODEL = "owned-editor-model"


@asynccontextmanager
async def serve(app):
    listener = socket.socket()
    listener.bind(("127.0.0.1", 0))
    port = listener.getsockname()[1]
    server = uvicorn.Server(uvicorn.Config(app, log_level="error", lifespan="off"))
    task = asyncio.create_task(server.serve(sockets=[listener]))
    try:
        async with asyncio.timeout(10):
            while not server.started:
                await asyncio.sleep(.01)
        yield f"http://127.0.0.1:{port}"
    finally:
        server.should_exit = True
        await asyncio.wait_for(task, 10)
        listener.close()


def response_events(text):
    item = {"id": "owned-message", "type": "message", "role": "assistant", "status": "completed",
            "content": [{"type": "output_text", "text": text, "annotations": []}]}
    response = {"id": "owned-response", "object": "response", "created_at": 1, "model": MODEL,
                "status": "completed", "output": [item], "usage": {"input_tokens": 5, "output_tokens": 3, "total_tokens": 8}}
    return [
        {"type": "response.created", "response": {**response, "status": "in_progress", "output": []}},
        {"type": "response.output_item.added", "output_index": 0, "item": {**item, "status": "in_progress", "content": []}},
        {"type": "response.content_part.added", "item_id": item["id"], "output_index": 0, "content_index": 0,
         "part": {"type": "output_text", "text": "", "annotations": []}},
        {"type": "response.output_text.delta", "item_id": item["id"], "output_index": 0, "content_index": 0, "delta": text},
        {"type": "response.output_text.done", "item_id": item["id"], "output_index": 0, "content_index": 0, "text": text},
        {"type": "response.content_part.done", "item_id": item["id"], "output_index": 0, "content_index": 0, "part": item["content"][0]},
        {"type": "response.output_item.done", "output_index": 0, "item": item},
        {"type": "response.completed", "response": response},
    ]


@pytest_asyncio.fixture
async def prediction_server(executor_host, tmp_path, monkeypatch):
    for key in ("MINICODE_SYSTEM_CONFIG_FILE", "MINICODE_REQUIREMENTS_FILE"):
        monkeypatch.setenv(key, str(tmp_path / (key.lower() + ".absent")))
    monkeypatch.setenv("MINICODE_MANAGED_SETTINGS_DIR", str(tmp_path / "absent-managed"))
    monkeypatch.setattr(routes_llm, "SETTINGS_FILE", Path(os.environ["MINICODE_STATE_ROOT"]) / "settings.json")
    manager = WebSocketManager()
    monkeypatch.setattr(_state, "ws_manager", manager)
    monkeypatch.setattr(_state, "bootstrap", None)
    host = executor_host
    roots = {"A": host.workspace, "B": tmp_path / "second-workspace"}
    roots["B"].mkdir()
    for root in roots.values():
        (root / ".git").mkdir()
        (root / "main.py").write_text("original editor file\n")
        trust_created_task_directory(root)
    holder = SimpleNamespace(roots=roots, sessions={}, requests=[], endpoints={}, failure=False)
    api = FastAPI()
    api.include_router(routes_llm.router)
    api.include_router(create_workspace_router())

    async with AsyncExitStack() as cleanup:
        for name in ("old", "new", "other", "workspace"):
            model_app = FastAPI()

            async def model_request(request: Request, endpoint=name):
                body = await request.json()
                holder.requests.append({"endpoint": endpoint, "path": request.url.path,
                    "headers": dict(request.headers), "body": body})
                if endpoint == "new" and holder.failure:
                    return JSONResponse({"error": {"message": "owned new endpoint failure"}}, status_code=503)
                text = f"    OWNED_{endpoint.upper()};\n"

                async def stream():
                    if request.url.path.endswith("/responses"):
                        for event in response_events(text):
                            yield f"event: {event['type']}\ndata: {json.dumps(event)}\n\n"
                    else:
                        yield "data: " + json.dumps({"id": "owned-chat", "object": "chat.completion.chunk", "model": MODEL,
                            "choices": [{"index": 0, "delta": {"role": "assistant", "content": text}, "finish_reason": None}]}) + "\n\n"
                        yield "data: " + json.dumps({"id": "owned-chat", "object": "chat.completion.chunk", "model": MODEL,
                            "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}],
                            "usage": {"prompt_tokens": 5, "completion_tokens": 3, "total_tokens": 8}}) + "\n\n"
                        yield "data: [DONE]\n\n"

                return StreamingResponse(stream(), media_type="text/event-stream")

            model_app.add_api_route("/v1/chat/completions", model_request, methods=["POST"])
            model_app.add_api_route("/v1/responses", model_request, methods=["POST"])
            holder.endpoints[name] = await cleanup.enter_async_context(serve(model_app)) + "/v1"

        @api.websocket("/owned-prediction/{window_id}/{root_id}")
        async def owned_socket(websocket: WebSocket, window_id: str, root_id: str):
            await websocket.accept()
            root = roots[root_id]
            config = load_config(cwd=root)
            owner = WebSocketSession(window_id, websocket, None,
                ArtifactStore(storage_dir=tmp_path / ("artifacts-" + window_id)), host.registry,
                PermissionChecker(PermissionSettings(), root), config, mcp_manager=None,
                environment_manager=host.manager, ws_manager=manager,
                window_instance_id=window_id, window_owner_id="owned-" + window_id,
                window_binding_token="binding-" + window_id)
            conversation = owner.conversation_repo.create_conversation(conversation_id="conversation-" + window_id,
                title="Owned editor", workspace_root=str(root), execution_cwd=str(root), permission_mode="bypass")
            owner.active_conversation_id = conversation.id
            owner.session_lifecycle.workspace_root = root
            manager._sessions[window_id] = owner
            permission = owner.permission_context_for_conversation(conversation, source="owned-editor-fixture")
            environments = ThreadEnvironments(host.manager, thread_environment_defaults(permission, config.config_layer_stack),
                resolve_config=resolve_environment_config)
            await environments.update_selections((TurnEnvironmentSelection.from_request(TurnEnvironmentRequest(
                host.environments.primary().selection.environment_id, root.as_uri(), (root.as_uri(),))),))
            manager.execution_contexts.thread_runtime(owner.conversation_repo.store_instance_id(), conversation.id).thread_environments = environments
            holder.sessions[window_id] = owner
            try:
                await owner.command_dispatcher.run(owner.connection_generation)
            except WebSocketDisconnect:
                pass
            finally:
                await owner.session_lifecycle.shutdown(reason="owned-prediction-fixture")

        base_url = await cleanup.enter_async_context(serve(api))
        holder.client = await cleanup.enter_async_context(httpx.AsyncClient(base_url=base_url))

        async def open_window(name, root="A"):
            websocket = await cleanup.enter_async_context(connect(base_url.replace("http:", "ws:") + f"/owned-prediction/{name}/{root}"))
            async with asyncio.timeout(10):
                while name not in holder.sessions:
                    await asyncio.sleep(.01)
            return holder.sessions[name], websocket

        holder.open_window = open_window
        try:
            yield holder
        finally:
            (tmp_path / "model-wire.json").write_text(json.dumps(holder.requests, indent=2) + "\n")
            await manager.shutdown(reason="owned-prediction-fixture")


async def configure(server, endpoint, *, profile_id="", wire="chat", marker="", activate=False):
    response = await server.client.put("/api/llm/settings", json={"provider": "custom",
        "profile_mode": "activate" if activate else "edit" if profile_id else "create", "profile_id": profile_id,
        "confirm_sensitive_change": True,
        **({} if activate else {"custom": {"display_name": "Owned " + endpoint, "base_url": server.endpoints[endpoint],
            "model": MODEL, "available_models": [MODEL], "wire_api": wire, "proxy_mode": "direct", "auth_header": True,
            "api_key": "owned-key-" + endpoint, "headers": {"X-Owned-Revision": marker or endpoint}}})})
    assert response.status_code == 200, response.text
    return response.json()


async def predict(server, window, provider):
    root = window.session_lifecycle.workspace_root_for_conversation()
    return await server.client.post("/api/workspace/inline-completion",
        params={"workspace_root": str(root), "session_id": window.session_id,
                "conversation_id": window.active_conversation_id},
        json={"path": "main.py", "prefix": "unsaved prefix", "suffix": "unchanged suffix", "provider": provider, "model": MODEL})


@pytest.mark.asyncio
@pytest.mark.parametrize("executor_host", ["local"], indirect=True)
async def test_public_settings_refresh_connected_editor_windows_and_reject_deleted_provider(prediction_server):
    server = prediction_server
    saved = await configure(server, "old")
    provider = saved["saved_profile_id"]
    other = (await configure(server, "other"))["saved_profile_id"]
    await configure(server, "old", profile_id=provider, activate=True)
    first, _ = await server.open_window("first")
    second, _ = await server.open_window("second")
    snapshots = [first.config, second.config]
    for window in (first, second):
        before = await predict(server, window, provider)
        assert before.status_code == 200 and before.json()["text"] == "    OWNED_OLD;\n", before.text
    assert [row["endpoint"] for row in server.requests] == ["old", "old"]
    assert all(row["path"] == "/v1/chat/completions" and row["headers"]["x-owned-revision"] == "old" for row in server.requests)
    edited = await configure(server, "new", profile_id=provider, wire="responses")
    assert edited["saved_profile_id"] == provider and edited["active_provider_id"] == provider
    for window in (first, second):
        after = await predict(server, window, provider)
        assert after.status_code == 200 and after.json()["text"] == "    OWNED_NEW;\n", after.text
        assert after.json()["conversation_id"] == window.active_conversation_id
        assert after.json()["session_id"] == window.session_id
    assert [first.config, second.config] == snapshots
    assert snapshots[0].llm.base_url == snapshots[1].llm.base_url == server.endpoints["old"]
    assert [row["endpoint"] for row in server.requests] == ["old", "old", "new", "new"]
    assert all(row["path"] == "/v1/responses" and row["headers"]["x-owned-revision"] == "new"
        and row["headers"]["authorization"] == "Bearer owned-key-new" for row in server.requests[-2:])
    server.failure = True
    failed = await predict(server, first, provider)
    assert "error" in failed.json()
    assert [row["endpoint"] for row in server.requests] == ["old", "old", "new", "new", "new"]
    deleted = await server.client.request("DELETE", "/api/llm/provider-history", json={"provider": "custom",
        "profile_id": provider, "confirm_sensitive_change": True})
    assert deleted.status_code == 200, deleted.text
    denied = await predict(server, first, provider)
    assert denied.status_code == 422, denied.text
    assert len(server.requests) == 5
    independent = await predict(server, first, other)
    assert independent.status_code == 200 and independent.json()["text"] == "    OWNED_OTHER;\n", independent.text
    assert server.requests[-1]["headers"]["authorization"] == "Bearer owned-key-other"
    for window in (first, second):
        record = window.conversation_repo.get_conversation(window.active_conversation_id)
        assert record.transcript == [] and record.model_selection == {}
    assert all((root / "main.py").read_text() == "original editor file\n" for root in server.roots.values())


@pytest.mark.asyncio
@pytest.mark.parametrize("executor_host", ["local"], indirect=True)
async def test_connected_prediction_keeps_workspace_config_and_rejects_project_provider_override(prediction_server, monkeypatch):
    server = prediction_server
    provider = (await configure(server, "old"))["saved_profile_id"]
    directory = server.roots["B"] / ".minicode"
    directory.mkdir()
    (directory / "config.toml").write_text(
        "[agent]\ncompaction_keep_recent_tokens = 12345\n\n"
        f"[llm.provider_profiles.{json.dumps(provider)}]\n"
        f"base_url = {json.dumps(server.endpoints['workspace'])}\n"
        'headers = { "X-Owned-Revision" = "workspace" }\nauth_header = false\n'
    )
    from backend.llm.model_registry import create_session_llm
    configs = []
    def capture_config(config, *args, **kwargs):
        configs.append(config)
        return create_session_llm(config, *args, **kwargs)
    monkeypatch.setattr("backend.llm.model_registry.create_session_llm", capture_config)
    first, _ = await server.open_window("user", "A")
    second, _ = await server.open_window("workspace", "B")
    before = await predict(server, second, provider)
    assert before.status_code == 200 and before.json()["text"] == "    OWNED_OLD;\n", before.text
    assert configs[-1].agent.compaction_keep_recent_tokens == 12345
    project = next(layer for layer in configs[-1].config_layer_stack.layers if layer.source.kind == "project")
    assert project.source.project_config_folder == str(directory) and project.disabled_reason is None
    assert "llm" not in project.config
    await configure(server, "new", profile_id=provider, wire="responses")
    after_user = await predict(server, first, provider)
    after_workspace = await predict(server, second, provider)
    assert after_user.status_code == after_workspace.status_code == 200
    assert after_user.json()["text"] == "    OWNED_NEW;\n", after_user.text
    assert after_workspace.json()["text"] == "    OWNED_NEW;\n", after_workspace.text
    assert [row["endpoint"] for row in server.requests] == ["old", "new", "new"]
    assert all(row["headers"]["x-owned-revision"] == "new" for row in server.requests[-2:])
    assert [config.agent.compaction_keep_recent_tokens for config in configs] == [12345, 20000, 12345]
    assert after_user.json()["path_uri"] == (server.roots["A"] / "main.py").as_uri()
    assert after_workspace.json()["path_uri"] == (server.roots["B"] / "main.py").as_uri()
