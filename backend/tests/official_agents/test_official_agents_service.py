from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
import json
from pathlib import Path
import sys

from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest

from backend.services.official_agents_service import OfficialAgentError, OfficialAgentsService


class NativeClient:
    def __init__(self, *, signed_in=True):
        self.initialize_result = {"userAgent": "codex/0.166.0", "agentInfo": {"version": "1.5.12"},
            "agentCapabilities": {"auth": {"logout": True}}}
        self.notifications = asyncio.Queue()
        self.calls = []
        self.signed_in = signed_in
        self.closed = False

    async def request(self, method, params=None, timeout=30):
        self.calls.append((method, params))
        if method == "account/read":
            return {"account": {"type": "chatgpt", "email": "fixture@example.test"} if self.signed_in else None}
        if method == "model/list":
            return {"data": [{"id": "model-internal", "model": "model-real", "displayName": "Official model",
                "supportedReasoningEfforts": [{"reasoningEffort": "high"}]}], "nextCursor": None}
        if method == "account/login/start":
            return {"loginId": "native-login", "authUrl": "https://auth.openai.com/oauth/authorize?state=fixture"}
        if method == "session/new":
            return {"sessionId": "native-session", "configOptions": [{"id": "model", "options": [
                {"group": "Google", "options": [{"value": "account-model", "name": "Account model"}]}]}]}
        return {}

    async def respond(self, request_id, result=None, error=None):
        self.calls.append(("respond", {"id": request_id, "error": error}))


def factory_for(client):
    @asynccontextmanager
    async def factory(spec):
        try:
            yield client
        finally:
            client.closed = True
    return factory


async def create_service(tmp_path, monkeypatch, provider="codex", client=None):
    # No native profile, user's vault, or real login is opened by these tests.
    import backend.official_agents.runtime as runtime
    monkeypatch.setattr(runtime, "supports_execution", lambda value: value in {"codex", "antigravity", "grok", "kiro", "fx", "acp"})
    service = OfficialAgentsService(state_dir=tmp_path / "state", client_factory=factory_for(client or NativeClient()))
    result = await service.create({"provider": provider, "binary_path": sys.executable})
    return service, result["connection"]["id"]


async def settle(service, connection_id):
    await service._tasks[connection_id]
    return service.get_connection(connection_id)["connection"]


@pytest.mark.asyncio
async def test_catalog_configuration_and_rest_are_independent_of_conversations(tmp_path, monkeypatch):
    service, connection_id = await create_service(tmp_path, monkeypatch)
    assert {row["id"] for row in service.list_connections()["providers"]} == {
        "codex", "claude", "cursor", "antigravity",
        "qoder", "codebuddy", "kimi", "qwen", "minimax", "glm", "gemini", "copilot",
        "cline", "kilo", "goose", "mistral", "droid", "auggie", "amp", "junie", "devin",
        "grok", "kiro", "opencode", "pi", "muse", "fx", "acp",
    }
    from backend.api import routes_official_agents
    monkeypatch.setattr(routes_official_agents, "get_official_agents_service", lambda: service)
    app = FastAPI()
    app.include_router(routes_official_agents.router)
    with TestClient(app) as http:
        response = http.get("/api/official-agents")
        assert response.status_code == 200
        assert response.headers["cache-control"] == "no-store"
        assert response.json()["connections"][0]["id"] == connection_id
        assert http.get("/api/official-agents/not-a-connection").status_code == 404
        assert http.post("/api/official-agents", json={"provider": "invented"}).status_code == 400
        assert http.post("/api/official-agents", json={"provider": "codex", "token": "not-saved"}).status_code == 422
    persisted = json.loads(service.config_path.read_text())
    assert set(persisted["connections"][0]) == {"id", "provider", "name", "binary_path", "enabled", "arguments"}
    assert not service.get_connection(connection_id)["connection"]["can_run"]
    assert service.get_connection(connection_id)["connection"]["state"] == "unverified"
    await service.close()


@pytest.mark.asyncio
async def test_codex_refresh_uses_account_and_native_model_list(tmp_path, monkeypatch):
    native = NativeClient()
    service, connection_id = await create_service(tmp_path, monkeypatch, client=native)
    result = await service.start(connection_id, "refresh")
    assert result["connection"]["operation"]["status"] == "pending"
    assert result["connection"]["state"] == "checking"
    connection = await settle(service, connection_id)
    assert native.calls == [
        ("account/read", {}),
        ("model/list", {"cursor": None, "limit": 100}),
        ("account/rateLimits/read", {}),
    ]
    assert connection["auth"]["label"] == "fixture@example.test"
    assert connection["models"][0]["id"] == "model-real"
    assert connection["can_run"]
    assert connection["state"] == "ready"
    assert native.closed
    assert "fixture@example.test" not in service.config_path.read_text()
    await service.close()


@pytest.mark.asyncio
async def test_signed_out_native_account_never_marks_connection_ready(tmp_path, monkeypatch):
    native = NativeClient(signed_in=False)
    service, connection_id = await create_service(tmp_path, monkeypatch, client=native)
    await service.start(connection_id, "refresh")
    connection = await settle(service, connection_id)
    assert connection["auth"]["status"] == "signed_out"
    assert connection["state"] == "signed_out"
    assert connection["models"] == []
    assert not connection["can_run"]
    assert [method for method, _ in native.calls] == ["account/read"]
    await service.close()


@pytest.mark.asyncio
async def test_login_requires_matching_native_completion_and_cancel_cleans_owner(tmp_path, monkeypatch):
    native = NativeClient()
    service, connection_id = await create_service(tmp_path, monkeypatch, client=native)
    first = await service.start(connection_id, "login")
    await asyncio.sleep(0)
    native.notifications.put_nowait({"method": "account/login/completed", "params": {"loginId": "other", "success": True}})
    await asyncio.sleep(0)
    assert not service._tasks[connection_id].done()
    with pytest.raises(OfficialAgentError, match="已失效"):
        await service.cancel(connection_id, "wrong-operation")
    assert not service._tasks[connection_id].done()
    await service.cancel(connection_id, first["connection"]["operation"]["id"])
    assert ("account/login/cancel", {"loginId": "native-login"}) in native.calls
    assert service.get_connection(connection_id)["connection"]["operation"]["status"] == "cancelled"
    assert not service._operation_clients
    assert native.closed
    await service.close()


@pytest.mark.asyncio
async def test_native_login_success_is_followed_by_real_account_and_models(tmp_path, monkeypatch):
    native = NativeClient()
    service, connection_id = await create_service(tmp_path, monkeypatch, client=native)
    await service.start(connection_id, "login")
    await asyncio.sleep(0)
    native.notifications.put_nowait({"method": "account/login/completed", "params": {"loginId": "native-login", "success": True}})
    connection = await settle(service, connection_id)
    assert connection["operation"]["status"] == "completed"
    assert connection["operation"]["authorization_url"] is None
    assert connection["can_run"]
    assert [method for method, _ in native.calls] == ["account/login/start", "account/read", "model/list", "account/rateLimits/read"]
    await service.close()


@pytest.mark.asyncio
async def test_disable_stops_sessions_and_retains_verified_installation_for_reenable(tmp_path, monkeypatch):
    service, connection_id = await create_service(tmp_path, monkeypatch)
    await service.start(connection_id, "refresh")
    before = await settle(service, connection_id)
    stopped = []
    async def stop(): stopped.append(True)
    service.register_session(connection_id, stop)
    await service.update(connection_id, {"enabled": False})
    assert stopped == [True]
    disabled = service.get_connection(connection_id)["connection"]
    assert disabled["state"] == "disabled"
    assert not disabled["can_run"]
    assert disabled["runtime"] == before["runtime"]
    assert disabled["auth"] == before["auth"]
    assert disabled["models"] == before["models"]
    with pytest.raises(OfficialAgentError, match="停用"):
        service.register_session(connection_id, stop)
    reenabled = (await service.update(connection_id, {"enabled": True}))["connection"]
    assert reenabled["state"] == "ready"
    assert reenabled["can_run"]
    assert stopped == [True]
    await service.close()


@pytest.mark.asyncio
async def test_managed_profiles_remove_competing_auth_and_preserve_user_home(tmp_path, monkeypatch):
    monkeypatch.setenv("OPENAI_API_KEY", "fixture-ambient")
    monkeypatch.setenv("GEMINI_API_KEY", "fixture-ambient")
    monkeypatch.setenv("CODEX_HOME", str(tmp_path / "user-codex"))
    service, connection_id = await create_service(tmp_path, monkeypatch)
    spec = service.connection_launch_spec(connection_id)
    assert "OPENAI_API_KEY" not in spec["env"]
    assert "GEMINI_API_KEY" not in spec["env"]
    assert spec["env"]["CODEX_HOME"] != str(tmp_path / "user-codex")
    assert not (tmp_path / "user-codex").exists()
    assert spec["protocol"] == "codex"
    assert "token" not in service.config_path.read_text().lower()
    await service.close()


