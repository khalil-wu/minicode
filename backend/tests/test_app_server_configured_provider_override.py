"""Native provider identities must survive RPC validation and reach their owner.

Source: Codex 37103d7f core/src/config/mod.rs model_providers lookup and
app-server/src/request_processors/thread_processor.rs typesafe model_provider
override. Paired native-process receipts are retained under local output/.
"""
from __future__ import annotations

import json

import pytest

from backend.app_server.service import AppServerService
from backend.conversations.repository import ConversationRepository
from backend.tests.guardian_http_fixture import classifier_events, http_endpoint, send_sse
from backend.tests.test_app_server_prompt_and_shell_lifecycle import _RpcHarness, _isolate_settings_env


@pytest.mark.asyncio
@pytest.mark.parametrize("provider_scope", ["codex_toml", "user_settings"])
async def test_configured_provider_id_survives_thread_lifecycle_and_reaches_http(tmp_path, monkeypatch, provider_scope):
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    codex_home = tmp_path / "codex-home"
    codex_home.mkdir()
    monkeypatch.setenv("CODEX_HOME", str(codex_home))
    monkeypatch.setenv("OPENAI_API_KEY", "")
    monkeypatch.setenv("CUSTOM_API_KEY", "")
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    other_workspace = tmp_path / "other-workspace"
    other_workspace.mkdir()
    provider = "paired_native_provider"

    async def respond(request, reader, writer):
        assert request.method == "POST" and request.path == "/v1/responses"
        await send_sse(writer, classifier_events(request.index, choice="configured-provider", encrypted=False))

    async with http_endpoint(respond) as endpoint:
        payload = {"projects": {str(workspace): {"trust_level": "trusted"}},
            "features": {"hooks": False, "memories": False},
            "agent": {"code_mode_only": False, "max_iterations": 4}}
        if provider_scope == "codex_toml":
            (codex_home / "config.toml").write_text(
                'model = "gpt-5.4"\nmodel_provider = "paired_native_provider"\n'
                '[model_providers.paired_native_provider]\nname = "Paired native provider"\n'
                f'base_url = {json.dumps(endpoint.url + "/v1")}\n'
                'wire_api = "responses"\nrequires_openai_auth = false\nsupports_websockets = false\n'
            )
        else:
            payload.update(model="gpt-5.4", model_provider=provider,
                model_providers={provider: {"name": "Paired native provider", "base_url": endpoint.url + "/v1",
                    "wire_api": "responses", "requires_openai_auth": False, "supports_websockets": False}})
        settings.write_text(json.dumps(payload))
        service = AppServerService(repository=ConversationRepository(tmp_path / "repository"), default_workspace=other_workspace)
        rpc = _RpcHarness(service)
        try:
            await rpc.init()
            created = await rpc.rpc(2, "thread/start", {"cwd": str(workspace), "modelProvider": provider,
                "approvalPolicy": "never", "sandbox": "danger-full-access"})
            thread_id = created["thread"]["id"]
            assert created["modelProvider"] == provider
            await rpc.rpc(3, "thread/settings/update", {"threadId": thread_id, "modelProvider": provider})
            assert service.repository.get_conversation(thread_id).model_selection["provider"] == provider
            resumed = await rpc.rpc(4, "thread/resume", {"threadId": thread_id, "modelProvider": provider})
            assert resumed["modelProvider"] == provider
            forked = await rpc.rpc(5, "thread/fork", {"threadId": thread_id, "modelProvider": provider})
            assert forked["modelProvider"] == provider
            child_id = forked["thread"]["id"]
            mark = len(rpc.transport.all_messages)
            begun = await rpc.rpc(6, "turn/start", {"threadId": child_id, "modelProvider": provider,
                "input": [{"type": "text", "text": "Use the configured provider identity."}]})
            completed = await rpc.wait_for_notification("turn/completed", after_index=mark,
                predicate=lambda event: event["params"]["turn"]["id"] == begun["turn"]["id"], timeout=20)
            assert completed["params"]["turn"]["status"] == "completed"
            assert len(endpoint.requests) == 1
            assert endpoint.requests[0].body["model"] == "gpt-5.4"
            assert service.repository.get_conversation(child_id).model_selection["provider"] == provider
            invalid = await rpc.rpc_raw(7, "thread/start", {"cwd": str(workspace), "modelProvider": "unconfigured-provider"})
            assert invalid["error"]["code"] == -32602
            assert "unconfigured-provider" in invalid["error"]["message"]
        finally:
            await rpc.close()
            await service.shutdown()
