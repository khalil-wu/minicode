"""Real three-request separation of future defaults and active step settings.

Source: Codex 097a2c3a077df104c771fd85e4707ed8030b0579,
core/tests/suite/step_settings.rs:759-943 and :1975-2105,
session/thread_settings.rs:79-96, session/step_activation.rs:234-415.
Existing native RPC, local HTTP gate, model catalog/factory, queue and cleanup
owners are reused. The actual adapter owner is QueryEngine AgentSession;
SDKSession retains its ContextBuilder and active RunContext.
"""
from __future__ import annotations

import asyncio
from copy import deepcopy
import hashlib
import json

import pytest

from backend.agent.query_engine import QueryEngine
from backend.app_server.service import AppServerService
from backend.conversations.repository import ConversationRepository
from backend.llm import model_registry
from backend.tests.guardian_http_fixture import http_endpoint, send_sse, classifier_events
from backend.tests.test_app_server_prompt_and_shell_lifecycle import _RpcHarness, _isolate_settings_env


MODEL_A = "gpt-5.5"
MODEL_B = "gpt-5.6-sol"
PROVIDER = "owner-custom"
DECLARATION = ["text", "image"]
STEER = "Continue this same active turn after the settings operation"
STEER_ID = "settings-owner-steer"


def _snapshot(snapshot):
    return {"model": snapshot.model, "provider": snapshot.provider,
        "configInput": list(snapshot.config.llm.input_modalities),
        "adapterInput": list(snapshot.llm._settings.input_modalities),
        "modelInfoInput": list(snapshot.model_info.input) if snapshot.model_info is not None else None}