@pytest.mark.asyncio
async def test_official_connections_do_not_share_host_model_settings_or_other_agents_keys(tmp_path, monkeypatch):
    ambient = {
        "LLM_PROVIDER", "CUSTOM_BASE_URL", "CUSTOM_MODEL", "CUSTOM_SMALL_FAST_MODEL", "OPENAI_BASE_URL",
        "OPENAI_MODEL", "ANTHROPIC_CUSTOM_HEADERS", "ANTHROPIC_MODEL", "ANTHROPIC_FOUNDRY_API_KEY",
        "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "AZURE_OPENAI_API_KEY",
        "CHATGPT_ACCESS_TOKEN", "CODEX_API_KEY", "CODEX_WS_AUTH_TOKEN", "MINICODE_OAUTH_TOKEN",
        "GOOGLE_APPLICATION_CREDENTIALS", "MINICODE_PROFILE_API_KEY_CUSTOM", "MiNiCoDe_Provider_Headers_A",
        "CUSTOM_API_KEY_TEST", "MINICODE_CUSTOM_IMAGE_API_KEY_1", "XAI_API_KEY", "GLM_API_KEY",
        "QODER_PERSONAL_ACCESS_TOKEN",
    }
    for name in ambient:
        monkeypatch.setenv(name, "synthetic-value")
    monkeypatch.setenv("FIXTURE_VISIBLE", "public")
    service, first = await create_service(tmp_path, monkeypatch)
    try:
        profiles = set()
        for provider, permitted in [
            ("codex", set()), ("codex", set()), ("acp", set()), ("grok", {"XAI_API_KEY"}),
            ("glm", {"GLM_API_KEY"}), ("qoder", {"QODER_PERSONAL_ACCESS_TOKEN"}),
        ]:
            connection = first if not profiles else (await service.create({
                "provider": provider, "binary_path": sys.executable,
            }))["connection"]["id"]
            spec = service.connection_launch_spec(connection, cwd=tmp_path)
            assert ambient.intersection(spec["env"]) == permitted
            assert spec["env"]["FIXTURE_VISIBLE"] == "public"
            if provider == "codex":
                assert spec["env"]["CODEX_HOME"] == spec["profile_path"]
            else:
                assert "CODEX_HOME" not in spec["env"]
            assert spec["profile_path"] not in profiles
            profiles.add(spec["profile_path"])
    finally:
        await service.close()


@pytest.mark.asyncio
async def test_codex_default_account_uses_desktop_cli_before_path_and_respects_explicit_binary(tmp_path, monkeypatch):
    monkeypatch.delenv("MINICODE_DESKTOP_OWNED", raising=False)
    service = OfficialAgentsService(state_dir=tmp_path / "state", client_factory=factory_for(NativeClient(signed_in=False)))
    shim = tmp_path / "codex"
    shim.touch(mode=0o700)
    monkeypatch.setattr(service, "_resolve_command_in_path", lambda provider: str(shim))
    monkeypatch.setenv("MINICODE_CODEX_CLI_PATH", sys.executable)
    try:
        created = await service.create({"provider": "codex"})
        cid = created["connection"]["id"]
        await service.start(cid, "refresh")
        result = await settle(service, cid)
        assert result["runtime"]["available"] and result["runtime"]["path"] == sys.executable
        assert result["state"] == "signed_out"
        spec = service.connection_launch_spec(cid)
        assert spec["command"] == sys.executable and spec["args"] == ["app-server"]
        assert spec["env"]["CODEX_HOME"] == str(tmp_path / "state" / "official-agents" / "codex" / cid)
        assert "MINICODE_CODEX_CLI_PATH" not in spec["env"]
        assert service._resolve_binary({"provider": "claude"}) == str(shim)
        await service.update(cid, {"binary_path": str(shim)})
        assert service.connection_launch_spec(cid)["command"] == str(shim)
        await service.update(cid, {"binary_path": str(tmp_path / "missing")})
        with pytest.raises(OfficialAgentError, match="找不到"):
            service.connection_launch_spec(cid)
        await service.update(cid, {"binary_path": ""})
        for invalid in ("", "relative-cli", str(tmp_path), str(tmp_path / "missing")):
            monkeypatch.setenv("MINICODE_CODEX_CLI_PATH", invalid)
            assert service.connection_launch_spec(cid)["command"] == str(shim)
    finally:
        await service.close()


@pytest.mark.asyncio
async def test_desktop_codex_invalid_runtime_never_falls_back_to_path_or_stale_models(tmp_path, monkeypatch):
    native = NativeClient()
    service = OfficialAgentsService(state_dir=tmp_path / "state", client_factory=factory_for(native))
    shim = tmp_path / "codex"
    shim.touch(mode=0o700)
    monkeypatch.setattr(service, "_resolve_command_in_path", lambda provider: str(shim))
    monkeypatch.setenv("MINICODE_DESKTOP_OWNED", "1")
    monkeypatch.setenv("MINICODE_CODEX_CLI_PATH", sys.executable)
    try:
        cid = (await service.create({"provider": "codex"}))["connection"]["id"]
        await service.start(cid, "refresh")
        ready = await settle(service, cid)
        assert ready["can_run"] and ready["models"]
        native.calls.clear()
        invalid_paths = ["relative-cli", str(tmp_path), str(tmp_path / "missing"), ""]
        if sys.platform != "win32":
            non_executable = tmp_path / "not-executable"
            non_executable.touch(mode=0o600)
            invalid_paths.insert(0, str(non_executable))
        for invalid in invalid_paths:
            monkeypatch.setenv("MINICODE_CODEX_CLI_PATH", invalid)
            with pytest.raises(OfficialAgentError, match="找不到"):
                service.connection_launch_spec(cid)
            stale = service.get_connection(cid)["connection"]
            assert stale["state"] == "not_installed" and not stale["can_run"] and not stale["models"]
            assert not stale["runtime"]["available"] and stale["runtime"]["path"] is None
        for action in ("refresh", "login"):
            await service.start(cid, action)
            failed = await settle(service, cid)
            assert failed["operation"]["status"] == "error" and failed["state"] == "not_installed"
            assert not failed["runtime"]["available"] and not failed["can_run"] and not failed["models"]
        assert not native.calls
        await service.update(cid, {"binary_path": sys.executable})
        assert service.connection_launch_spec(cid)["command"] == sys.executable
        await service.update(cid, {"binary_path": ""})
        monkeypatch.delenv("MINICODE_CODEX_CLI_PATH")
        assert service.connection_launch_spec(cid)["command"] == str(shim)
    finally:
        await service.close()


@pytest.mark.asyncio
@pytest.mark.skipif(sys.platform == "win32", reason="POSIX launcher fixture")
async def test_codex_startup_failure_is_not_an_auth_failure_and_retries_cleanly(tmp_path, monkeypatch):
    service = OfficialAgentsService(state_dir=tmp_path / "state")
    cli = tmp_path / "codex"
    cli.write_text("#!/bin/sh\necho 'private-diagnostic' >&2\nexit 126\n")
    cli.chmod(0o700)
    monkeypatch.setenv("MINICODE_CODEX_CLI_PATH", str(cli))
    try:
        cid = (await service.create({"provider": "codex"}))["connection"]["id"]
        await service.start(cid, "login")
        failed = await settle(service, cid)
        assert failed["operation"]["failure_stage"] == "startup"
        assert failed["auth"]["status"] == "unknown" and not failed["can_run"]
        assert "退出码 126" in failed["error"]
        assert "private-diagnostic" not in json.dumps(failed)
        service._client_factory = factory_for(NativeClient(signed_in=False))
        await service.start(cid, "refresh")
        retried = await settle(service, cid)
        assert retried["state"] == "signed_out" and not retried.get("error")
        assert "failure_stage" not in (retried.get("operation") or {})
    finally:
        await service.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("exit_code", [126, 127, None])
async def test_failed_reverification_invalidates_only_the_failed_accounts_models(tmp_path, monkeypatch, exit_code):
    from backend.official_agents.transport import AgentProtocolError, AgentStartupError

    class FailedClient(NativeClient):
        async def request(self, method, params=None, timeout=30):
            if exit_code is None:
                raise AgentProtocolError("probe failed", safe=True)
            raise AgentStartupError(f"exit {exit_code}", code=exit_code, safe=True)

    service, cid = await create_service(tmp_path, monkeypatch)
    try:
        sibling = (await service.create({"provider": "codex", "binary_path": sys.executable}))["connection"]["id"]
        for target in (cid, sibling):
            await service.start(target, "refresh")
            ready = await settle(service, target)
            assert ready["can_run"] and ready["models"][0]["id"] == "model-real"

        service._client_factory = factory_for(FailedClient())
        pending = (await service.start(cid, "refresh"))["connection"]
        assert pending["operation"]["status"] == "pending"
        assert pending["can_run"] and pending["models"] == ready["models"]

        failed = await settle(service, cid)
        assert failed["state"] == "error" and failed["operation"]["status"] == "error"
        if exit_code:
            assert failed["operation"]["failure_stage"] == "startup"
        assert not failed["can_run"] and not failed.get("verify_on_use") and failed["models"] == []
        accounts = {row["id"]: row for row in service.list_connections()["connections"]}
        assert accounts[cid]["models"] == []
        assert accounts[sibling]["can_run"] and accounts[sibling]["models"] == ready["models"]

        service._client_factory = factory_for(NativeClient())
        retry = (await service.start(cid, "refresh"))["connection"]
        assert not retry["can_run"] and retry["models"] == []
        recovered = await settle(service, cid)
        assert recovered["can_run"] and recovered["models"] == ready["models"]
        assert not recovered.get("error") and "failure_stage" not in recovered["operation"]
    finally:
        await service.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("status", ["error", "signed_out"])
