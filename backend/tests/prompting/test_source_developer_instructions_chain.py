"""Fixed Codex ordinary developer slot through AppServer and real HTTP.

Source 37103d7f: config/mod.rs:4310, session/mod.rs:5106-5111,
context/developer_instructions.rs, and client.rs:1225-1230,1318-1326.
The existing queue transport and isolated settings fixtures are the only
substituted shell; production admission, builder, SDK and adapter execute.
"""
from __future__ import annotations

import asyncio
from copy import deepcopy
import hashlib
import json
from pathlib import Path
import threading

import pytest

from backend.app_server.service import AppServerService
from backend.config import load_config
from backend.conversations.repository import ConversationRepository
from backend.llm.model_runtime import ModelRuntime
from backend.tests.support.guardian_http_fixture import classifier_events
from backend.tests.app_server.test_app_server_prompt_and_shell_lifecycle import _RpcHarness, _isolate_settings_env
from backend.tests.providers.test_source_rate_limit_chain import RateEndpoint

TEXT = "  DEVELOPER_SLOT_原字节\r\n"
WHITESPACE = " \t\r\n"
FALLBACK = "CONFIG_FALLBACK_MUST_NOT_LEAK"
BASE = " BASE_SLOT_原字节\r\n"
USER = "USER_SLOT_EXACTLY_ONCE"
KIND = "generic.developer_instructions"
PROVENANCE = {"provenance": {"type": "developer_instructions", "from_additional_requirements": False}}
ABSENT = object()

SLOTS = [
    pytest.param(TEXT, ABSENT, TEXT, id="config-crlf"),
    pytest.param(WHITESPACE, ABSENT, WHITESPACE, id="config-whitespace"),
    pytest.param("", ABSENT, "", id="config-empty"),
    pytest.param(ABSENT, TEXT, TEXT, id="thread-crlf"),
    pytest.param(ABSENT, WHITESPACE, WHITESPACE, id="thread-whitespace"),
    pytest.param(FALLBACK, "", "", id="thread-empty-override"),
    pytest.param(FALLBACK, TEXT, TEXT, id="thread-text-override"),
    pytest.param(FALLBACK, WHITESPACE, WHITESPACE, id="thread-whitespace-override"),
    pytest.param(TEXT, None, TEXT, id="thread-null-fallback"),
]


def _save(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2, default=str) + chr(10))


class _HeldEvents(list):
    def __init__(self, release):
        super().__init__(classifier_events(1, final="Developer slot completed", encrypted=False))
        self.release = release

    def __iter__(self):
        if not self.release.wait(30):
            raise TimeoutError("Developer-slot HTTP response was not released")
        return super().__iter__()


async def _request(tmp_path, settings_file, config_slot, thread_slot, *, lite, gate, user=USER):
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    release = threading.Event()
    with RateEndpoint(root=tmp_path / "wire", responses=[_HeldEvents(release)]) as server:
        settings = {
            "features": {"memories": False, "hooks": False, "content_item_kinds": gate,
                "instant_interrupt": False, "interrupt_on_cancel": False},
            "agent": {"code_mode_only": False, "max_iterations": 2, "max_turn_seconds": 25, "stream_max_attempts": 0},
            "llm": {"provider": "openai", "openai": {
                "api_key": "isolated-developer-fixture", "base_url": server.url,
                "model": "gpt-5", "available_models": ["gpt-5"], "wire_api": "responses",
                "proxy_mode": "direct", "responses_websocket": False, "auth_header": False,
            }},
        }
        if config_slot is not ABSENT:
            settings["developer_instructions"] = config_slot
        _save(settings_file, settings)
        settings_before = settings_file.read_bytes()
        loaded = load_config(cwd=workspace)
        runtime = ModelRuntime(provider_configs={"openai": {
            "api": "openai-responses", "base_url": server.url, "api_key": "isolated-developer-fixture",
            "responses_websocket": False, "models": [{"id": "gpt-5", "use_responses_lite": lite}],
        }}, cwd=workspace, native_catalog_initialize=False)
        selected = runtime.get_model("openai", "gpt-5")
        assert selected is not None and selected.extra["use_responses_lite"] is lite
        service = AppServerService(repository=ConversationRepository(tmp_path / "repository"),
            default_workspace=workspace, model_runtime=runtime)
        rpc = _RpcHarness(service)
        receipt = {"config_slot": None if config_slot is ABSENT else config_slot,
            "config_slot_present": config_slot is not ABSENT,
            "thread_slot": None if thread_slot is ABSENT else thread_slot,
            "thread_slot_present": thread_slot is not ABSENT,
            "lite": lite, "gate": gate, "loaded_config_developer": loaded.developer_instructions}
        try:
            await rpc.init()
            params = {"cwd": str(workspace), "approvalPolicy": "never",
                "sandbox": "danger-full-access", "baseInstructions": BASE}
            if thread_slot is not ABSENT:
                params["developerInstructions"] = thread_slot
            started = await rpc.rpc(2, "thread/start", params)
            owner = started["thread"]["id"]
            before = len(rpc.transport.all_messages)
            begun = await rpc.rpc(3, "turn/start", {"threadId": owner,
                "input": [{"type": "text", "text": user}]})
            turn = begun["turn"]["id"]
            async with asyncio.timeout(20):
                while not server.requests:
                    await asyncio.sleep(0.01)
            active = service._active_turns[(owner, turn)]
            task = active.task
            receipt.update({"thread_id": owner, "turn_id": turn,
                "builder_developer": active.context_builder._developer_instructions,
                "captured_model_lite": active.run_context.model_execution.model_info.extra["use_responses_lite"],
                "captured_gate": active.run_context.model_execution.config.feature_flags.enabled("content_item_kinds"),
                "thread_policy": deepcopy(service.repository.get_conversation(owner).context_snapshot.get("app_server_policy"))})
            _save(tmp_path / "before-response.json", receipt)
            release.set()
            terminal = await rpc.wait_for_notification("turn/completed", after_index=before,
                predicate=lambda item: item["params"]["turn"]["id"] == turn, timeout=20)
            await asyncio.wait_for(asyncio.shield(task), 20)
            request = deepcopy(server.requests[0])
            headers = (tmp_path / "wire" / "request-0.headers").read_text().lower()
            receipt.update({"terminal": terminal, "http_count": len(server.requests),
                "settings_before_sha256": hashlib.sha256(settings_before).hexdigest(),
                "settings_after_sha256": hashlib.sha256(settings_file.read_bytes()).hexdigest()})
            assert terminal["params"]["turn"]["status"] == "completed", terminal
            assert len(server.requests) == 1
            assert settings_file.read_bytes() == settings_before
            assert receipt["captured_model_lite"] is lite and receipt["captured_gate"] is gate
            assert ("x-openai-internal-codex-responses-lite: true" in headers) is lite
            return request, receipt
        finally:
            release.set()
            await rpc.close()
            await service.shutdown()
            receipt["rpc_closed"] = rpc._task.done()
            _save(tmp_path / "receipt.json", receipt)
            _save(tmp_path / "rpc-messages.json", rpc.transport.all_messages)