@pytest.mark.asyncio
@pytest.mark.parametrize("target", ["thread", "turn"])
async def test_actual_settings_keep_future_defaults_and_active_steps_independent(tmp_path, monkeypatch, target):
    settings_path = _isolate_settings_env(monkeypatch, tmp_path)
    monkeypatch.setenv("CUSTOM_API_KEY", "settings-owner-local-fixture")
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    first_received, second_received = asyncio.Event(), asyncio.Event()
    first_release, second_release = asyncio.Event(), asyncio.Event()
    factory_records, adapters, agent_sessions = [], [], []
    real_submit = QueryEngine.submit

    def observe_submission(engine, submission):
        agent_sessions.append(submission.session)
        return real_submit(engine, submission)

    # Keep the real generator and its real session untouched. SDKSession does
    # not own an llm attribute; QueryEngine AgentSession owns that adapter.
    monkeypatch.setattr(QueryEngine, "submit", observe_submission)
    real_factory = model_registry.create_session_llm

    def observe_factory(config, *args, **kwargs):
        adapter = real_factory(config, *args, **kwargs)
        adapters.append(adapter)
        spec = adapter.provider_adapter_spec
        factory_records.append({"configModel": config.llm.model, "configProvider": config.llm.provider,
            "configInput": list(config.llm.input_modalities), "runtimeSupplied": kwargs.get("model_runtime") is not None,
            "adapterModel": adapter._settings.model, "adapterInput": list(adapter._settings.input_modalities),
            "specInput": list(spec.model.input) if spec is not None and spec.model is not None else None})
        return adapter

    # The run function imports this exact re-export. Return the real factory's
    # exact adapter; do not replace the provider or selected catalog resolver.
    monkeypatch.setattr(model_registry, "create_session_llm", observe_factory)
    continued_model = MODEL_A if target == "thread" else MODEL_B
    future_model = MODEL_B if target == "thread" else MODEL_A
    expected_models = [MODEL_A, continued_model, future_model]
    receipt = {"target": target, "nativeExpectedHTTPModels": expected_models,
        "candidateRuntimeObserved": False, "factoryRecords": factory_records,
        "scope": "Real RPC settings -> existing selected/issuing/future owners -> three actual HTTP requests"}
    receiver = service = rpc = None

    async def respond(request, reader, writer):
        assert request.method == "POST" and request.path.endswith("/responses")
        assert request.index in {1, 2, 3}
        gate = first_release if request.index == 1 else second_release if request.index == 2 else None
        if request.index == 1:
            first_received.set()
        elif request.index == 2:
            second_received.set()
        await send_sse(writer, classifier_events(request.index,
            choice=f"Settings owner actual response {request.index}", encrypted=False), gate=gate, reader=reader)

    try:
        async with http_endpoint(respond) as receiver:
            settings_path.write_text(json.dumps({
                "features": {"hooks": False, "memories": False, "step_model_switching": True,
                    "instant_interrupt": False, "interrupt_on_cancel": False},
                "agent": {"code_mode_only": False, "max_iterations": 4},
                "llm": {"provider": PROVIDER, "provider_profiles": {PROVIDER: {
                    "provider": "custom", "model": MODEL_A, "base_url": receiver.url,
                    "wire_api": "responses", "auth_header": False, "proxy_mode": "direct",
                    "responses_websocket": False, "available_models": [MODEL_A, MODEL_B],
                    "model_metadata": {model: {"input_modalities": DECLARATION, "comp_hash": "2911"} for model in [MODEL_A, MODEL_B]},
                }}},
            }))
            settings_hash = hashlib.sha256(settings_path.read_bytes()).hexdigest()
            service = AppServerService(repository=ConversationRepository(tmp_path / "repository"), default_workspace=workspace)
            rpc = _RpcHarness(service)
            try:
                await rpc.init()
                started = await rpc.rpc(2, "thread/start", {"cwd": str(workspace), "model": MODEL_A,
                    "modelProvider": PROVIDER, "approvalPolicy": "never", "sandbox": "danger-full-access"})
                thread_id = started["thread"]["id"]
                before = len(rpc.transport.all_messages)
                begun = await rpc.rpc(3, "turn/start", {"threadId": thread_id,
                    "input": [{"type": "text", "text": "Keep first actual request in flight"}]})
                turn_id = begun["turn"]["id"]
                await asyncio.wait_for(first_received.wait(), 20)
                active = service._active_turns[(thread_id, turn_id)]
                task, cancel, queue = active.task, active.cancel_event, active.turn_input_queue
                run_context, context, sdk = active.run_context, active.context_builder, active.sdk_session
                assert len(agent_sessions) == 1
                agent_session = agent_sessions[0]
                original = run_context.model_execution
                issuing = run_context.active_model_execution
                epoch = queue.turn_epoch
                old_body = deepcopy(receiver.requests[0].body)
                saved = service.repository.get_conversation(thread_id)
                original_future = deepcopy(saved.model_selection)
                original_defaults = deepcopy(saved.context_snapshot.get("app_server_settings"))
                assert old_body["model"] == MODEL_A
                assert original.model == MODEL_A and original.provider == PROVIDER
                assert issuing is original
                assert _snapshot(original)["configInput"] == DECLARATION
                assert _snapshot(original)["adapterInput"] == DECLARATION
                assert original.llm.provider_adapter_spec.model is original.model_info
                assert queue.pending_count() == 0 and queue.turn_id == turn_id and not queue.sealed
                assert active.pending_settings_updates == []

                if target == "turn":
                    unavailable = await rpc.rpc(4, "turn/settings/update", {"threadId": thread_id,
                        "turnId": turn_id + "_unavailable", "model": MODEL_B})
                    assert unavailable["status"] == "targetUnavailable"
                    assert run_context.model_execution is original and active.pending_settings_updates == []
                    assert len(factory_records) == 1 and queue.pending_count() == 0
                    assert service.repository.get_conversation(thread_id).model_selection == original_future
                    receipt["wrongTarget"] = deepcopy(unavailable)
                params = {"threadId": thread_id, "model": MODEL_B}
                if target == "turn":
                    params["turnId"] = turn_id
                updated = await rpc.rpc(5, target + "/settings/update", params)
                if target == "turn":
                    assert updated["status"] == "applied"
                else:
                    assert updated == {}
                future_after_update = service.repository.get_conversation(thread_id)
                assert future_after_update.model_selection["model"] == future_model
                assert future_after_update.model_selection["provider"] == PROVIDER
                if target == "turn":
                    assert future_after_update.model_selection == original_future
                    assert future_after_update.context_snapshot.get("app_server_settings") == original_defaults
                else:
                    notification = await rpc.wait_for_notification("thread/settings/updated", after_index=before)
                    assert notification["params"]["threadSettings"]["model"] == MODEL_B
                    assert run_context.model_execution is original
                assert run_context.model_execution.model == continued_model
                assert active.pending_settings_updates == []
                assert len(factory_records) == (1 if target == "thread" else 2)
                receipt["afterSettings"] = {"response": deepcopy(updated),
                    "selected": _snapshot(run_context.model_execution), "issuing": _snapshot(issuing),
                    "queue": queue.phase_snapshot(),
                    "futureSelection": deepcopy(future_after_update.model_selection),
                    "futureDefaults": deepcopy(future_after_update.context_snapshot.get("app_server_settings"))}

                await rpc.rpc(6, "turn/steer", {"threadId": thread_id, "turnId": turn_id,
                    "input": [{"type": "text", "text": STEER}], "clientUserMessageId": STEER_ID})
                assert queue.pending_count() == 1
                queued = queue._steering[0]
                assert queued.content == STEER and queued.user_message_id == STEER_ID
                receipt["queuedInput"] = {"content": queued.content, "userMessageId": queued.user_message_id,
                    "queue": queue.phase_snapshot()}
                assert service._active_turns[(thread_id, turn_id)] is active
                assert active.task is task and not task.done()
                assert active.cancel_event is cancel and not cancel.is_set()
                assert active.turn_input_queue is queue and queue.turn_epoch == epoch and queue.turn_id == turn_id
                assert active.run_context is run_context and active.context_builder is context and active.sdk_session is sdk
                assert run_context.active_model_execution is issuing
                assert context._llm is original.llm and agent_session.llm is original.llm
                assert sdk.context_builder is context and sdk._active_run_context is run_context
                assert agent_session.context_builder is context and len(agent_sessions) == 1
                assert original.model == MODEL_A and list(original.config.llm.input_modalities) == DECLARATION
                assert receiver.requests[0].body == old_body and not receiver.requests[0].closed
                receipt["sameTaskQueueAndHeldRequest"] = True
                receipt["sameSDKAndAgentSession"] = True
                first_release.set()
                await asyncio.wait_for(second_received.wait(), 20)
                current = run_context.model_execution
                assert current.model == continued_model and current.provider == PROVIDER
                assert list(current.config.llm.input_modalities) == (DECLARATION if target == "thread" else [])
                assert list(current.llm._settings.input_modalities) == DECLARATION
                assert current.model_info is not None and list(current.model_info.input) == DECLARATION
                assert current.llm.provider_adapter_spec.model is current.model_info
                assert run_context.active_model_execution is current
                assert context._llm is current.llm and agent_session.llm is current.llm
                assert sdk.context_builder is context and sdk._active_run_context is run_context
                assert agent_session.context_builder is context and len(agent_sessions) == 1
                assert active.task is task and active.cancel_event is cancel and not cancel.is_set()
                assert active.turn_input_queue is queue and queue.turn_epoch == epoch
                assert queue.pending_count() == 0 and active.pending_settings_updates == []
                assert receiver.requests[0].body == old_body and receiver.requests[1].body["model"] == continued_model
                assert service.repository.get_conversation(thread_id).model_selection["model"] == future_model
                receipt["continuedStep"] = {"selected": _snapshot(current), "sameTurn": True,
                    "steeringConsumedOnce": True, "queue": queue.phase_snapshot(), "futureModel": future_model}
                second_release.set()
                completed = await rpc.wait_for_notification("turn/completed", after_index=before,
                    predicate=lambda message: message["params"]["turn"]["id"] == turn_id, timeout=20)
                assert completed["params"]["turn"]["status"] == "completed"
                await asyncio.wait_for(asyncio.shield(task), 20)
                after_completion = service.repository.get_conversation(thread_id)
                assert after_completion.model_selection["model"] == future_model
                if target == "turn":
                    assert after_completion.model_selection == original_future
                    assert after_completion.context_snapshot.get("app_server_settings") == original_defaults

                third_mark = len(rpc.transport.all_messages)
                next_turn = await rpc.rpc(7, "turn/start", {"threadId": thread_id,
                    "input": [{"type": "text", "text": "Start the next ordinary turn"}]})
                next_turn_id = next_turn["turn"]["id"]
                assert next_turn_id != turn_id
                third_completed = await rpc.wait_for_notification("turn/completed", after_index=third_mark,
                    predicate=lambda message: message["params"]["turn"]["id"] == next_turn_id, timeout=20)
                assert third_completed["params"]["turn"]["status"] == "completed"
                assert len(receiver.requests) == 3
                assert len(agent_sessions) == 2 and agent_sessions[0] is agent_session
                actual_models = [request.body["model"] for request in receiver.requests]
                assert actual_models == expected_models
                assert len(factory_records) == (2 if target == "thread" else 3)
                assert [entry["adapterModel"] for entry in factory_records] == (
                    [MODEL_A, MODEL_B] if target == "thread" else [MODEL_A, MODEL_B, MODEL_A])
                assert all(entry["adapterInput"] == DECLARATION and entry["specInput"] == DECLARATION for entry in factory_records)
                turns_started = [message for message in rpc.transport.all_messages[before:] if message.get("method") == "turn/started"]
                assert [message["params"]["turn"]["id"] for message in turns_started] == [turn_id, next_turn_id]
                assert hashlib.sha256(settings_path.read_bytes()).hexdigest() == settings_hash
                receipt.update({"candidateRuntimeObserved": True, "actualModels": actual_models,
                    "threadId": thread_id, "turnIds": [turn_id, turn_id, next_turn_id],
                    "requests": [deepcopy(request.body) for request in receiver.requests],
                    "completed": [deepcopy(completed), deepcopy(third_completed)],
                    "futureSelectionAfterOriginalTurn": deepcopy(after_completion.model_selection),
                    "sourceSettingsUnchanged": True, "sourceSettingsSHA256Before": settings_hash,
                    "sourceSettingsSHA256After": hashlib.sha256(settings_path.read_bytes()).hexdigest()})
            finally:
                first_release.set()
                second_release.set()
                await rpc.close()
                await service.shutdown()
                receipt["rpcTaskDone"] = rpc._task.done()
                receipt["ownedAdaptersClosed"] = all(adapter._closed for adapter in adapters)
                receipt["ownedAgentSessionsClosed"] = all(owner.closed for owner in agent_sessions)
                assert receipt["rpcTaskDone"] and receipt["ownedAdaptersClosed"]
                assert receipt["ownedAgentSessionsClosed"]
        receipt["httpRequestsClosed"] = all(request.closed for request in receiver.requests)
        receipt["httpFixtureExited"] = True
        assert receipt["httpRequestsClosed"]
    finally:
        (tmp_path / "settings-owner-three-request-receipt.json").write_text(json.dumps(receipt, ensure_ascii=False, indent=2) + "\n")