async def test_rejected_native_probe_cannot_advertise_models(tmp_path, monkeypatch, status):
    class RejectedProbe(NativeClient):
        async def probe(self):
            return {"auth": {"status": status, "message": "sign in required"}, "models": [{"id": "old"}]}

    service, cid = await create_service(tmp_path, monkeypatch, provider="acp", client=RejectedProbe())
    try:
        await service.start(cid, "refresh")
        rejected = await settle(service, cid)
        assert rejected["auth"]["status"] == status
        assert rejected["auth"]["message"] == "sign in required"
        assert not rejected["can_run"] and rejected["models"] == []
    finally:
        await service.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("failure", ["startup", "protocol", "replaced"])
async def test_restored_catalog_does_not_survive_a_failed_runtime_start(tmp_path, monkeypatch, failure):
    from backend.official_agents.transport import AgentProtocolError, AgentStartupError

    class FailedClient(NativeClient):
        async def request(self, method, params=None, timeout=30):
            if failure == "protocol":
                # Only a transport startup failure has the startup stage.
                raise AgentProtocolError("exit 126", code=126, safe=True)
            if failure == "replaced":
                index.write_text("new fixture index")
                new_owner = catalog.owner(row, service._resolve_binary(row))
                assert new_owner and new_owner != owner
                catalog.filter_and_save({**spec, "catalog_owner": new_owner}, [{"id": "new"}], {"FIXTURE_KEY"})
            raise AgentStartupError("exit 126", code=126, safe=True)

    service, cid = await create_service(tmp_path, monkeypatch, provider="acp", client=FailedClient())
    try:
        row = service.get_connection_config(cid)
        index = service._secret_file(cid)
        index.parent.mkdir(parents=True, exist_ok=True)
        index.touch(mode=0o600)
        monkeypatch.setattr(service, "_secret_index", lambda _: ({"FIXTURE_KEY"}, None))
        catalog = service._catalog(cid)
        owner = catalog.owner(row, service._resolve_binary(row))
        assert owner
        spec = {"env": {}, "cwd": str(tmp_path), "catalog_owner": owner}
        catalog.filter_and_save(spec, [{"id": "old"}], {"FIXTURE_KEY"})

        async def setup_spec(*_args):
            return spec

        monkeypatch.setattr(service, "_setup_spec", setup_spec)
        assert service._defer_protected_acp(row)
        before = service.get_connection(cid)["connection"]
        assert before["verify_on_use"] and before["models"][0]["id"] == "old"
        binding = {"provider": "acp", "connection_id": cid, "model": "old"}
        if failure == "replaced":
            with pytest.raises(OfficialAgentError, match="连接状态已变更"):
                await service.turn_launch_spec(binding, str(tmp_path))
            stale = service.get_connection(cid)["connection"]
            assert not stale.get("operation") and not stale.get("error") and not stale["models"]
            assert service._defer_protected_acp(row)
            current = service.get_connection(cid)["connection"]
            assert current["verify_on_use"] and current["models"][0]["id"] == "new"
            return
        with pytest.raises(OfficialAgentError, match="exit 126"):
            await service.turn_launch_spec(binding, str(tmp_path))
        failed = service.get_connection(cid)["connection"]
        assert not failed["models"] and not failed.get("verify_on_use")
        assert failed["state"] == "error" and not failed["can_run"]
        op = failed["operation"]
        assert op["type"] == "refresh" and op["status"] == "error"
        assert op["message"] == failed["error"] == "exit 126"
        if failure == "startup":
            assert op["failure_stage"] == "startup"
            assert index.exists() and not catalog.path.exists()
        else:
            assert "failure_stage" not in op
            assert index.exists() and catalog.path.exists()

        service._client_factory = factory_for(NativeClient())
        pending = (await service.start(cid, "refresh"))["connection"]
        assert pending["operation"]["id"] != op["id"]
        assert "failure_stage" not in pending["operation"] and not pending.get("error")
        recovered = await settle(service, cid)
        assert recovered["can_run"] and recovered["models"][0]["id"] == "account-model"
        assert not recovered.get("error") and "failure_stage" not in recovered["operation"]
    finally:
        await service.close()


@pytest.mark.asyncio
async def test_missing_binary_does_not_claim_installed_or_logged_in(tmp_path, monkeypatch):
    service, connection_id = await create_service(tmp_path, monkeypatch)
    await service.update(connection_id, {"binary_path": str(tmp_path / "absent")})
    await service.start(connection_id, "refresh")
    result = await settle(service, connection_id)
    assert not result["runtime"]["available"]
    assert result["state"] == "not_installed"
    assert result["operation"]["status"] == "error"
    assert not result["can_run"]
    await service.close()


@pytest.mark.asyncio
async def test_antigravity_real_code_child_and_session_validation(tmp_path, monkeypatch):
    executable = tmp_path / "agy-fixture"
    executable.write_text("#!" + sys.executable + "\nimport sys\nprint('https://accounts.google.com/o/oauth2/auth?state=expected&response_type=code&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback',flush=True)\ncode=sys.stdin.readline().strip()\nsys.exit(0 if code == 'fixture-code' else 2)\n")
    executable.chmod(0o700)
    native = NativeClient()
    service, connection_id = await create_service(tmp_path, monkeypatch, "antigravity", native)
    await service.update(connection_id, {"binary_path": str(executable)})
    started = await service.connect("antigravity")
    assert started["connection"]["id"] == connection_id
    operation_id = started["connection"]["operation"]["id"]
    async with asyncio.timeout(5):
        while not service.get_connection(connection_id)["connection"].get("operation", {}).get("requires_code"):
            await asyncio.sleep(0.01)
    with pytest.raises(OfficialAgentError, match="官方回调"):
        await service.submit_code(connection_id, operation_id, "https://antigravity.google/oauth-callback?state=wrong&code=fixture-code")
    await service.submit_code(connection_id, operation_id, "fixture-code")
    connection = await settle(service, connection_id)
    assert connection["operation"]["status"] == "completed"
    assert connection["auth"]["status"] == "signed_in"
    assert connection["models"][0]["id"] == "account-model"
    assert [method for method, _ in native.calls] == ["authenticate", "session/new"]
    assert not service._code_waiters
    await service.close()


@pytest.mark.asyncio
async def test_logout_uses_native_owner_after_stopping_sessions(tmp_path, monkeypatch):
    native = NativeClient()
    service, connection_id = await create_service(tmp_path, monkeypatch, client=native)
    order = []
    async def stop(): order.append("stopped")
    service.register_session(connection_id, stop)
    result = await service.logout(connection_id)
    assert order == ["stopped"]
    assert native.calls == [("account/logout", {})]
    assert result["connection"]["auth"]["status"] == "signed_out"
    assert result["connection"]["state"] == "signed_out"
    await service.close()


@pytest.mark.asyncio
async def test_immediate_cancel_never_leaves_pending_login(tmp_path, monkeypatch):
    service, connection_id = await create_service(tmp_path, monkeypatch)
    result = await service.start(connection_id, "login")
    operation_id = result["connection"]["operation"]["id"]
    await service.cancel(connection_id, operation_id)
    assert service.get_connection(connection_id)["connection"]["operation"]["status"] == "cancelled"
    await service.close()


@pytest.mark.asyncio
async def test_codex_native_transport_handshake_and_profile_env_end_to_end(tmp_path, monkeypatch):
    executable = tmp_path / "codex-fixture"
    executable.write_text("#!" + sys.executable + '''
import json,os,sys
assert sys.argv[1:] == ["app-server"]
assert not {"OPENAI_API_KEY", "CUSTOM_MODEL", "GLM_API_KEY", "AWS_SECRET_ACCESS_KEY"}.intersection(os.environ)
assert "official-agents/codex" in os.environ["CODEX_HOME"]
for line in sys.stdin:
    request=json.loads(line)
    method=request["method"]
    if "id" not in request: continue
    result={}
    if method=="initialize": result={"userAgent":"codex/0.166.0"}
    elif method=="account/read": result={"account":{"type":"chatgpt","email":"native@example.test"}}
    elif method=="model/list": result={"data":[{"model":"native-model","displayName":"Native model"}]}
    print(json.dumps({"id":request["id"],"result":result}),flush=True)
''')
    executable.chmod(0o700)
    for name in ("OPENAI_API_KEY", "CUSTOM_MODEL", "GLM_API_KEY", "AWS_SECRET_ACCESS_KEY"):
        monkeypatch.setenv(name, "fixture-must-not-leak")
    service, connection_id = await create_service(tmp_path, monkeypatch)
    service._client_factory = None
    await service.update(connection_id, {"binary_path": str(executable)})
    await service.start(connection_id, "refresh")
    connection = await settle(service, connection_id)
    assert connection["operation"]["status"] == "completed"
    assert connection["runtime"]["version"] == "0.166.0"
    assert connection["auth"]["label"] == "native@example.test"
    assert connection["models"][0]["id"] == "native-model"
    await service.close()