def _metadata(item):
    return item.get("internal_chat_message_metadata_passthrough", {})


def _assert_wire(request, expected, *, lite, gate):
    parts = [(item, part) for item in request["input"] for part in item.get("content", [])]
    base = [item for item, part in parts if part.get("text") == BASE]
    assert len(base) == 1
    assert _metadata(base[0]).get("content_item_kinds") == (["model.base_instructions"] if gate else None)
    assert json.dumps(request, ensure_ascii=False).count(USER) == 1
    slot_parts = [(item, part) for item, part in parts if expected and part.get("text") == expected]
    tagged = [item for item in request["input"] if KIND in _metadata(item).get("content_item_kinds", [])]
    if not expected:
        assert not slot_parts and not tagged
    else:
        assert len(slot_parts) == 1
        item, part = slot_parts[0]
        # session/mod.rs:5106-5111,5140-5171 puts this fragment before
        # the initial extension capabilities and permission instructions.
        assert parts[0][0] is base[0] and parts[1] == (item, part)
        assert item["role"] == "developer" and part == {"type": "input_text", "text": expected}
        assert _metadata(item).get("content_item_kinds") == ([KIND] if gate else None)
        assert _metadata(item).get("content_item_metadata") == ([PROVENANCE] if lite and gate else None)
        assert len(tagged) == int(gate)
    if not lite:
        assert all("content_item_metadata" not in _metadata(item) for item in request["input"])


@pytest.mark.parametrize("lite", [False, True], ids=["ordinary", "lite"])
@pytest.mark.parametrize("config_slot,thread_slot,expected", SLOTS)
def test_source_slot_bytes_precedence_and_provenance_reach_actual_http(tmp_path, monkeypatch, config_slot, thread_slot, expected, lite):
    settings_file = _isolate_settings_env(monkeypatch, tmp_path)
    request, receipt = asyncio.run(_request(tmp_path, settings_file, config_slot, thread_slot, lite=lite, gate=True))
    assert receipt["builder_developer"] == expected
    if config_slot is not ABSENT:
        assert receipt["loaded_config_developer"] == config_slot
    _assert_wire(request, expected, lite=lite, gate=True)
    assert FALLBACK not in json.dumps(request, ensure_ascii=False)


@pytest.mark.parametrize("lite", [False, True], ids=["ordinary", "lite"])
@pytest.mark.parametrize("origin", ["config", "thread"])
def test_source_kinds_gate_clears_wire_classification_and_attribution(tmp_path, monkeypatch, origin, lite):
    settings_file = _isolate_settings_env(monkeypatch, tmp_path)
    config_slot, thread_slot = (TEXT, ABSENT) if origin == "config" else (ABSENT, TEXT)
    request, receipt = asyncio.run(_request(tmp_path, settings_file, config_slot, thread_slot, lite=lite, gate=False))
    assert receipt["builder_developer"] == TEXT
    _assert_wire(request, TEXT, lite=lite, gate=False)


@pytest.mark.parametrize("lite", [False, True], ids=["ordinary", "lite"])
def test_developer_looking_user_body_does_not_acquire_slot_provenance(tmp_path, monkeypatch, lite):
    settings_file = _isolate_settings_env(monkeypatch, tmp_path)
    request, receipt = asyncio.run(_request(tmp_path, settings_file, ABSENT, ABSENT, lite=lite, gate=True, user=TEXT))
    assert receipt["builder_developer"] is None
    assert all(KIND not in _metadata(item).get("content_item_kinds", []) for item in request["input"])
    user_parts = [(item, part) for item in request["input"] for part in item.get("content", [])
        if part.get("text") == TEXT]
    assert len(user_parts) == 1 and user_parts[0][0]["role"] == "user"
    assert all(metadata != PROVENANCE for item in request["input"]
        for metadata in _metadata(item).get("content_item_metadata", []))
