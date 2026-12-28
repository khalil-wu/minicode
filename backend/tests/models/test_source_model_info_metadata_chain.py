from __future__ import annotations

import asyncio
from copy import deepcopy
import json
from pathlib import Path

from fastapi import FastAPI
import httpx
import pytest

from backend.api import routes_llm
from backend.config_helpers import get_provider_model_metadata
from backend.llm.model_runtime import ModelRuntime
from backend.llm.provider_contracts import MODEL_INFO_FIELDS


def source_model_info() -> dict:
    fixture = json.loads(Path(__file__).parents[1].joinpath("fixtures",
        "source_native_model_info.json").read_text())
    assert fixture["reference_commit"] == "37103d7f01e82162472c6fba7b4088d5a1303321"
    return fixture["model_info"]


def declared_model_info() -> dict:
    native = source_model_info()
    native.update(slug="native-metadata-fixture", context_window=100_000,
        max_context_window=100_000, effective_context_window_percent=80,
        auto_compact_token_limit=70_000)
    return native


def assert_native_descriptor(model, native) -> None:
    for field, value in native.items():
        assert model.extra[field] == value, field
    assert model.input == tuple(native["input_modalities"])
    assert model.reasoning_effort_levels == tuple(
        preset["effort"] for preset in native["supported_reasoning_levels"])
    assert model.default_reasoning_effort == (native["default_reasoning_level"] or "")
    assert model.default_reasoning_summary == native["default_reasoning_summary"]
    for mirror in (model.to_extension_dict(), model.to_public_dict()):
        for field, value in native.items():
            assert mirror[field] == value, field
        mirror["supported_reasoning_levels"][0]["description"] = "changed mirror"
        assert model.extra["supported_reasoning_levels"][0]["description"] == (
            native["supported_reasoning_levels"][0]["description"])


def test_model_info_contract_matches_pinned_source_fixture() -> None:
    native = source_model_info()
    assert len(native) == 47
    assert set(native) == MODEL_INFO_FIELDS


@pytest.mark.parametrize("registration", ["config", "extension"])
def test_formal_registry_and_provider_projection_retain_native_fields(tmp_path, registration) -> None:
    native = declared_model_info()
    definition = {"id": native["slug"], **native, "extension_secret": "private",
        "source_model_metadata": {"reference_commit": "forged"},
        "used_fallback_model_metadata": False}
    provider = {"name": "Fixture Provider", "api": "openai-responses",
        "base_url": "http://127.0.0.1:65535/v1", "api_key": "fixture",
        "models": [definition]}
    runtime = ModelRuntime(settings_snapshot={}, provider_configs=(
        {"native": provider} if registration == "config" else {}), cwd=tmp_path)
    try:
        if registration == "extension":
            runtime.register_provider("native", provider)
        model = runtime.get_model("native", native["slug"])
        assert_native_descriptor(model, native)
        payload = runtime.provider_payload("native", native["slug"])
        assert payload["display_name"] == "Fixture Provider"
        assert payload["model_metadata"][native["slug"]] == native
        assert model.source_model_metadata is None
        assert "source_model_metadata" not in model.extra
        assert "used_fallback_model_metadata" not in model.extra
        for projection in (model.to_extension_dict(), model.to_public_dict(),
                payload["model_metadata"][native["slug"]]):
            assert "extension_secret" not in projection
            assert "source_model_metadata" not in projection
            assert "used_fallback_model_metadata" not in projection
    finally:
        runtime.retire()