@pytest.mark.asyncio
async def test_acp_auth_methods_are_native_and_url_consent_belongs_to_exact_login(tmp_path, monkeypatch):
    from backend.official_agents.transport import AgentProtocolError
    class NativeAcp(NativeClient):
        def __init__(self):
            super().__init__(signed_in=False)
            self.initialize_result["authMethods"] = [
                {"id": "browser", "name": "Native OAuth"},
                {"id": "terminal", "name": "Terminal", "type": "terminal", "args": ["login", "space arg"]},
                {"id": "key", "name": "Key", "type": "env_var", "vars": [{"name": "FIXTURE_KEY"}], "link": "https://fixture.test/keys"}]
            self.consent = asyncio.Future()
        async def request(self, method, params=None, timeout=30):
            if method == "authenticate":
                self.calls.append((method, params))
                self.notifications.put_nowait({"id": "tool", "method": "fs/write_text_file", "params": {}})
                self.notifications.put_nowait({"id": "url", "method": "elicitation/create", "params": {
                    "mode": "url", "elicitationId": "native-interaction", "url": "https://fixture.test/login"}})
                assert await self.consent == "accept"
                self.signed_in = True
                return {}
            if method == "session/new" and not self.signed_in:
                raise AgentProtocolError("Authentication required", code=-32000)
            return await super().request(method, params, timeout)
        async def respond(self, request_id, result=None, error=None):
            await super().respond(request_id, result, error)
            if request_id == "url": self.consent.set_result(result["action"])
    native = NativeAcp()
    service, connection_id = await create_service(tmp_path, monkeypatch, "acp", native)
    await service.start(connection_id, "refresh")
    refreshed = await settle(service, connection_id)
    assert refreshed["auth"]["status"] == "signed_out"
    assert not refreshed["can_run"]
    methods = refreshed["auth"]["methods"]
    assert [method["type"] for method in methods] == ["agent", "terminal", "env_var"]
    assert methods[1]["command"].endswith("login 'space arg'")
    assert methods[2]["env_var_names"] == ["FIXTURE_KEY"]
    for invalid in ("key", "terminal", "not-advertised"):
        with pytest.raises(OfficialAgentError): await service.start(connection_id, "login", invalid)
    started = await service.start(connection_id, "login", "browser")
    operation_id = started["connection"]["operation"]["id"]
    async with asyncio.timeout(5):
        while not service._consent_waiters: await asyncio.sleep(0.001)
    pending = service.get_connection(connection_id)["connection"]["operation"]
    assert pending["requires_consent"]
    assert pending["authorization_url"] == "https://fixture.test/login"
    with pytest.raises(OfficialAgentError): await service.respond_login(connection_id, "wrong", "native-interaction", "accept")
    with pytest.raises(OfficialAgentError): await service.respond_login(connection_id, operation_id, "wrong", "accept")
    assert not native.consent.done()
    await service.respond_login(connection_id, operation_id, "native-interaction", "accept")
    completed = await settle(service, connection_id)
    assert completed["operation"]["status"] == "completed"
    assert completed["can_run"]
    assert ("authenticate", {"methodId": "browser"}) in native.calls
    assert any(method == "respond" and params["id"] == "tool" and params["error"]["code"] == -32601 for method, params in native.calls)
    assert not service._consent_waiters
    assert service.get_connection_config(connection_id)["auth_method_id"] == "browser"
    assert service.connection_launch_spec(connection_id)["auth_method_id"] == "browser"
    restored = OfficialAgentsService(state_dir=service.state_dir)
    assert restored.connection_launch_spec(connection_id)["auth_method_id"] == "browser"
    await restored.close()
    assert "fixture.test/login" not in service.config_path.read_text()
    await service.close()


@pytest.mark.asyncio
async def test_acp_rechecks_advertised_methods_before_authenticate(tmp_path, monkeypatch):
    native = NativeClient()
    native.initialize_result["authMethods"] = [{"id": "browser", "name": "Native OAuth"}]
    service, connection_id = await create_service(tmp_path, monkeypatch, "acp", native)
    await service.start(connection_id, "refresh")
    await settle(service, connection_id)
    native.initialize_result["authMethods"] = []
    await service.start(connection_id, "login", "browser")
    connection = await settle(service, connection_id)
    assert connection["operation"]["status"] == "error"
    assert "不再提供" in connection["error"]
    assert not any(method == "authenticate" for method, _ in native.calls)
    await service.close()


@pytest.mark.asyncio
async def test_acp_exit_during_browser_consent_does_not_leave_login_waiting(tmp_path, monkeypatch):
    from backend.official_agents.transport import AgentProtocolError
    exit_now = asyncio.Event()
    class ExitingAcp(NativeClient):
        async def request(self, method, params=None, timeout=30):
            if method == "authenticate":
                self.notifications.put_nowait({"id": "url", "method": "elicitation/create", "params": {
                    "mode": "url", "elicitationId": "native-interaction", "url": "https://fixture.test/login"}})
                await exit_now.wait()
                raise AgentProtocolError("Fixture process exited")
            return await super().request(method, params, timeout)
    native = ExitingAcp()
    native.initialize_result["authMethods"] = [{"id": "browser", "name": "Native OAuth"}]
    service, connection_id = await create_service(tmp_path, monkeypatch, "acp", native)
    await service.start(connection_id, "refresh")
    await settle(service, connection_id)
    await service.start(connection_id, "login", "browser")
    async with asyncio.timeout(5):
        while not service._consent_waiters: await asyncio.sleep(0.001)
        exit_now.set()
        connection = await settle(service, connection_id)
    assert connection["operation"]["status"] == "error"
    assert not connection["operation"]["requires_consent"]
    assert not service._consent_waiters
    await service.close()


@pytest.mark.asyncio
async def test_acp_arguments_remain_literal_and_executable_changes_clear_auth_method(tmp_path, monkeypatch):
    service, connection_id = await create_service(tmp_path, monkeypatch, "acp")
    literal = [" leading", "trailing ", " both ", "", "--label=a b"]
    await service.update(connection_id, {"arguments": literal})
    assert service.get_connection_config(connection_id)["arguments"] == literal
    assert service.connection_launch_spec(connection_id)["args"] == literal
    rows = service._read()
    rows[0]["auth_method_id"] = "fixture-auth"
    service._write(rows)
    await service.update(connection_id, {"name": "renamed"})
    assert service.connection_launch_spec(connection_id)["auth_method_id"] == "fixture-auth"
    await service.update(connection_id, {"arguments": ["new"]})
    assert "auth_method_id" not in service.connection_launch_spec(connection_id)
    for invalid in (["line\nbreak"], ["null\0byte"], [42]):
        with pytest.raises(OfficialAgentError): await service.update(connection_id, {"arguments": invalid})
    await service.close()


@pytest.mark.asyncio
async def test_connection_mutation_blocks_new_session_while_existing_session_stops(tmp_path, monkeypatch):
    service, connection_id = await create_service(tmp_path, monkeypatch)
    stopping, release = asyncio.Event(), asyncio.Event()
    async def stop():
        stopping.set()
        await release.wait()
    service.register_session(connection_id, stop)
    update = asyncio.create_task(service.update(connection_id, {"enabled": False}))
    await asyncio.wait_for(stopping.wait(), 5)
    assert service.get_connection_config(connection_id)["enabled"] is True
    with pytest.raises(OfficialAgentError, match="正在更新") as error:
        service.register_session(connection_id, lambda: None)
    assert error.value.status_code == 409
    release.set()
    await update
    assert service.get_connection_config(connection_id)["enabled"] is False
    assert not service._sessions
    await service.close()


@pytest.mark.asyncio
async def test_renaming_a_verified_account_preserves_runtime_models_and_active_session(tmp_path, monkeypatch):
    native = NativeClient()
    service, connection_id = await create_service(tmp_path, monkeypatch, client=native)
    await service.start(connection_id, "refresh")
    before = await settle(service, connection_id)
    stopped = []
    service.register_session(connection_id, lambda: stopped.append(True))
    renamed = (await service.update(connection_id, {"name": "Renamed account"}))["connection"]
    assert renamed["name"] == "Renamed account"
    assert renamed["state"] == "ready"
    assert renamed["can_run"]
    for field in ("runtime", "auth", "models", "operation"):
        assert renamed[field] == before[field]
    assert stopped == []
    assert [method for method, _ in native.calls] == ["account/read", "model/list", "account/rateLimits/read"]
    changed = (await service.update(connection_id, {"binary_path": str(tmp_path / "new-executable")}))["connection"]
    assert stopped == [True]
    assert changed["state"] == "unverified"
    assert not changed["can_run"]
    assert changed["auth"]["status"] == "unknown"
    assert changed["models"] == []
    await service.close()


@pytest.mark.asyncio
async def test_renaming_during_login_keeps_the_native_authorization_owner(tmp_path, monkeypatch):
    native = NativeClient()
    service, connection_id = await create_service(tmp_path, monkeypatch, client=native)
    started = await service.start(connection_id, "login")
    operation_id = started["connection"]["operation"]["id"]
    async with asyncio.timeout(5):
        while not service.get_connection(connection_id)["connection"]["operation"].get("authorization_url"):
            await asyncio.sleep(0)
    task = service._tasks[connection_id]
    renamed = (await service.update(connection_id, {"name": "Name during sign-in"}))["connection"]
    assert renamed["state"] == "checking"
    assert renamed["operation"]["id"] == operation_id
    assert renamed["operation"]["authorization_url"]
    assert service._tasks[connection_id] is task
    assert not task.done()
    assert not native.closed
    native.notifications.put_nowait({"method": "account/login/completed", "params": {"loginId": "native-login", "success": True}})
    ready = await settle(service, connection_id)
    assert ready["name"] == "Name during sign-in"
    assert ready["state"] == "ready"
    assert not any(method == "account/login/cancel" for method, _ in native.calls)
    await service.close()


