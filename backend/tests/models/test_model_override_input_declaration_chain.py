"""Observe real turn override/factory ownership without inheriting declarations.

Original owner: Codex 097a2c3a077df104c771fd85e4707ed8030b0579,
core/src/session/turn_context.rs:898-906 and models-manager/src/manager.rs:707-734.
Model identities and text/image input declarations are copied from the frozen
actual original native-client-receipt.json. Existing native RPC, settings
isolation, catalog/factory and actual HTTP fixtures are reused. This tests
declaration ownership, not typed audio or a resumed SDK turn.
"""
from __future__ import annotations

from copy import deepcopy
import hashlib
import json

import pytest

from backend.app_server.service import AppServerService
from backend.llm import model_registry
from backend.conversations.repository import ConversationRepository
from backend.tests.app_server.test_app_server_prompt_and_shell_lifecycle import _RpcHarness, _isolate_settings_env
from backend.tests.providers.test_source_rate_limit_chain import RateEndpoint, _response, _reported


MAIN_MODEL = "gpt-5.5"
OTHER_MODEL = "gpt-6.2-sol"
MAIN_PROVIDER = "owner-custom"
OTHER_PROVIDER = "target-custom"
ORIGINAL_INPUT = ["text", "image"]


async def _actual_override_turn(tmp_path, monkeypatch, override, *, declared_target=False):
    settings_path = _isolate_settings_env(monkeypatch, tmp_path)
    monkeypatch.setenv("CUSTOM_API_KEY", "owned-local-fixture")
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    factory_records, adapters = [], []
    real_factory = model_registry.create_session_llm

    def observe_factory(config, *args, **kwargs):
        entry = {"configModel": config.llm.model, "configProvider": config.llm.provider,
            "configInputModalities": list(config.llm.input_modalities),
            "modelOverride": kwargs.get("model_override"), "providerOverride": kwargs.get("provider_override"),
            "modelRuntimeSupplied": kwargs.get("model_runtime") is not None}
        factory_records.append(entry)
        try:
            adapter = real_factory(config, *args, **kwargs)
        except Exception as exc:
            entry["factoryErrorType"] = type(exc).__name__
            raise
        adapters.append(adapter)
        spec = adapter.provider_adapter_spec
        entry.update({"adapterModel": adapter._settings.model, "adapterProvider": adapter._settings.provider,
            "adapterInputModalities": list(adapter._settings.input_modalities),
            "specModelInput": list(spec.model.input) if spec is not None and spec.model is not None else None,
            "registeredSpecPresent": spec is not None})
        return adapter

    # Observe the original function and return its exact adapter. No factory,
    # catalog resolver, SDK query or provider request is substituted.
    monkeypatch.setattr(model_registry, "create_session_llm", observe_factory)
    receiver = rpc = service = None
    receipt = {"scope": "Real native RPC turn -> selected config -> existing catalog/factory -> actual HTTP request",
        "override": deepcopy(override), "declaredTarget": declared_target,
        "factoryRecords": factory_records, "candidateRuntimeObserved": False}
    try:
        with RateEndpoint(root=tmp_path / "wire", responses=[[_response("owned-override", usage=_reported())]]) as receiver:
            metadata = {MAIN_MODEL: {"input_modalities": ORIGINAL_INPUT}}
            available = [MAIN_MODEL]
            if declared_target:
                metadata[OTHER_MODEL] = {"input_modalities": ORIGINAL_INPUT}
                available.append(OTHER_MODEL)
            selected_model = override.get("model", MAIN_MODEL)
            # These are existing real service-card settings, not fabricated
            # model capability fields or a substituted catalog resolver.
            target_profile = {"provider": "custom", "model": selected_model,
                "base_url": receiver.url, "wire_api": "responses", "auth_header": False,
                "proxy_mode": "direct", "responses_websocket": False,
                "available_models": [selected_model]}
            settings = {"features": {"hooks": False, "memories": False},
                "agent": {"code_mode_only": False, "max_iterations": 2},
                "llm": {"provider": MAIN_PROVIDER, "provider_profiles": {
                    MAIN_PROVIDER: {"provider": "custom", "model": MAIN_MODEL,
                    "auth_header": False, "base_url": receiver.url, "wire_api": "responses",
                    "proxy_mode": "direct", "responses_websocket": False,
                    "available_models": available, "model_metadata": metadata},
                    OTHER_PROVIDER: target_profile}}}
            settings_path.write_text(json.dumps(settings))
            settings_hash = hashlib.sha256(settings_path.read_bytes()).hexdigest()
            service = AppServerService(repository=ConversationRepository(tmp_path / "repository"), default_workspace=workspace)
            rpc = _RpcHarness(service)
            try:
                await rpc.init()
                started = await rpc.rpc(2, "thread/start", {"cwd": str(workspace),
                    "model": MAIN_MODEL, "modelProvider": MAIN_PROVIDER,
                    "approvalPolicy": "never", "sandbox": "danger-full-access"})
                thread_id = started["thread"]["id"]
                before = len(rpc.transport.all_messages)
                await rpc.rpc(3, "turn/start", {"threadId": thread_id,
                    "input": [{"type": "text", "text": "Observe the selected declaration owner"}], **override})
                completed = await rpc.wait_for_notification("turn/completed", after_index=before)
                assert completed["params"]["turn"]["status"] == "completed"
                successful = [entry for entry in factory_records if "adapterModel" in entry]
                assert len(successful) == 1
                final = successful[0]
                model = override.get("model", MAIN_MODEL)
                provider = override.get("modelProvider", MAIN_PROVIDER)
                changed = model != MAIN_MODEL or provider != MAIN_PROVIDER
                assert all(entry["configModel"] == model and entry["configProvider"] == provider for entry in factory_records)
                assert all(entry["configInputModalities"] == ([] if changed else ORIGINAL_INPUT) for entry in factory_records)
                assert final["adapterModel"] == model and final["adapterProvider"] == provider
                if declared_target:
                    assert final["registeredSpecPresent"] and final["specModelInput"] == ORIGINAL_INPUT
                    assert final["adapterInputModalities"] == ORIGINAL_INPUT
                elif changed and provider == MAIN_PROVIDER:
                    assert not final["registeredSpecPresent"]
                    assert final["adapterInputModalities"] == []
                elif changed:
                    assert final["registeredSpecPresent"] and final["specModelInput"] == []
                    assert final["adapterInputModalities"] == []
                else:
                    assert final["adapterInputModalities"] == ORIGINAL_INPUT
                assert len(receiver.requests) == 1 and receiver.requests[0]["model"] == model
                assert hashlib.sha256(settings_path.read_bytes()).hexdigest() == settings_hash
                record = service.repository.get_conversation(thread_id)
                assert record.model_selection["model"] == model and record.model_selection["provider"] == provider
                receipt.update({"candidateRuntimeObserved": True, "completed": deepcopy(completed),
                    "threadId": thread_id, "actualRequests": deepcopy(receiver.requests),
                    "sourceSettingsSHA256Before": settings_hash,
                    "sourceSettingsSHA256After": hashlib.sha256(settings_path.read_bytes()).hexdigest(),
                    "modelSelection": deepcopy(record.model_selection), "successfulFactory": deepcopy(final)})
            finally:
                await rpc.close()
                await service.shutdown()
                receipt["rpcTaskDone"] = rpc._task.done()
                receipt["ownedAdaptersClosed"] = all(adapter._closed for adapter in adapters)
                assert receipt["rpcTaskDone"] and receipt["ownedAdaptersClosed"]
        receipt["httpServerThreadJoined"] = not receiver.thread.is_alive()
        receipt["httpServerSocketClosed"] = receiver.server.socket.fileno() == -1
        assert receipt["httpServerThreadJoined"] and receipt["httpServerSocketClosed"]
    finally:
        (tmp_path / "model-override-declaration-receipt.json").write_text(json.dumps(receipt, ensure_ascii=False, indent=2) + "\n")
    return receipt


@pytest.mark.asyncio
@pytest.mark.parametrize("override", [
    {"model": MAIN_MODEL, "modelProvider": MAIN_PROVIDER},
    {"effort": "high"},
    {"model": OTHER_MODEL},
    {"modelProvider": OTHER_PROVIDER},
    {"model": OTHER_MODEL, "modelProvider": OTHER_PROVIDER},
], ids=["same-owner", "effort-only", "different-model", "different-provider", "different-both"])
async def test_actual_turn_preserves_same_owner_and_clears_inherited_input_declaration(tmp_path, monkeypatch, override):
    await _actual_override_turn(tmp_path, monkeypatch, override)


@pytest.mark.asyncio
async def test_actual_turn_existing_catalog_restores_its_target_input_declaration(tmp_path, monkeypatch):
    await _actual_override_turn(tmp_path, monkeypatch, {"model": OTHER_MODEL}, declared_target=True)