def test_known_model_native_false_null_and_empty_overrides_are_not_replaced(tmp_path) -> None:
    native = {"slug": "gpt-6-astra", "use_responses_lite": False,
        "default_reasoning_level": None, "supported_reasoning_levels": [],
        "model_messages": None, "context_window": None, "max_context_window": None,
        "auto_compact_token_limit": None, "effective_context_window_percent": 0,
        "input_modalities": [], "guardian": {}, "node_repl_disabled": False,
        "include_apps_usage_instructions": False, "supports_reasoning_summary_parameter": False}
    settings = {"llm": {"provider": "openai", "openai": {"model": native["slug"],
        "available_models": [native["slug"]], "wire_api": "responses",
        "model_metadata": {native["slug"]: native}}}}
    runtime = ModelRuntime(settings_snapshot=settings, provider_configs={}, cwd=tmp_path)
    try:
        model = runtime.get_model("openai", native["slug"])
        assert model.reasoning_effort_levels == ()
        assert model.default_reasoning_effort == ""
        for field, value in native.items():
            assert model.extra[field] == value, field
            assert model.to_extension_dict()[field] == value, field
        projected = runtime.provider_payload("openai", native["slug"])["model_metadata"][native["slug"]]
        for field, value in native.items():
            assert projected[field] == value, field
    finally:
        runtime.retire()


def test_native_override_and_canonical_modifier_round_trip_preserve_empty_values(tmp_path) -> None:
    native = declared_model_info()
    cleared = {"display_name": "Updated Native Model", "default_reasoning_level": None,
        "supported_reasoning_levels": [], "input_modalities": [], "model_messages": None,
        "use_responses_lite": False, "context_window": None, "max_context_window": None,
        "auto_compact_token_limit": None}
    expected = {**native, **cleared}
    provider = {"api": "openai-responses", "base_url": "http://127.0.0.1:65535/v1",
        "api_key": "fixture", "models": [{"id": native["slug"], **native}],
        "model_overrides": {native["slug"]: cleared}}
    runtime = ModelRuntime(settings_snapshot={}, provider_configs={"native": provider}, cwd=tmp_path)
    try:
        model = runtime.get_model("native", native["slug"])
        assert model.name == "Updated Native Model"
        assert model.reasoning is False
        assert model.reasoning_effort_levels == ()
        assert model.default_reasoning_effort == ""
        assert model.input == ()
        projected = runtime._canonical_extension_model_dict(model)
        for field, value in expected.items():
            assert model.extra[field] == value, field
            assert projected[field] == value, field
        modified = ModelRuntime(settings_snapshot={}, provider_configs={}, cwd=tmp_path)
        try:
            modified.register_provider("native", {
                "api": provider["api"], "base_url": provider["base_url"],
                "api_key": "fixture", "models": [projected]})
            result = modified.get_model("native", native["slug"])
            assert result.reasoning_effort_levels == ()
            assert result.default_reasoning_effort == ""
            assert result.input == ()
            for field, value in expected.items():
                assert result.extra[field] == value, field
        finally:
            modified.retire()
    finally:
        runtime.retire()


def test_terminal_model_declaration_keeps_native_identity_and_metadata(tmp_path) -> None:
    native = declared_model_info()
    request_model = "provider/" + native["slug"]
    settings = {"llm": {"provider": "custom", "custom": {"model": request_model,
        "base_url": "http://127.0.0.1:65535/v1", "wire_api": "responses",
        "available_models": [request_model], "model_metadata": {native["slug"]: native}}}}
    runtime = ModelRuntime(settings_snapshot=settings, provider_configs={}, cwd=tmp_path)
    try:
        model = runtime.get_model("custom", request_model)
        assert model.id == request_model
        assert_native_descriptor(model, native)
        assert runtime.provider_payload("custom", request_model)["model_metadata"][request_model] == native
    finally:
        runtime.retire()