@pytest.mark.asyncio
async def test_provider_connect_creates_one_native_login_without_manual_configuration_or_refresh(tmp_path, monkeypatch):
    native = NativeClient(signed_in=False)
    service = OfficialAgentsService(state_dir=tmp_path / "state", client_factory=factory_for(native))
    monkeypatch.setattr(service, "_resolve_binary", lambda _row: sys.executable)
    try:
        first, second = await asyncio.gather(service.connect("codex"), service.connect("codex"))
        connection_id = first["connection"]["id"]
        operation_id = first["connection"]["operation"]["id"]
        assert second["connection"]["id"] == connection_id
        assert second["connection"]["operation"]["id"] == operation_id
        assert len(service.list_connections()["connections"]) == 1
        async with asyncio.timeout(5):
            while not service.get_connection(connection_id)["connection"]["operation"].get("authorization_url"):
                await asyncio.sleep(0)
        task = service._tasks[connection_id]
        repeated = (await service.connect("codex"))["connection"]
        assert repeated["operation"]["id"] == operation_id
        assert repeated["operation"]["native_login_id"] == "native-login"
        assert service._tasks[connection_id] is task
        assert [method for method, _ in native.calls] == ["account/read", "account/login/start"]
        with pytest.raises(OfficialAgentError, match="已失效"):
            await service.cancel(connection_id, "unrelated-operation")
        assert not task.done()
        native.signed_in = True
        native.notifications.put_nowait({"method": "account/login/completed", "params": {"loginId": "native-login", "success": True}})
        ready = await settle(service, connection_id)
        assert ready["state"] == "ready" and ready["auth"]["status"] == "signed_in"
        assert ready["models"][0]["id"] == "model-real"
        calls = list(native.calls)
        reused = (await service.connect("codex"))["connection"]
        assert reused["id"] == connection_id and reused["operation"]["id"] == operation_id
        await service.update(connection_id, {"enabled": False})
        reenabled = (await service.connect("codex"))["connection"]
        assert reenabled["id"] == connection_id and reenabled["state"] == "ready"
        assert native.calls == calls
        assert len(service.list_connections()["connections"]) == 1
        assert "fixture@example.test" not in service.config_path.read_text()
    finally:
        await service.close()


@pytest.mark.asyncio
async def test_connect_cancel_targets_the_reused_native_login(tmp_path, monkeypatch):
    native = NativeClient(signed_in=False)
    service, connection_id = await create_service(tmp_path, monkeypatch, client=native)
    try:
        started = await service.connect("codex")
        async with asyncio.timeout(5):
            while not service.get_connection(connection_id)["connection"]["operation"].get("native_login_id"):
                await asyncio.sleep(0)
        repeated = await service.connect("codex")
        assert repeated["connection"]["operation"]["id"] == started["connection"]["operation"]["id"]
        await service.cancel(connection_id, repeated["connection"]["operation"]["id"])
        assert native.calls.count(("account/login/cancel", {"loginId": "native-login"})) == 1
        assert service.get_connection(connection_id)["connection"]["operation"]["status"] == "cancelled"
        assert not service._operation_clients and native.closed
    finally:
        await service.close()


@pytest.mark.asyncio
async def test_connect_rest_reuses_native_account_and_rejects_unconfigured_or_invented_providers(tmp_path, monkeypatch):
    import httpx
    from backend.api import routes_official_agents

    native = NativeClient()
    service = OfficialAgentsService(state_dir=tmp_path / "state", client_factory=factory_for(native))
    monkeypatch.setattr(service, "_resolve_binary", lambda _row: sys.executable)
    monkeypatch.setattr(routes_official_agents, "get_official_agents_service", lambda: service)
    app = FastAPI()
    app.include_router(routes_official_agents.router)
    try:
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://fixture.test") as http:
            for payload, status in (({"provider": "invented"}, 400), ({"provider": "acp"}, 409),
                ({"provider": "codex", "token": "not-saved"}, 422), ({"provider": ""}, 422)):
                assert (await http.post("/api/official-agents/connect", json=payload)).status_code == status
            assert not service.list_connections()["connections"]
            response = await http.post("/api/official-agents/connect", json={"provider": "codex"})
            assert response.status_code == 200, response.text
            connection_id = response.json()["connection"]["id"]
            ready = await settle(service, connection_id)
            assert ready["state"] == "ready"
            repeated = await http.post("/api/official-agents/connect", json={"provider": "codex"})
            assert repeated.json()["connection"]["id"] == connection_id
            assert repeated.json()["connection"]["state"] == "ready"
            assert [method for method, _ in native.calls] == ["account/read", "model/list", "account/rateLimits/read"]
    finally:
        await service.close()


@pytest.mark.asyncio
async def test_connect_missing_installation_reuses_its_connection_and_never_claims_login(tmp_path, monkeypatch):
    native = NativeClient()
    service = OfficialAgentsService(state_dir=tmp_path / "state", client_factory=factory_for(native))
    monkeypatch.setattr(service, "_resolve_binary", lambda _row: None)
    try:
        first = await service.connect("codex")
        connection_id = first["connection"]["id"]
        missing = await settle(service, connection_id)
        assert missing["state"] == "not_installed" and not missing["can_run"]
        assert missing["auth"]["status"] == "unknown" and missing["runtime"]["installation_url"]
        second = await service.connect("codex")
        assert second["connection"]["id"] == connection_id
        await settle(service, connection_id)
        assert len(service.list_connections()["connections"]) == 1
        assert native.calls == []
    finally:
        await service.close()


@pytest.mark.asyncio
async def test_connect_discovers_fresh_acp_authentication_without_a_prior_probe(tmp_path, monkeypatch):
    from backend.official_agents.transport import AgentProtocolError

    class FreshAcp(NativeClient):
        async def request(self, method, params=None, timeout=30):
            if method == "authenticate":
                self.calls.append((method, params))
                self.signed_in = True
                return {}
            if method == "session/new" and not self.signed_in:
                raise AgentProtocolError("Authentication required", code=-32000)
            return await super().request(method, params, timeout)

    native = FreshAcp(signed_in=False)
    native.initialize_result["authMethods"] = [{"id": "native-browser", "name": "Native browser"}]
    service, connection_id = await create_service(tmp_path, monkeypatch, "acp", native)
    try:
        assert service.get_connection(connection_id)["connection"]["state"] == "unverified"
        await service.connect("acp")
        ready = await settle(service, connection_id)
        assert ready["state"] == "ready"
        # ACP proves a usable native session, not an account identity it never exposes.
        assert ready["auth"]["status"] == "unknown"
        assert ready["models"][0]["id"] == "account-model"
        assert native.calls[0] == ("authenticate", {"methodId": "native-browser"})
        assert service.get_connection_config(connection_id)["auth_method_id"] == "native-browser"
    finally:
        await service.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("methods", [
    [{"id": "terminal", "name": "Terminal", "type": "terminal", "args": ["login", "space arg"]},
     {"id": "key", "name": "Native key", "type": "env_var", "vars": [{"name": "FIXTURE_KEY"}], "link": "https://fixture.test/keys"}],
    [{"id": "key", "name": "Native key", "type": "env_var", "vars": [{"name": "FIXTURE_KEY"}], "link": "https://fixture.test/keys"}],
    [{"id": "first", "name": "First browser"}, {"id": "second", "name": "Second browser"}],
])
async def test_connect_returns_native_actions_without_inventing_login_success(tmp_path, monkeypatch, methods):
    from backend.official_agents.transport import AgentProtocolError

    class ActionAcp(NativeClient):
        async def request(self, method, params=None, timeout=30):
            if method == "session/new":
                self.calls.append((method, params))
                raise AgentProtocolError("Authentication required", code=-32000)
            return await super().request(method, params, timeout)

    native = ActionAcp(signed_in=False)
    native.initialize_result["authMethods"] = methods
    service, connection_id = await create_service(tmp_path, monkeypatch, "acp", native)
    try:
        await service.connect("acp")
        action = await settle(service, connection_id)
        assert action["operation"]["status"] == "requires_action"
        assert action["operation"]["authorization_url"] is None
        assert action["state"] == "signed_out" and not action["can_run"]
        assert not any(method == "authenticate" for method, _ in native.calls)
        discovered = action["auth"]["methods"]
        assert [method["id"] for method in discovered] == [method["id"] for method in methods]
        if methods[0].get("type") == "terminal":
            assert discovered[0]["command"].endswith("login 'space arg'")
            assert discovered[1]["env_var_names"] == ["FIXTURE_KEY"]
        elif methods[0].get("type") == "env_var":
            assert "环境变量" in action["operation"]["message"]
            assert discovered[0]["link"] == "https://fixture.test/keys"
        else:
            assert "选择" in action["operation"]["message"]
        assert "FIXTURE_KEY" not in service.config_path.read_text()
    finally:
        await service.close()


@pytest.mark.asyncio
async def test_terminal_provider_connect_probes_and_returns_its_real_login_command(tmp_path, monkeypatch):
    from backend.official_agents.transport import AgentProtocolError

    class SignedOutKiro(NativeClient):
        async def request(self, method, params=None, timeout=30):
            if method == "session/new":
                self.calls.append((method, params))
                raise AgentProtocolError("Authentication required", code=-32000)
            return await super().request(method, params, timeout)

    native = SignedOutKiro(signed_in=False)
    service = OfficialAgentsService(state_dir=tmp_path / "state", client_factory=factory_for(native))
    monkeypatch.setattr(service, "_resolve_binary", lambda _row: sys.executable)
    try:
        result = await service.connect("kiro")
        action = await settle(service, result["connection"]["id"])
        assert action["operation"]["status"] == "requires_action"
        assert action["auth"]["login_command"] == "kiro-cli login"
        assert "kiro-cli login" in action["operation"]["message"]
        assert action["state"] == "signed_out" and not action["can_run"]
        assert [method for method, _ in native.calls] == ["session/new"]
    finally:
        await service.close()


