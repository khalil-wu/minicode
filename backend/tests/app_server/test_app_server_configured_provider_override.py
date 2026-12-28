"""Native provider identities must survive RPC validation and reach their owner.

Source: Codex 37103d7f core/src/config/mod.rs model_providers lookup and
app-server/src/request_processors/thread_processor.rs typesafe model_provider
override. Paired native-process receipts are retained under local output/.
"""
from __future__ import annotations

import asyncio
import json

import pytest

from backend.app_server.service import AppServerService
from backend.conversations.repository import ConversationRepository
from backend.tests.support.guardian_http_fixture import classifier_events, http_endpoint, send_sse
from backend.tests.app_server.test_app_server_prompt_and_shell_lifecycle import _RpcHarness, _isolate_settings_env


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


@pytest.mark.asyncio
@pytest.mark.parametrize("typed", [True, False])
async def test_rejoin_preserves_live_owner_and_rejects_cold_provider_change(tmp_path, monkeypatch, typed):
    """37103d7f thread_processor.rs::resume_running_thread and config_manager.rs::load_for_resume."""
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    first = tmp_path / "first"
    second = tmp_path / "second"
    for path in (first, second):
        path.mkdir()
        (path / "AGENTS.md").write_text(path.name)
    settings.write_text(json.dumps({"features": {"hooks": False, "memories": False}}))
    service = AppServerService(repository=ConversationRepository(tmp_path / "store"), default_workspace=first)
    owner = _RpcHarness(service)
    other = _RpcHarness(service)
    try:
        await owner.init()
        await other.init()
        original = await owner.rpc(2, "thread/start", {
            "cwd": str(first), "model": "gpt-5.4", "modelProvider": "openai",
            "approvalPolicy": "never", "sandbox": "danger-full-access",
        })
        tid = original["thread"]["id"]
        assert original["sandbox"] == {"type": "dangerFullAccess"}
        before = service.repository.get_conversation(tid)
        route = {"modelProvider": "anthropic"} if typed else {"config": {"model_provider": "anthropic"}}
        params = {
            "threadId": tid, "cwd": str(second), "model": "gpt-5.3-codex", **route,
            "approvalPolicy": "on-request", "sandbox": "read-only", "serviceTier": "default",
            "approvalsReviewer": "auto_review", "personality": "pragmatic",
            "runtimeWorkspaceRoots": [str(second)], "baseInstructions": "new config",
        }
        live = await other.rpc(2, "thread/resume", params)
        for field in ("cwd", "model", "modelProvider", "approvalPolicy", "sandbox", "serviceTier", "approvalsReviewer"):
            assert live[field] == original[field]
        assert str(first / "AGENTS.md") in live["instructionSources"]
        assert str(second / "AGENTS.md") not in live["instructionSources"]
        assert service.repository.get_conversation(tid).revision == before.revision
        await owner.rpc(3, "thread/unsubscribe", {"threadId": tid})
        invalid = await other.rpc_raw(3, "thread/resume", {"threadId": tid, "history": []})
        assert invalid["error"] == {"code": -32600, "message": f"cannot resume thread {tid} with history while it is already running"}
        await other.rpc(4, "thread/unsubscribe", {"threadId": tid})
        rejected = await other.rpc_raw(5, "thread/resume", params)
        assert rejected["error"] == {
            "code": -32600,
            "message": "failed to load configuration: Cannot change this thread's model provider from "
                       "`openai` to `anthropic` on resume.",
        }
        assert service.repository.get_conversation(tid).revision == before.revision
        assert tid not in (await other.rpc(6, "thread/loaded/list", {}))["data"]
        restored = await other.rpc(7, "thread/resume", {**params, "modelProvider": "openai"})
        for field in ("cwd", "model", "approvalPolicy", "serviceTier", "approvalsReviewer"):
            assert restored[field] == params[field]
        assert restored["sandbox"] == {"type": "readOnly", "networkAccess": False}
        assert service.repository.get_conversation(tid).context_snapshot["app_server_policy"]["sandbox_mode"] == params["sandbox"]
        assert str(second / "AGENTS.md") in restored["instructionSources"]
        assert restored["modelProvider"] == "openai"
    finally:
        await owner.close()
        await other.close()
        await service.shutdown()