def test_real_settings_http_api_cold_runtime_and_native_rpc_preserve_model_info(tmp_path, monkeypatch) -> None:
    from backend.app_server.service import AppServerService
    from backend.conversations.repository import ConversationRepository
    from backend.agent.context_window import ContextWindowConfig
    from backend.tests.app_server.test_app_server_prompt_and_shell_lifecycle import _RpcHarness, _isolate_settings_env
    from backend.tests.providers.test_source_rate_limit_chain import RateEndpoint, _response, _reported

    settings_file = _isolate_settings_env(monkeypatch, tmp_path)
    monkeypatch.setattr(routes_llm, "SETTINGS_FILE", settings_file)
    monkeypatch.setattr(routes_llm._state, "bootstrap", None)
    native = declared_model_info()
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    app = FastAPI()
    app.include_router(routes_llm.router)

    async def scenario(receiver):
        settings_file.write_text(json.dumps({"features": {"hooks": False, "memories": False},
            "agent": {"code_mode_only": False, "max_iterations": 2},
            "llm": {"provider": "custom", "custom": {"model": native["slug"],
                "base_url": receiver.url, "wire_api": "responses", "proxy_mode": "direct",
                "available_models": [native["slug"]]}}}))
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
            response = await client.put("/api/llm/settings", json={"provider": "custom",
                "confirm_sensitive_change": True, "validation_mode": "edit", "custom": {
                    "api_key": "fixture", "model": native["slug"], "base_url": receiver.url,
                    "wire_api": "responses", "available_models": [native["slug"]],
                    "model_metadata": {native["slug"]: native}}})
            assert response.status_code == 200, response.text
            get_response = await client.get("/api/llm/settings")
            assert get_response.status_code == 200, get_response.text
            for payload in (response.json(), get_response.json()):
                declaration = payload["custom"]["model_metadata"][native["slug"]]
                for field, value in native.items():
                    assert declaration[field] == value, field
        saved = json.loads(settings_file.read_text())
        for field, value in native.items():
            assert saved["llm"]["custom"]["model_metadata"][native["slug"]][field] == value, field
        runtime = ModelRuntime(settings_snapshot=deepcopy(saved), provider_configs={}, cwd=workspace)
        try:
            model = runtime.get_model("custom", native["slug"])
            assert_native_descriptor(model, native)
            assert runtime.provider_payload("custom", native["slug"])["model_metadata"][native["slug"]] == native
            assert ContextWindowConfig().limits(None, model) == (70_000, 80_000)
            resolved = get_provider_model_metadata(saved["llm"]["custom"], native["slug"])
            assert resolved["use_responses_lite"] is True
            assert resolved["effective_context_window_percent"] == 80
        finally:
            runtime.retire()
        # The service cold-loads settings itself; no formal provider_configs injection.
        repository = ConversationRepository(tmp_path / "repository")
        service = AppServerService(repository=repository, default_workspace=workspace)
        rpc = _RpcHarness(service)
        try:
            await rpc.init()
            started = await rpc.rpc(2, "thread/start", {"cwd": str(workspace),
                "approvalPolicy": "never", "sandbox": "danger-full-access"})
            thread_id = started["thread"]["id"]
            before = len(rpc.transport.all_messages)
            await rpc.rpc(3, "turn/start", {"threadId": thread_id,
                "input": [{"type": "text", "text": "metadata chain"}]})
            completed = await rpc.wait_for_notification("turn/completed", after_index=before)
            assert completed["params"]["turn"]["status"] == "completed"
            notifications = rpc.transport.all_messages[before:]
            usage = [row["params"]["tokenUsage"] for row in notifications
                if row.get("method") == "thread/tokenUsage/updated"]
            assert usage[-1]["modelContextWindow"] == 80_000
            snapshot = repository.get_conversation(thread_id).context_snapshot
            assert snapshot["token_usage_info"]["last_usage_includes_reasoning"] is True
            assert len(receiver.requests) == 1
            assert receiver.requests[0]["model"] == native["slug"]
            assert "instructions" not in receiver.requests[0]
            base = next(item for item in receiver.requests[0]["input"]
                if item.get("role") == "developer" and any(
                    native["model_messages"]["instructions_template"] in block.get("text", "")
                    for block in item.get("content", [])))
            assert native["model_messages"]["instructions_template"] in base["content"][0]["text"]
        finally:
            await rpc.close()
            await service.shutdown()

    with RateEndpoint(root=tmp_path / "wire", responses=[[_response("native-info", usage=_reported())]],
            extra_headers={}) as receiver:
        asyncio.run(scenario(receiver))