@pytest.mark.asyncio
async def test_removing_during_login_cancels_the_exact_owner_and_preserves_native_files(tmp_path, monkeypatch):
    native = NativeClient()
    service, connection_id = await create_service(tmp_path, monkeypatch, client=native)
    profile = Path(service.connection_launch_spec(connection_id)["profile_path"])
    retained = profile / "native-profile-fixture.json"
    retained.write_text('{"fixture":"preserve"}')
    stopped = []
    service.register_session(connection_id, lambda: stopped.append(True))
    await service.start(connection_id, "login")
    async with asyncio.timeout(5):
        while not service.get_connection(connection_id)["connection"]["operation"].get("native_login_id"):
            await asyncio.sleep(0)
    assert (await service.remove(connection_id))["removed"]
    assert native.closed
    assert ("account/login/cancel", {"loginId": "native-login"}) in native.calls
    assert not any(method == "account/logout" for method, _ in native.calls)
    assert stopped == [True]
    assert retained.read_text() == '{"fixture":"preserve"}'
    assert connection_id not in service._snapshots
    assert connection_id not in service._tasks
    assert not service._sessions
    assert not service._operation_clients
    assert service.list_connections()["connections"] == []
    with pytest.raises(OfficialAgentError) as missing:
        await service.start(connection_id, "login")
    assert missing.value.status_code == 404
    await service.close()


@pytest.mark.asyncio
async def test_removing_acp_account_cancels_pending_browser_consent(tmp_path, monkeypatch):
    class ConsentClient(NativeClient):
        async def request(self, method, params=None, timeout=30):
            if method == "authenticate":
                self.notifications.put_nowait({"id": "url-request", "method": "elicitation/create", "params": {
                    "mode": "url", "elicitationId": "login-interaction", "url": "https://fixture.test/login"}})
                await asyncio.Event().wait()
            return await super().request(method, params, timeout)
    native = ConsentClient()
    native.initialize_result["authMethods"] = [{"id": "browser", "name": "Browser login"}]
    service, connection_id = await create_service(tmp_path, monkeypatch, "acp", native)
    await service.start(connection_id, "refresh")
    await settle(service, connection_id)
    started = await service.start(connection_id, "login", "browser")
    async with asyncio.timeout(5):
        while connection_id not in service._consent_waiters:
            await asyncio.sleep(0)
    await service.remove(connection_id)
    assert native.closed
    assert not service._consent_waiters
    assert not service._code_waiters
    assert not service._operation_clients
    with pytest.raises(OfficialAgentError) as missing:
        await service.respond_login(connection_id, started["connection"]["operation"]["id"], "login-interaction", "accept")
    assert missing.value.status_code == 404
    await service.close()


@pytest.mark.asyncio
async def test_codex_launch_spec_overrides_broken_proxy_and_strips_openai_overrides(tmp_path, monkeypatch):
    monkeypatch.setenv("LLM_PROXY_URL", "http://127.0.0.1:7897")
    monkeypatch.setenv("HTTPS_PROXY", "http://31.59.20.176:6754")
    monkeypatch.setenv("HTTP_PROXY", "http://31.59.20.176:6754")
    monkeypatch.setenv("OPENAI_MODEL", "claude-sonnet-4-6")
    monkeypatch.setenv("OPENAI_WIRE_API", "responses")
    monkeypatch.setenv("OPENAI_REASONING_EFFORT", "high")
    monkeypatch.setenv("NO_PROXY", "10.0.0.0/8")

    service, connection_id = await create_service(tmp_path, monkeypatch, "codex")
    try:
        spec = service.connection_launch_spec(connection_id)
        env = spec["env"]
        assert env["HTTPS_PROXY"] == "http://127.0.0.1:7897"
        assert env["HTTP_PROXY"] == "http://127.0.0.1:7897"
        assert env["ALL_PROXY"] == "http://127.0.0.1:7897"
        assert "OPENAI_MODEL" not in env
        assert "OPENAI_WIRE_API" not in env
        assert "OPENAI_REASONING_EFFORT" not in env
        no_proxy = set(env["NO_PROXY"].split(","))
        assert {"10.0.0.0/8", "127.0.0.1", "localhost", "::1"} <= no_proxy
    finally:
        await service.close()


@pytest.mark.asyncio
async def test_antigravity_installer_manifest_checksum_and_managed_resolution(tmp_path, monkeypatch):
    import hashlib
    import io
    import tarfile
    from contextlib import asynccontextmanager
    from backend.services.antigravity_installer import (
        install_managed_antigravity,
        parse_antigravity_cli_release,
        resolve_managed_antigravity,
    )

    valid_sha = "a" * 128
    valid_url = "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.16-123456/darwin-arm/cli_mac_arm64.tar.gz"
    parsed = parse_antigravity_cli_release(
        {"version": "1.5.16", "url": valid_url, "sha512": valid_sha},
        system="Darwin",
        machine="arm64",
    )
    assert parsed is not None
    assert parsed["executable_name"] == "antigravity"
    assert parse_antigravity_cli_release(
        {"version": "1.5.16", "url": "https://evil.example/cli_mac_arm64.tar.gz", "sha512": valid_sha},
        system="Darwin",
        machine="arm64",
    ) is None

    archive_buf = io.BytesIO()
    with tarfile.open(fileobj=archive_buf, mode="w:gz") as tf:
        payload = b"#!/bin/sh\necho ok\n"
        info = tarfile.TarInfo("antigravity")
        info.size = len(payload)
        info.mode = 0o755
        tf.addfile(info, io.BytesIO(payload))
    archive_bytes = archive_buf.getvalue()
    real_sha = hashlib.sha512(archive_bytes).hexdigest()

    class FakeResponse:
        def __init__(self, url: str, content: bytes):
            self.url = url
            self.content = content
            self.headers = {"content-length": str(len(content))}

        def raise_for_status(self):
            return None

        async def aiter_bytes(self):
            yield self.content

    class FakeHttp:
        def __init__(self, manifest_sha: str):
            self.manifest_sha = manifest_sha

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return None

        async def get(self, url: str):
            body = json.dumps({"version": "1.5.16", "url": valid_url, "sha512": self.manifest_sha}).encode()
            return FakeResponse(url, body)

        @asynccontextmanager
        async def stream(self, _method: str, url: str):
            yield FakeResponse(url, archive_bytes)

    with pytest.raises(OfficialAgentError):
        await install_managed_antigravity(
            tmp_path / "bad-state",
            http_factory=lambda *args, **kwargs: FakeHttp("0" * 128),
            system="Darwin",
            machine="arm64",
        )
    assert resolve_managed_antigravity(tmp_path / "bad-state") is None

    state_dir = tmp_path / "good-state"
    installed = await install_managed_antigravity(
        state_dir,
        http_factory=lambda *args, **kwargs: FakeHttp(real_sha),
        system="Darwin",
        machine="arm64",
    )
    resolved = resolve_managed_antigravity(state_dir)
    assert resolved == installed["path"]
    service = OfficialAgentsService(state_dir=state_dir)
    created = (await service.create({"provider": "antigravity"}))["connection"]
    monkeypatch.setattr("shutil.which", lambda _cmd: None)
    assert service._resolve_binary({"provider": "antigravity", "binary_path": ""}) == resolved
    assert created["provider"] == "antigravity"
    await service.close()


@pytest.mark.asyncio
async def test_codex_runtime_retry_emits_progress_and_terminal_error_redacts_secrets(monkeypatch):
    from contextlib import asynccontextmanager
    from backend.official_agents import codex_runtime
    from backend.official_agents.transport import AgentProtocolError

    class RetryThenFailClient:
        def __init__(self, *, will_retry_first=True):
            self.notifications = asyncio.Queue()
            self.will_retry_first = will_retry_first
            self.closed = False

        async def request(self, method, params=None, timeout=30):
            if method == "thread/start":
                return {"thread": {"id": "thr-1"}}
            if method == "turn/start":
                if self.will_retry_first:
                    self.notifications.put_nowait({
                        "method": "error",
                        "params": {
                            "turnId": "turn-1",
                            "willRetry": True,
                            "error": {
                                "message": "Reconnecting... 2/5",
                                "additionalDetails": "upstream 503",
                                "codexErrorInfo": {"responseStreamDisconnected": {"httpStatusCode": 503}},
                            },
                        },
                    })
                    self.notifications.put_nowait({
                        "method": "turn/completed",
                        "params": {"turn": {"id": "turn-1", "status": "completed"}},
                    })
                else:
                    self.notifications.put_nowait({
                        "method": "error",
                        "params": {
                            "turnId": "turn-1",
                            "willRetry": False,
                            "error": {
                                "message": "Proxy CONNECT aborted",
                                "additionalDetails": "Bearer secret-pass-12345678 proxy.test:8080 407",
                            },
                        },
                    })
                return {"turn": {"id": "turn-1"}}
            return {}

        async def respond(self, request_id, result=None, error=None):
            return None

    def make_acquire(will_retry_first):
        @asynccontextmanager
        async def fake_acquire(spec, **kwargs):
            client = RetryThenFailClient(will_retry_first=will_retry_first)
            yield type("Lease", (), {"client": client, "notifications": client.notifications, "pooled": False})()
        return fake_acquire

    emitted = []

    async def emit(event):
        emitted.append(event)

    async def approve(_tool, _args):
        return {"approved": True}

    async def save_session(_sid):
        return None

    monkeypatch.setattr(codex_runtime, "acquire_codex_session", make_acquire(True))
    result = await codex_runtime.run_codex(
        {"command": "codex", "args": [], "env": {}, "cwd": "/tmp", "profile_path": "/tmp/p"},
        prompt="hi",
        model="gpt-5",
        session_id=None,
        emit=emit,
        approve=approve,
        save_session=save_session,
    )
    assert result["status"] == "completed"
    progress_events = [e for e in emitted if e.type == "agent.progress"]
    assert len(progress_events) == 1
    assert progress_events[0].data["provider_state"] == "reconnecting"
    assert progress_events[0].data["retry_attempt"] == 2
    assert progress_events[0].data["max_retries"] == 5
    assert progress_events[0].data["status_code"] == 503

    monkeypatch.setattr(codex_runtime, "acquire_codex_session", make_acquire(False))
    with pytest.raises(AgentProtocolError) as err:
        await codex_runtime.run_codex(
            {"command": "codex", "args": [], "env": {}, "cwd": "/tmp", "profile_path": "/tmp/p"},
            prompt="hi",
            model="gpt-5",
            session_id=None,
            emit=emit,
            approve=approve,
            save_session=save_session,
        )
    assert "Proxy CONNECT aborted" in str(err.value)
    assert "secret-pass-12345678" not in str(err.value)