@pytest.mark.asyncio
async def test_simultaneous_resumes_share_one_restored_session(tmp_path, monkeypatch):
    _isolate_settings_env(monkeypatch, tmp_path)
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    repo = ConversationRepository(tmp_path / "store")
    service = AppServerService(repository=repo, default_workspace=workspace)
    first, second = _RpcHarness(service), _RpcHarness(service)
    try:
        await first.init()
        await second.init()
        started = await first.rpc(2, "thread/start", {"cwd": str(workspace), "model": "gpt-5.4"})
        tid = started["thread"]["id"]
        await first.rpc(3, "thread/unsubscribe", {"threadId": tid})
        options = [("gpt-5.3-codex", "read-only"), ("gpt-5.4", "workspace-write")]
        results = await asyncio.gather(*(
            rpc.rpc(4, "thread/resume", {"threadId": tid, "model": model, "sandbox": sandbox})
            for rpc, (model, sandbox) in zip((first, second), options)
        ))
        saved = repo.get_conversation(tid)
        selected = (saved.model_selection["model"], saved.context_snapshot["app_server_policy"]["sandbox_mode"])
        assert selected in options
        sandbox = {
            "read-only": {"type": "readOnly", "networkAccess": False},
            "workspace-write": {"type": "workspaceWrite", "writableRoots": [], "networkAccess": False,
                                "excludeTmpdirEnvVar": False, "excludeSlashTmp": False},
        }[selected[1]]
        assert [(result["model"], result["sandbox"]) for result in results] == [(selected[0], sandbox)] * 2
    finally:
        await first.close()
        await second.close()
        await service.shutdown()


@pytest.mark.asyncio
@pytest.mark.parametrize("blocked", ["missing", "policy"])
async def test_configured_default_survives_restart_and_recovery(tmp_path, monkeypatch, blocked):
    """The saved route is validated first even if a client supplies another valid provider."""
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    requirements = tmp_path / "requirements.toml"
    monkeypatch.setenv("MINICODE_REQUIREMENTS_FILE", str(requirements))
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    store = tmp_path / "store"

    async def respond(request, reader, writer):
        await send_sse(writer, classifier_events(request.index, choice="restored route", encrypted=False))

    async with http_endpoint(respond) as endpoint:
        providers = {name: {
            "name": name, "base_url": f"{endpoint.url}/{name}/v1", "wire_api": "responses",
            "requires_openai_auth": False, "supports_websockets": False,
        } for name in ("original", "alternative")}
        payload = {
            "model_provider": "original", "model": "gpt-5.4", "model_providers": providers,
            "features": {"hooks": False, "memories": False},
            "projects": {str(workspace): {"trust_level": "trusted"}},
        }
        settings.write_text(json.dumps(payload))
        service = AppServerService(repository=ConversationRepository(store), default_workspace=workspace)
        rpc = _RpcHarness(service)
        try:
            await rpc.init()
            started = await rpc.rpc(2, "thread/start", {"cwd": str(workspace), "approvalPolicy": "never"})
            tid = started["thread"]["id"]
            assert started["modelProvider"] == "original"
            await rpc.rpc(3, "turn/start", {"threadId": tid, "input": [{"type": "text", "text": "before"}]})
            assert (await rpc.wait_for_notification("turn/completed"))["params"]["turn"]["status"] == "completed"
        finally:
            await rpc.close()
            await service.shutdown()

        payload.update(model_provider="alternative", model="gpt-5.3-codex")
        if blocked == "missing":
            payload["model_providers"] = {"alternative": providers["alternative"]}
            error_data = {"type": "modelProviderNotConfigured", "modelProvider": "original"}
        else:
            requirements.write_text('model_provider = "alternative"\n')
            error_data = {"type": "modelProviderPolicyConflict", "modelProvider": "original",
                          "requiredModelProvider": "alternative"}
        settings.write_text(json.dumps(payload))
        service = AppServerService(repository=ConversationRepository(store), default_workspace=workspace)
        rpc = _RpcHarness(service)
        try:
            await rpc.init()
            for i, override in enumerate(({}, {"modelProvider": "alternative"}, {"config": {"model_provider": "alternative"}})):
                denied = await rpc.rpc_raw(2 + i, "thread/resume", {"threadId": tid, **override})
                assert denied["error"]["code"] == -32600
                assert denied["error"]["data"] == error_data
            read = await rpc.rpc(5, "thread/read", {"threadId": tid, "includeTurns": True})
            assert read["thread"]["modelProvider"] == "original"
            assert len(read["thread"]["turns"]) == len(endpoint.requests) == 1
            requirements.write_text("")
            settings.write_text(json.dumps({**payload, "model_providers": providers}))
            resumed = await rpc.rpc(6, "thread/resume", {"threadId": tid})
            assert (resumed["modelProvider"], resumed["model"]) == ("original", "gpt-5.4")
            await rpc.rpc(7, "turn/start", {"threadId": tid, "input": [{"type": "text", "text": "after"}]})
            assert (await rpc.wait_for_notification("turn/completed"))["params"]["turn"]["status"] == "completed"
            assert [(r.path, r.body["model"]) for r in endpoint.requests] == [("/original/v1/responses", "gpt-5.4")] * 2
        finally:
            await rpc.close()
            await service.shutdown()