def test_quota_parsers_codex_claude_antigravity_cursor():
    from backend.services.official_agent_quotas import (
        parse_antigravity_usage_payload,
        parse_claude_quota,
        parse_codex_quota,
        parse_cursor_quota,
    )

    codex = parse_codex_quota(
        {
            "rateLimits": {
                "limitId": "codex",
                "primary": {"usedPercent": 14, "windowDurationMins": 300, "resetsAt": 1795555499},
                "secondary": {"usedPercent": 73, "windowDurationMins": 10080, "resetsAt": 1795750761},
                "planType": "prolite",
            },
            "rateLimitsByLimitId": {
                "gpt-5.3-spark": {
                    "limitId": "gpt-5.3-spark",
                    "primary": {"usedPercent": 99, "windowDurationMins": 300, "resetsAt": 1795555999},
                }
            },
            "rateLimitResetCredits": {
                "availableCount": 2,
                "credits": [
                    {"status": "available", "expiresAt": 1795900000},
                    {"status": "used", "expiresAt": 1795800000},
                    {"status": "available", "expiresAt": 1795850000},
                ],
            },
        },
        {"account": {"type": "chatgpt", "email": "u@example.com", "planType": "pro"}},
    )
    assert codex is not None
    assert codex["plan"] == "Pro 20x"
    assert [w["id"] for w in codex["windows"]] == ["five_hour", "seven_day"]
    assert codex["windows"][0]["used_percent"] == 14
    assert codex["windows"][1]["used_percent"] == 73
    assert codex["reset_credits"]["available_count"] == 2
    assert len(codex["reset_credits"]["expires_at"]) == 2
    assert codex["reset_credits"]["next_expires_at"] == codex["reset_credits"]["expires_at"][0]

    claude = parse_claude_quota(
        {
            "rate_limits_available": True,
            "subscription_type": "max",
            "rate_limits": {
                "five_hour": {"utilization": 12.5, "resets_at": "2026-11-25T10:00:00Z"},
                "seven_day": {"utilization": 40, "resets_at": "2026-11-30T00:00:00Z"},
                "seven_day_sonnet": {"utilization": 5, "resets_at": "2026-11-30T00:00:00Z"},
            },
        }
    )
    assert claude is not None
    assert claude["plan"] == "Max"
    assert [w["id"] for w in claude["windows"]] == ["five_hour", "seven_day", "seven_day_sonnet"]

    ag = parse_antigravity_usage_payload([
        {
            "type": "command_result",
            "command_result": {
                "name": "usage",
                "data": {
                    "groups": [{
                        "name": "Gemini Models",
                        "buckets": [{
                            "id": "gem",
                            "window": "weekly",
                            "remaining_fraction": 0.85,
                            "reset_time": "2026-12-01T00:00:00Z",
                        }],
                    }]
                },
            },
        }
    ])
    assert ag is not None
    assert ag["windows"][0]["used_percent"] == 15
    assert ag["windows"][0]["period"] == "weekly"

    cursor = parse_cursor_quota(
        {
            "billingCycleEnd": 1796083200000,
            "planUsage": {"autoPercentUsed": 22.4, "apiPercentUsed": 8.0},
        },
        {"planInfo": {"planName": "Pro"}},
    )
    assert cursor is not None
    assert cursor["plan"] == "Pro"
    assert [(w["id"], w["used_percent"]) for w in cursor["windows"]] == [("auto_monthly", 22.4), ("api_monthly", 8)]


@pytest.mark.asyncio
async def test_quota_cache_independent_of_models_and_cleared_on_logout_or_remove(tmp_path, monkeypatch):
    from contextlib import asynccontextmanager
    from backend.services.official_agents_service import OfficialAgentsService

    monkeypatch.setattr(OfficialAgentsService, "_resolve_binary", lambda self, row: "/usr/bin/codex")
    rate_calls = 0
    used_value = 10

    class FakeCodexClient:
        initialize_result = {"agentInfo": {"version": "0.104.0"}}

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return None

        async def request(self, method, params=None, timeout=30):
            nonlocal rate_calls
            if method == "account/read":
                return {"account": {"type": "chatgpt", "email": "q@example.com", "planType": "plus"}}
            if method == "model/list":
                return {"data": [{"model": "gpt-6.2-sol", "displayName": "6.2 Sol"}]}
            if method == "account/rateLimits/read":
                rate_calls += 1
                return {
                    "rateLimits": {
                        "limitId": "codex",
                        "primary": {"usedPercent": used_value, "windowDurationMins": 300, "resetsAt": 1795555499},
                    }
                }
            if method == "account/logout":
                return {}
            return {}

    @asynccontextmanager
    async def client_factory(_spec):
        yield FakeCodexClient()

    svc = OfficialAgentsService(state_dir=tmp_path, client_factory=lambda spec: FakeCodexClient())
    created = await svc.create({"provider": "codex", "name": "Codex Q"})
    cid = created["connection"]["id"]
    await svc.start(cid, "refresh")
    await asyncio.wait_for(svc._tasks[cid], timeout=5)
    conn = svc.get_connection(cid)["connection"]
    assert rate_calls == 1
    assert conn["quota"]["windows"][0]["used_percent"] == 10
    assert len(conn["models"]) == 1

    # Non-forced refresh hits 15s TTL cache without calling backend
    used_value = 42
    cached_conn = (await svc.refresh_quota(cid, force=False))["connection"]
    assert rate_calls == 1
    assert cached_conn["quota"]["windows"][0]["used_percent"] == 10
    assert len(cached_conn["models"]) == 1

    # Forced refresh updates quota while keeping models intact
    fresh_conn = (await svc.refresh_quota(cid, force=True))["connection"]
    assert rate_calls == 2
    assert fresh_conn["quota"]["windows"][0]["used_percent"] == 42
    assert len(fresh_conn["models"]) == 1

    # Logout clears cached quota immediately
    logged_out = (await svc.logout(cid))["connection"]
    assert "quota" not in logged_out
    await svc.close()


@pytest.mark.asyncio
async def test_auth_error_preserves_message_on_finish_and_safe_protocol_error(tmp_path):
    from backend.official_agents.transport import AgentProtocolError
    from backend.services.official_agents_service import OfficialAgentsService, _safe_message

    assert _safe_message(AgentProtocolError("Cursor 登录已取消。", safe=True)) == "Cursor 登录已取消。"
    assert _safe_message(AgentProtocolError("raw http secret leak sk-ant-123", safe=False)) == "官方智能体连接失败，请检查安装和登录状态后重试。"

    svc = OfficialAgentsService(state_dir=tmp_path)
    cid = (await svc.create({"provider": "cursor", "name": "Cursor"}))["connection"]["id"]
    svc._publish(
        cid,
        runtime={"available": True, "version": "1.4.2", "path": "/usr/bin/node", "installation_url": "https://cursor.com"},
        auth={"status": "error", "label": "free@example.com", "message": "该 Cursor 账号为免费版，官方 SDK 需要 Cursor Pro 或更高付费订阅。"},
        operation={"id": "op-1", "type": "login", "status": "pending", "started_at": 1},
    )
    svc._finish_operation(cid, "op-1", connect=True)
    conn = svc.get_connection(cid)["connection"]
    assert conn["state"] == "error"
    assert not conn["can_run"]
    assert conn["auth"]["label"] == "free@example.com"
    assert conn["operation"]["status"] == "error"
    assert "Cursor Pro" in conn["operation"]["message"]
    await svc.close()


@pytest.mark.asyncio
async def test_claude_relay_auth_clears_stale_quota_and_skips_quota_fetch(tmp_path, monkeypatch):
    from backend.official_agents import claude_runtime
    from backend.services.official_agents_service import OfficialAgentsService

    calls = 0

    async def fake_probe(_spec):
        nonlocal calls
        calls += 1
        return {
            "auth": {"status": "signed_in", "type": "relay", "label": "本机中转 · anyrouter.top"},
            "models": [{"id": "claude-sonnet", "name": "Claude Sonnet"}],
            "usage_raw": {"five_hour": {"utilization": 50}},
        }

    monkeypatch.setattr(claude_runtime, "probe_claude", fake_probe)
    svc = OfficialAgentsService(state_dir=tmp_path)
    monkeypatch.setattr(svc, "_resolve_binary", lambda _row: sys.executable)
    cid = (await svc.create({"provider": "claude", "name": "Claude"}))["connection"]["id"]
    svc._quotas[cid] = {"quota": {"plan": "Pro", "fetched_at": "2026-11-24T00:00:00Z", "windows": []}, "fresh_until": 9e18}

    await svc._dedicated_refresh(cid, "claude")
    conn = svc.get_connection(cid)["connection"]
    assert {"status": "signed_in", "type": "relay", "label": "本机中转 · anyrouter.top"}.items() <= conn["auth"].items()
    assert "quota" not in conn
    assert calls == 1

    await svc._fetch_quota_for_connection(cid)
    assert calls == 1
    await svc.close()


@pytest.mark.asyncio
async def test_uninstall_managed_runtime_stops_shared_siblings_preserves_external_and_recovers_on_failure(tmp_path, monkeypatch):
    svc = OfficialAgentsService(state_dir=tmp_path / "state")
    install_id = "c" * 32
    registry = svc.registry
    binary = registry.root / "installs" / install_id / "fixture-agent"
    binary.parent.mkdir(parents=True)
    binary.write_text("#!/bin/sh\nexit 0\n")
    binary.chmod(0o755)
    (registry.root / "receipts").mkdir()
    (registry.root / "receipts" / f"{install_id}.json").write_text(
        json.dumps({"command": str(binary), "agent_id": "goose", "args": [], "env": {}})
    )

    external_bin = tmp_path / "external-agent"
    external_bin.write_text("#!/bin/sh\nexit 0\n")
    external_bin.chmod(0o755)

    system_dir = tmp_path / "sysbin"
    system_dir.mkdir()
    system_goose = system_dir / "goose"
    system_goose.write_text("#!/bin/sh\nexit 0\n")
    system_goose.chmod(0o755)

    monkeypatch.setattr("shutil.which", lambda cmd, path=None: None)

    owner = (await svc.create({"provider": "goose", "name": "Managed goose", "binary_path": str(binary), "registry_install": install_id}))["connection"]["id"]
    sibling = (await svc.create({"provider": "acp", "name": "Sibling binary", "binary_path": str(binary)}))["connection"]["id"]
    goose_implicit = (await svc.create({"provider": "goose", "name": "Goose implicit managed"}))["connection"]["id"]
    external = (await svc.create({"provider": "acp", "name": "External", "binary_path": str(external_bin)}))["connection"]["id"]

    managed_info = svc._managed_runtime_info(svc.get_connection_config(owner))
    assert managed_info is not None
    assert managed_info["path"] == str(binary)
    assert managed_info["command"] == str(binary)

    stops = {"owner": 0, "sibling": 0, "external": 0, "goose_implicit": 0}
    svc.register_session(owner, lambda: stops.__setitem__("owner", stops["owner"] + 1))
    svc.register_session(sibling, lambda: stops.__setitem__("sibling", stops["sibling"] + 1))
    svc.register_session(goose_implicit, lambda: stops.__setitem__("goose_implicit", stops["goose_implicit"] + 1))
    unreg_ext = svc.register_session(external, lambda: stops.__setitem__("external", stops["external"] + 1))

    # Failure during package deletion keeps receipt/binary/config consistent and allows retry.
    orig_uninstall = registry.uninstall_package
    async def fail_once(_install):
        raise OSError("busy")
    monkeypatch.setattr(registry, "uninstall_package", fail_once)
    with pytest.raises(OfficialAgentError):
        await svc.uninstall_runtime(owner)
    assert binary.exists()
    assert (registry.root / "receipts" / f"{install_id}.json").exists()
    assert svc.get_connection_config(owner)["binary_path"] == str(binary)
    assert svc.get_connection_config(owner).get("registry_install") == install_id
    assert svc.get_connection_config(sibling)["binary_path"] == str(binary)
    # External and locks are healthy after failure; unrelated external account stays usable.
    assert stops["external"] == 0
    unreg_ext()
    unreg_ext = svc.register_session(external, lambda: stops.__setitem__("external", stops["external"] + 1))

    # Retry succeeds, clears managed binary path, stops implicit/explicit consumers, and preserves external binary.
    monkeypatch.setattr(registry, "uninstall_package", orig_uninstall)
    svc.register_session(owner, lambda: stops.__setitem__("owner", stops["owner"] + 1))
    svc.register_session(sibling, lambda: stops.__setitem__("sibling", stops["sibling"] + 1))
    svc.register_session(goose_implicit, lambda: stops.__setitem__("goose_implicit", stops["goose_implicit"] + 1))

    await svc.uninstall_runtime(owner)
    assert stops == {"owner": 2, "sibling": 2, "external": 0, "goose_implicit": 2}
    assert not binary.exists()
    assert not (registry.root / "receipts" / f"{install_id}.json").exists()
    assert not svc._sessions.get(owner)
    assert not svc._sessions.get(sibling)
    assert not svc._sessions.get(goose_implicit)
    assert svc.get_connection_config(owner)["binary_path"] == ""
    assert "registry_install" not in svc.get_connection_config(owner)
    assert svc.get_connection_config(sibling)["binary_path"] == ""
    assert svc.get_connection_config(external)["binary_path"] == str(external_bin)

    # System installation fallback works after managed binary removal while another install respects PATH.
    monkeypatch.setattr("shutil.which", lambda cmd, path=None: str(system_goose) if cmd == "goose" else None)
    assert svc._resolve_binary(svc.get_connection_config(owner)) == str(system_goose)

    install_id_2 = "e" * 32
    binary_2 = registry.root / "installs" / install_id_2 / "fixture-agent-2"
    binary_2.parent.mkdir(parents=True)
    binary_2.write_text("#!/bin/sh\nexit 0\n")
    binary_2.chmod(0o755)
    (registry.root / "receipts" / f"{install_id_2}.json").write_text(
        json.dumps({"command": str(binary_2), "agent_id": "goose", "args": [], "env": {}})
    )
    owner_2 = (await svc.create({"provider": "goose", "name": "Managed goose 2", "binary_path": str(binary_2), "registry_install": install_id_2}))["connection"]["id"]
    path_user = (await svc.create({"provider": "goose", "name": "System goose user"}))["connection"]["id"]
    path_stops = {"owner_2": 0, "path_user": 0}
    svc.register_session(owner_2, lambda: path_stops.__setitem__("owner_2", path_stops["owner_2"] + 1))
    unreg_path_user = svc.register_session(path_user, lambda: path_stops.__setitem__("path_user", path_stops["path_user"] + 1))
    res = await svc.uninstall_runtime(owner_2)
    assert path_stops == {"owner_2": 1, "path_user": 0}
    assert res["connection"]["runtime"]["available"] is True
    assert res["connection"]["runtime"]["path"] == str(system_goose)
    assert svc.get_connection_config(owner_2)["binary_path"] == ""
    unreg_path_user()
    unreg_ext()
    await svc.close()


@pytest.mark.asyncio
async def test_uninstall_runtime_blocks_shared_registration_during_deletion_and_frees_unrelated(tmp_path):
    svc = OfficialAgentsService(state_dir=tmp_path / "state")
    install_id = "d" * 32
    registry = svc.registry
    binary = registry.root / "installs" / install_id / "fixture-agent"
    binary.parent.mkdir(parents=True)
    binary.write_text("#!/bin/sh\nexit 0\n")
    binary.chmod(0o755)
    (registry.root / "receipts").mkdir()
    (registry.root / "receipts" / f"{install_id}.json").write_text(
        json.dumps({"command": str(binary), "agent_id": "audit-race", "args": [], "env": {}})
    )
    external_bin = tmp_path / "external-agent"
    external_bin.write_text("#!/bin/sh\nexit 0\n")
    external_bin.chmod(0o755)

    owner = (await svc.create({"provider": "acp", "name": "Owner", "binary_path": str(binary), "registry_install": install_id}))["connection"]["id"]
    sibling = (await svc.create({"provider": "acp", "name": "Sibling", "binary_path": str(binary)}))["connection"]["id"]
    external = (await svc.create({"provider": "acp", "name": "External", "binary_path": str(external_bin)}))["connection"]["id"]

    entered, release = asyncio.Event(), asyncio.Event()
    stop_events: list[str] = []
    svc.register_session(owner, lambda: stop_events.append("old_owner"))
    svc.register_session(sibling, lambda: stop_events.append("old_sibling"))

    native_uninstall = registry.uninstall_package
    async def paused_uninstall(target_id):
        entered.set()
        await release.wait()
        return await native_uninstall(target_id)
    registry.uninstall_package = paused_uninstall

    removing = asyncio.create_task(svc.uninstall_runtime(owner))
    await asyncio.wait_for(entered.wait(), timeout=5)
    assert sorted(stop_events) == ["old_owner", "old_sibling"]

    for target_id in (owner, sibling):
        with pytest.raises(OfficialAgentError) as err:
            svc.register_session(target_id, lambda: None)
        assert err.value.status_code == 409

    # Newly created attachment to the dying binary is also rejected.
    late_sibling = (await svc.create({"provider": "acp", "name": "Late", "binary_path": str(binary)}))["connection"]["id"]
    with pytest.raises(OfficialAgentError) as late_err:
        svc.register_session(late_sibling, lambda: None)
    assert late_err.value.status_code == 409

    # Unrelated external connection is never blocked.
    unreg_ext = svc.register_session(external, lambda: stop_events.append("external"))
    unreg_ext()

    release.set()
    await removing
    assert not svc._sessions.get(owner)
    assert not svc._sessions.get(sibling)
    assert not svc._uninstalling_connections
    assert not svc._uninstalling_runtimes
    assert svc.get_connection_config(late_sibling)["binary_path"] == ""
    await svc.close()
