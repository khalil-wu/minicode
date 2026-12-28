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
from backend.tests.support.guardian_http_fixture import http_endpoint, send_sse, classifier_events
from backend.tests.app_server.test_app_server_prompt_and_shell_lifecycle import _RpcHarness, _isolate_settings_env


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


# Source-only validation candidate for the captured-spec default effort change.
# Native source 097a2c3a077df104c771fd85e4707ed8030b0579:
# session/step_settings.rs:145-168 retains same-model captured ModelInfo;
# client.rs:746-750 gates request-effort override by feature/provider/capability.
# session/reasoning_effort_tests.rs:104-154 preserves Medium after High selection.
# This fixture disables that gate. It does not replace enabled pin assertions.
def _effort_contract_values(spec):
    from dataclasses import fields

    return deepcopy({field.name: getattr(spec, field.name) for field in fields(spec)
        if field.name not in {"model", "request_auth", "reasoning_effort"}})


def _observe_effort_native_connections(monkeypatch, connections):
    from backend.network.native import NativeNetworkRuntime

    real_connection = NativeNetworkRuntime.connection

    async def observe_connection(runtime):
        rpc = await real_connection(runtime)
        connections[(id(runtime), id(rpc))] = (runtime, rpc, runtime.connect_task)
        return rpc

    # Preserve real identity, request dispatch, ownership and close operations.
    monkeypatch.setattr(NativeNetworkRuntime, "connection", observe_connection)


def _effort_source_http_closure_records(clients, connections):
    from backend.application_network import SourceHttpClient, _SourceHttpTransport
    from backend.environments.transport import StdioTransport

    records, http_native_ids = [], set()
    for client in clients:
        assert isinstance(client, SourceHttpClient) and client.is_closed
        transport = client._transport
        assert isinstance(transport, _SourceHttpTransport) and transport.closed
        assert not transport.requests and not transport.policy_errors
        assert all(task.done() and not task.cancelled() and task.exception() is None
            for task in transport.policy_tasks)
        assert transport.owner is None or transport not in transport.owner.source_http_clients
        record = {"clientId": transport.client_id, "sourceTransportClosed": transport.closed,
            "sourceRequestsRemaining": len(transport.requests), "policyTasksRemaining": len(transport.policy_tasks),
            "nativeAllocated": transport.native is not None, "ownsNative": transport.owns_native}
        if transport.native is None:
            assert not transport.created and not transport.owns_native
        else:
            # The isolated fixture covers actual adapter-owned native services.
            # Shared native/auth/cache owners require their own existing-owner evidence.
            assert transport.owns_native, "shared native owner is outside this fixture's acceptance"
            native = transport.native
            http_native_ids.add(id(native))
            assert native.closed and not native.leases and not native.deciders and not native.cleanup_errors
            assert all(task.done() and not task.cancelled() and task.exception() is None
                for task in native.pending_cleanup)
            assert native.close_task is not None and native.close_task.done()
            assert not native.close_task.cancelled() and native.close_task.result() is None
            if native.connect_task is not None:
                assert native.connect_task.done() and not native.connect_task.cancelled()
                native.connect_task.result()
            owned_connections = [entry for entry in connections.values() if entry[0] is native]
            assert owned_connections, "no real RPC/process reference captured for allocated native client"
            rpc_records = []
            for _runtime, rpc, connect_task in owned_connections:
                assert connect_task is not None and connect_task.done() and not connect_task.cancelled()
                assert connect_task.result() is rpc
                assert rpc.closed and rpc.reader.done() and not rpc.active_inbound_ids
                assert all(task.done() for task in rpc.inbound_tasks) and all(future.done() for future in rpc.pending.values())
                assert rpc.close_task is not None and rpc.close_task.done() and not rpc.close_task.cancelled()
                receipt = rpc.close_task.result()
                stdio = rpc.transport
                assert isinstance(stdio, StdioTransport) and stdio.child.returncode == 0
                assert stdio.close_task is not None and stdio.close_task.done() and not stdio.close_task.cancelled()
                assert stdio.close_task.result() is receipt and stdio.stderr_task.done()
                assert not stdio.stderr_task.cancelled() and stdio.stderr_task.exception() is None
                alive, probe_error = stdio._process_group_alive()
                assert not alive and not probe_error
                assert receipt.kind == "stdio" and receipt.exit_code == 0 and not receipt.forced
                assert receipt.cleanup_completed and not receipt.cleanup_error
                rpc_records.append({"rpcId": id(rpc), "childPID": stdio.child.pid,
                    "processGroupId": stdio.process_group_id, "childReturncode": stdio.child.returncode,
                    "exitCode": receipt.exit_code, "forced": receipt.forced,
                    "cleanupCompleted": receipt.cleanup_completed, "cleanupError": receipt.cleanup_error,
                    "processGroupAlive": alive, "processGroupProbeError": probe_error,
                    "rpcReaderSettled": rpc.reader.done(), "stderrDrainSettled": stdio.stderr_task.done(),
                    "nativeConnectSettled": connect_task.done(), "nativeCloseSettled": native.close_task.done()})
            record["nativeRPCProcessClosures"] = rpc_records
        records.append(record)
    return {"clients": records, "unrelatedObservedRuntimeCount": len({id(entry[0]) for entry in connections.values()}
        - http_native_ids), "sharedNativeRuntimeAcceptance": False}


@pytest.mark.asyncio
@pytest.mark.parametrize("case", [
    "default_runtime_retired", "default_catalog_changed", "custom_borrowed",
    "custom_none", "no_spec", "null_spec_model", "mismatched_spec_model",
])
async def test_actual_same_model_effort_preserves_captured_default_contract(tmp_path, monkeypatch, case):
    from dataclasses import replace
    import os
    from backend import sdk as sdk_module
    from backend.llm.model_runtime import ModelRuntime

    settings_path = _isolate_settings_env(monkeypatch, tmp_path)
    monkeypatch.setenv("CUSTOM_API_KEY", "captured-effort-local-fixture")
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    received = [asyncio.Event(), asyncio.Event()]
    releases = [asyncio.Event(), asyncio.Event()]
    adapters, http_clients, sessions, sdks, turn_tasks, query_tasks = [], [], [], [], [], []
    factories, reads, policy_calls, callback_calls = [], [], [], []
    native_connections = {}
    _observe_effort_native_connections(monkeypatch, native_connections)
    phase = {"name": "initial"}
    real_factory, real_submit = model_registry.create_session_llm, QueryEngine.submit
    real_sdk_create = sdk_module.create_session

    def observe_submit(engine, submission):
        sessions.append(submission.session)
        return real_submit(engine, submission)

    def observe_sdk(*args, **kwargs):
        owner = real_sdk_create(*args, **kwargs)
        sdks.append(owner)
        turn_tasks.append(asyncio.current_task())
        return owner

    def observe_factory(config, *args, **kwargs):
        adapter = real_factory(config, *args, **kwargs)
        adapters.append(adapter)
        http_clients.append(adapter._http_client)
        spec = adapter.provider_adapter_spec
        factories.append({"phase": phase["name"], "adapterId": id(adapter),
            "runtimeId": id(adapter._model_runtime), "modelInfoId": id(spec.model),
            "capturedSpecSupplied": kwargs.get("captured_adapter_spec") is not None,
            "model": adapter.model_id(), "configuredEffort": config.llm.reasoning_effort,
            "specEffort": spec.reasoning_effort, "contract": _effort_contract_values(spec)})
        real_reasoning, real_request = adapter.apply_reasoning_policy, adapter.apply_model_request_policy

        def observe_reasoning(policy):
            policy_calls.append({"phase": phase["name"], "adapterId": id(adapter),
                "kind": "reasoning", "level": policy.level, "wireLevel": policy.wire_level})
            return real_reasoning(policy)

        def observe_request(policy, **policy_kwargs):
            policy_calls.append({"phase": phase["name"], "adapterId": id(adapter), "kind": "request"})
            return real_request(policy, **policy_kwargs)

        monkeypatch.setattr(adapter, "apply_reasoning_policy", observe_reasoning)
        monkeypatch.setattr(adapter, "apply_model_request_policy", observe_request)
        return adapter

    # Observers return the real result. Catalog mutation uses real public methods.
    for method_name in ("get_model", "get_models", "resolve_adapter_spec"):
        real_method = getattr(ModelRuntime, method_name)

        def observe_read(runtime, *args, _method=method_name, _real=real_method, **kwargs):
            reads.append({"phase": phase["name"], "runtimeId": id(runtime), "method": _method})
            return _real(runtime, *args, **kwargs)

        monkeypatch.setattr(ModelRuntime, method_name, observe_read)
    monkeypatch.setattr(QueryEngine, "submit", observe_submit)
    monkeypatch.setattr(sdk_module, "create_session", observe_sdk)
    monkeypatch.setattr(model_registry, "create_session_llm", observe_factory)
    default_case = case.startswith("default_")
    expected_efforts = ["low", "high" if default_case else "low", "low"]
    receipt = {"case": case, "processId": os.getpid(), "candidateRuntimeObserved": False,
        "requestOverrideGate": {"featureEnabled": False, "providerNameIsOpenAI": False},
        "expectedHTTPEfforts": expected_efforts, "factoryRecords": factories,
        "catalogReads": reads, "policyCalls": policy_calls, "customCallbackCalls": callback_calls,
        "nativeGateEnabledPinAcceptance": False, "fullFailureAndCancellationMatrixAcceptance": False}
    service = rpc = receiver = None

    async def respond(request, reader, writer):
        assert request.method == "POST" and request.path.endswith("/responses")
        assert request.index in {1, 2, 3}
        gate = releases[request.index - 1] if request.index <= 2 else None
        if request.index <= 2:
            received[request.index - 1].set()
        await send_sse(writer, classifier_events(request.index,
            choice=f"Captured effort response {request.index}", encrypted=False), gate=gate, reader=reader)

    try:
        async with http_endpoint(respond) as receiver:
            settings_path.write_text(json.dumps({
                "features": {"hooks": False, "memories": False, "step_model_switching": True,
                    "reasoning_effort_override": False, "instant_interrupt": False, "interrupt_on_cancel": False},
                "agent": {"code_mode_only": False, "max_iterations": 4},
                "llm": {"provider": PROVIDER, "reasoning_effort": "low", "provider_profiles": {PROVIDER: {
                    "provider": "custom", "model": MODEL_A, "base_url": receiver.url, "reasoning_effort": "low",
                    "wire_api": "responses", "auth_header": False, "proxy_mode": "direct",
                    "responses_websocket": False, "available_models": [MODEL_A],
                    "model_metadata": {MODEL_A: {"input_modalities": DECLARATION, "comp_hash": "2911"}},
                }}},
            }))
            settings_hash = hashlib.sha256(settings_path.read_bytes()).hexdigest()
            service = AppServerService(repository=ConversationRepository(tmp_path / "repository"), default_workspace=workspace)
            rpc = _RpcHarness(service)
            try:
                await rpc.init()
                started = await rpc.rpc(2, "thread/start", {"cwd": str(workspace), "model": MODEL_A,
                    "modelProvider": PROVIDER, "reasoningEffort": "low",
                    "approvalPolicy": "never", "sandbox": "danger-full-access"})
                thread_id = started["thread"]["id"]
                mark = len(rpc.transport.all_messages)
                begun = await rpc.rpc(3, "turn/start", {"threadId": thread_id,
                    "input": [{"type": "text", "text": "Hold the initial captured Low request"}]})
                turn_id = begun["turn"]["id"]
                await asyncio.wait_for(received[0].wait(), 20)
                active = service._active_turns[(thread_id, turn_id)]
                task, cancel, queue = active.task, active.cancel_event, active.turn_input_queue
                rc, context, sdk = active.run_context, active.context_builder, active.sdk_session
                state, original, issuing = rc.model_activation, rc.model_execution, rc.active_model_execution
                old_adapter = original.llm
                spec, runtime, model_info = old_adapter.provider_adapter_spec, original.model_runtime, original.model_info
                assert spec.model is model_info and model_info is not None and runtime is not None
                assert spec.request_auth is None and spec.provider_name != "OpenAI"
                assert original.config.feature_flags.enabled("reasoning_effort_override") is False
                assert state.owner is rc and state.task is task and state.admitted is original and issuing is original
                assert len(sessions) == len(sdks) == len(adapters) == 1 and sdks[0] is sdk
                if sdk._active_query_task is not None:
                    query_tasks.append(sdk._active_query_task)
                epoch = queue.turn_epoch
                body, headers = deepcopy(receiver.requests[0].body), deepcopy(receiver.requests[0].headers)
                assert body["model"] == MODEL_A and body["reasoning"]["effort"] == "low"
                future = service.repository.get_conversation(thread_id)
                selection, defaults = deepcopy(future.model_selection), deepcopy(future.context_snapshot.get("app_server_settings"))
                contract, model_values = _effort_contract_values(spec), deepcopy(model_info.__dict__)
                costs = deepcopy(old_adapter._request_model_costs)
                settings = deepcopy(old_adapter._settings)
                reasoning_policy = deepcopy(getattr(old_adapter, "_reasoning_policy", None))
                request_policy = deepcopy(old_adapter.model_request_policy())
                tier_provider = old_adapter.root_service_tier_provider()

                phase["name"] = "catalogMutation"
                if case == "default_runtime_retired":
                    runtime.retire()
                    assert not runtime._active
                elif case == "default_catalog_changed":
                    runtime.register_provider(PROVIDER, {"api": "openai-responses", "base_url": receiver.url + "/changed",
                        "models": [{"id": MODEL_A, "input": ["text"], "headers": {"X-Catalog-Version": "changed"},
                            "cost": {"input": 99, "output": 99, "cacheRead": 99, "cacheWrite": 99}, "reasoning_effort_levels": ["high"]}]})
                    changed = runtime.resolve_adapter_spec(PROVIDER, MODEL_A)
                    assert changed.model is not model_info and changed.base_url.endswith("/changed")
                    assert tuple(changed.model.input) == ("text",) and changed.headers["X-Catalog-Version"] == "changed"
                    receipt["changedCatalogContract"] = _effort_contract_values(changed)
                elif case in {"custom_borrowed", "custom_none"}:
                    def custom_factory(config):
                        callback_calls.append({"configuredEffort": config.llm.reasoning_effort})
                        return old_adapter if case == "custom_borrowed" else None
                    service.llm_factory = custom_factory
                elif case == "no_spec":
                    old_adapter.provider_adapter_spec = None
                elif case == "null_spec_model":
                    old_adapter.provider_adapter_spec = replace(spec, model=None)
                elif case == "mismatched_spec_model":
                    old_adapter.provider_adapter_spec = replace(spec, model=replace(model_info))
                    assert old_adapter.provider_adapter_spec.model is not model_info
                retained_spec = old_adapter.provider_adapter_spec

                phase["name"] = "update"
                updated = await rpc.rpc(4, "turn/settings/update", {"threadId": thread_id, "turnId": turn_id, "effort": "high"})
                assert updated["status"] == "applied" and active.pending_settings_updates == []
                selected = rc.model_execution
                assert selected.config.llm.reasoning_effort == "high" and selected.model == MODEL_A
                assert selected.llm.current_reasoning_effort() == expected_efforts[1]
                if default_case:
                    assert selected.llm is not old_adapter and selected.model_info is model_info
                    assert selected.model_runtime is runtime and selected.llm.provider_adapter_spec.model is model_info
                    assert _effort_contract_values(selected.llm.provider_adapter_spec) == contract
                    assert selected.llm.provider_adapter_spec.request_auth is spec.request_auth
                    assert selected.llm._request_model_costs == costs and selected.llm._request_model_costs is not old_adapter._request_model_costs
                    assert len(adapters) == 2 and factories[-1]["capturedSpecSupplied"]
                else:
                    assert selected.llm is old_adapter and len(adapters) == 1 and callback_calls == []
                assert old_adapter.provider_adapter_spec is retained_spec
                assert old_adapter._settings == settings and getattr(old_adapter, "_reasoning_policy", None) == reasoning_policy
                assert old_adapter.model_request_policy() == request_policy and old_adapter.root_service_tier_provider() is tier_provider
                assert old_adapter._request_model_costs == costs and model_info.__dict__ == model_values
                assert not [call for call in policy_calls if call["phase"] == "update" and call["adapterId"] == id(old_adapter)]
                assert receiver.requests[0].body == body and receiver.requests[0].headers == headers and not receiver.requests[0].closed
                saved = service.repository.get_conversation(thread_id)
                assert saved.model_selection == selection and saved.context_snapshot.get("app_server_settings") == defaults
                assert state.admitted is original and state.owner is rc and state.task is task
                assert rc.active_model_execution is issuing and context._llm is old_adapter and sessions[0].llm is old_adapter
                assert sdk.context_builder is context and sdk._active_run_context is rc and sessions[0].context_builder is context
                assert active.task is task and not task.done() and active.cancel_event is cancel and not cancel.is_set()
                assert active.turn_input_queue is queue and queue.turn_epoch == epoch and queue.pending_count() == 0

                await rpc.rpc(5, "turn/steer", {"threadId": thread_id, "turnId": turn_id,
                    "input": [{"type": "text", "text": STEER}], "clientUserMessageId": STEER_ID})
                assert queue.pending_count() == 1 and queue._steering[0].user_message_id == STEER_ID
                phase["name"] = "continued"
                releases[0].set()
                await asyncio.wait_for(received[1].wait(), 20)
                assert rc.model_execution is selected and rc.active_model_execution is selected
                assert context._llm is selected.llm and sessions[0].llm is selected.llm
                assert active.task is task and active.sdk_session is sdk and active.run_context is rc
                assert active.cancel_event is cancel and not cancel.is_set() and queue.turn_epoch == epoch and queue.pending_count() == 0
                assert receiver.requests[0].body == body and receiver.requests[1].body["reasoning"]["effort"] == expected_efforts[1]
                if default_case:
                    assert not [read for read in reads if read["runtimeId"] == id(runtime) and read["phase"] in {"update", "continued"}]
                assert old_adapter._settings == settings and getattr(old_adapter, "_reasoning_policy", None) == reasoning_policy
                assert service.repository.get_conversation(thread_id).model_selection == selection
                releases[1].set()
                completed = await rpc.wait_for_notification("turn/completed", after_index=mark,
                    predicate=lambda message: message["params"]["turn"]["id"] == turn_id, timeout=20)
                assert completed["params"]["turn"]["status"] == "completed"
                await asyncio.wait_for(asyncio.shield(task), 20)
                saved = service.repository.get_conversation(thread_id)
                assert saved.model_selection == selection and saved.context_snapshot.get("app_server_settings") == defaults
                service.llm_factory = None
                phase["name"] = "future"
                next_mark = len(rpc.transport.all_messages)
                next_turn = await rpc.rpc(6, "turn/start", {"threadId": thread_id,
                    "input": [{"type": "text", "text": "Use the independent unchanged future Low default"}]})
                next_id = next_turn["turn"]["id"]
                assert next_id != turn_id
                next_completed = await rpc.wait_for_notification("turn/completed", after_index=next_mark,
                    predicate=lambda message: message["params"]["turn"]["id"] == next_id, timeout=20)
                assert next_completed["params"]["turn"]["status"] == "completed"
                assert len(receiver.requests) == 3 and [request.body["model"] for request in receiver.requests] == [MODEL_A] * 3
                efforts = [request.body["reasoning"]["effort"] for request in receiver.requests]
                assert efforts == expected_efforts and len(sessions) == len(sdks) == 2
                assert sessions[0] is not sessions[1] and sdks[0] is not sdks[1]
                assert len(adapters) == (3 if default_case else 2) and adapters[-1] is not old_adapter
                assert factories[-1]["configuredEffort"] == "low" and not factories[-1]["capturedSpecSupplied"]
                assert callback_calls == [] and hashlib.sha256(settings_path.read_bytes()).hexdigest() == settings_hash
                receipt.update({"candidateRuntimeObserved": True, "threadId": thread_id, "turnIds": [turn_id, turn_id, next_id],
                    "actualHTTPEfforts": efforts, "requests": [deepcopy(request.body) for request in receiver.requests],
                    "originalModelInfoId": id(model_info), "selectedModelInfoId": id(selected.model_info),
                    "admittedAdapterId": id(original.llm), "selectedAdapterId": id(selected.llm),
                    "heldBodyAndOldPoliciesUnchanged": True, "futureDefaultsUnchanged": True,
                    "sameTaskQueueEpochSDKAndAgentSession": True, "sourceSettingsSHA256": settings_hash,
                    "defaultCapturedContractAcceptance": default_case, "legacyGuardIsolationAcceptance": not default_case})
            finally:
                for release in releases:
                    release.set()
                service.llm_factory = None
                try:
                    await rpc.close()
                finally:
                    await service.shutdown()
                assert rpc._task.done() and all(task.done() for task in turn_tasks + query_tasks)
                assert all(adapter._closed and adapter._http_client is None for adapter in adapters)
                receipt["sourceHTTPClosureRecords"] = _effort_source_http_closure_records(http_clients, native_connections)
                assert all(pool.closed and not pool.active and not pool.idle
                    for adapter in adapters for pool in [adapter._responses_websocket, *adapter._responses_side_pools])
                assert all(not adapter._session_warmup_tasks and not adapter._session_warmups
                    and not adapter._responses_turn_states for adapter in adapters)
                assert all(owner.closed and not any(not task.done() for task in owner.lifecycle_cleanup_tasks) for owner in sessions)
                assert all(owner._closed and not owner._active_query and owner._active_query_task is None
                    and owner._active_query_stream is None and not any(not task.done() for task in
                        owner.lifecycle_cleanup_tasks | owner._lifecycle_cleanup_waiters) for owner in sdks)
                assert all(not adapter._model_runtime._active for adapter in adapters)
                receipt["createdAdaptersSDKSourceHTTPNativeProcessesPoolsAndTrackedTasksClosed"] = True
                receipt["createdAdapterCount"] = len(adapters)
                receipt["createdSDKCount"] = len(sdks)
                receipt["createdAgentSessionCount"] = len(sessions)
                receipt["trackedTurnTaskCount"] = len(turn_tasks)
                receipt["trackedQueryTaskCount"] = len(query_tasks)
        assert all(request.closed for request in receiver.requests)
        receipt["actualHTTPFixtureAndRequestsClosed"] = True
    finally:
        (tmp_path / "effort-captured-spec-three-request-receipt.json").write_text(json.dumps(receipt, ensure_ascii=False, indent=2) + "\n")


@pytest.mark.asyncio
@pytest.mark.parametrize("fault", ["rpc_cancel_after_registration", "turn_finalize_before_constructor_return",
    "constructor_before_allocation", "request_policy_bind_failure", "cost_map_failure"])
async def test_actual_captured_effort_worker_failure_and_cancel_resources(tmp_path, monkeypatch, fault):
    from collections.abc import Mapping
    import threading
    from backend import sdk as sdk_module
    from backend.llm.openai_adapter import OpenAIAdapter
    from backend.services import llm_adapter_factory as factory_module
    from backend.tests.support.guardian_http_fixture import until

    settings_path = _isolate_settings_env(monkeypatch, tmp_path)
    monkeypatch.setenv("CUSTOM_API_KEY", "effort-resource-local-fixture")
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    first_received, first_release = asyncio.Event(), asyncio.Event()
    worker_entered, worker_release = threading.Event(), threading.Event()
    adapters, clients, sdks, sessions, settings_tasks, lock_attempts, owner_lists = [], [], [], [], [], [], []
    native_connections = {}
    _observe_effort_native_connections(monkeypatch, native_connections)
    phase = {"name": "initial"}
    real_build = factory_module._build_registered_provider_adapter
    real_bind = factory_module._bind_config_model_request_policy
    real_factory = model_registry.create_session_llm
    real_init = OpenAIAdapter.__init__
    real_sdk_create, real_submit = sdk_module.create_session, QueryEngine.submit

    def observe_build(*args, **kwargs):
        if phase["name"] == "update" and fault == "turn_finalize_before_constructor_return":
            worker_entered.set()
            assert worker_release.wait(20), "root did not release the real constructor worker"
        adapter = real_build(*args, **kwargs)
        adapters.append(adapter)
        clients.append(adapter._http_client)
        return adapter

    def observe_bind(adapter, *args, **kwargs):
        if phase["name"] == "update":
            assert owner_lists and adapter in owner_lists[-1], "actual adapter lacks its original turn owner"
            if fault == "rpc_cancel_after_registration":
                worker_entered.set()
                assert worker_release.wait(20), "root did not release the registered factory worker"
            elif fault == "request_policy_bind_failure":
                raise OSError("controlled request-policy bind failure after actual registration")
        return real_bind(adapter, *args, **kwargs)

    def observe_init(adapter, *args, **kwargs):
        if phase["name"] == "update" and fault == "constructor_before_allocation":
            raise OSError("controlled constructor entry failure before owned resource allocation")
        return real_init(adapter, *args, **kwargs)

    class FailingCosts(Mapping):
        def __iter__(self):
            raise OSError("controlled captured cost-map failure after actual registration")
        def __getitem__(self, key):
            raise KeyError(key)
        def __len__(self):
            return 1

    def observe_factory(config, *args, **kwargs):
        if phase["name"] == "update":
            assert kwargs.get("captured_adapter_spec") is not None
            owner_lists.append(kwargs["captured_adapter_owner"].__self__)
            if fault == "cost_map_failure":
                kwargs["captured_model_costs"] = FailingCosts()
        return real_factory(config, *args, **kwargs)

    def observe_sdk(*args, **kwargs):
        owner = real_sdk_create(*args, **kwargs)
        sdks.append(owner)
        return owner

    def observe_submit(engine, submission):
        sessions.append(submission.session)
        return real_submit(engine, submission)

    monkeypatch.setattr(factory_module, "_build_registered_provider_adapter", observe_build)
    monkeypatch.setattr(factory_module, "_bind_config_model_request_policy", observe_bind)
    monkeypatch.setattr(OpenAIAdapter, "__init__", observe_init)
    monkeypatch.setattr(model_registry, "create_session_llm", observe_factory)
    monkeypatch.setattr(sdk_module, "create_session", observe_sdk)
    monkeypatch.setattr(QueryEngine, "submit", observe_submit)
    receipt = {"fault": fault, "candidateRuntimeObserved": False, "actualReceiptsComplete": False,
        "nativeGateEnabledPinAcceptance": False, "partialConstructorAllocationAcceptance": False,
        "laterReasoningPolicyFailurePublicationAcceptance": False}
    rpc = service = receiver = rpc_probe = None

    async def respond(request, reader, writer):
        assert request.method == "POST" and request.path.endswith("/responses") and request.index == 1
        first_received.set()
        await send_sse(writer, classifier_events(1, choice="Held original Low request", encrypted=False),
            gate=first_release, reader=reader)

    try:
        async with http_endpoint(respond) as receiver:
            settings_path.write_text(json.dumps({
                "features": {"hooks": False, "memories": False, "step_model_switching": True,
                    "reasoning_effort_override": False, "instant_interrupt": False, "interrupt_on_cancel": False},
                "agent": {"code_mode_only": False, "max_iterations": 4},
                "llm": {"provider": PROVIDER, "reasoning_effort": "low", "provider_profiles": {PROVIDER: {
                    "provider": "custom", "model": MODEL_A, "base_url": receiver.url, "reasoning_effort": "low",
                    "wire_api": "responses", "auth_header": False, "proxy_mode": "direct",
                    "responses_websocket": False, "available_models": [MODEL_A],
                    "model_metadata": {MODEL_A: {"input_modalities": DECLARATION, "comp_hash": "2911"}},
                }}},
            }))
            service = AppServerService(repository=ConversationRepository(tmp_path / "repository"), default_workspace=workspace)
            rpc = _RpcHarness(service)
            try:
                await rpc.init()
                started = await rpc.rpc(2, "thread/start", {"cwd": str(workspace), "model": MODEL_A,
                    "modelProvider": PROVIDER, "reasoningEffort": "low", "approvalPolicy": "never", "sandbox": "danger-full-access"})
                thread_id = started["thread"]["id"]
                mark = len(rpc.transport.all_messages)
                begun = await rpc.rpc(3, "turn/start", {"threadId": thread_id,
                    "input": [{"type": "text", "text": "Hold the actual request while testing factory ownership"}]})
                turn_id = begun["turn"]["id"]
                await asyncio.wait_for(first_received.wait(), 20)
                active = service._active_turns[(thread_id, turn_id)]
                task, rc, sdk = active.task, active.run_context, active.sdk_session
                state, original = rc.model_activation, rc.model_execution
                old = original.llm
                body, settings, policy = deepcopy(receiver.requests[0].body), deepcopy(old._settings), deepcopy(old.model_request_policy())
                saved = service.repository.get_conversation(thread_id)
                selection, defaults = deepcopy(saved.model_selection), deepcopy(saved.context_snapshot.get("app_server_settings"))
                assert body["reasoning"]["effort"] == "low" and original.llm.provider_adapter_spec.model is original.model_info
                assert len(adapters) == len(sdks) == len(sessions) == 1 and sdks[0] is sdk
                real_apply, real_acquire = rc.apply_pending_turn_settings, state.updates.acquire

                async def observe_apply():
                    settings_tasks.append(asyncio.current_task())
                    return await real_apply()

                async def observe_acquire():
                    lock_attempts.append(asyncio.current_task())
                    return await real_acquire()

                monkeypatch.setattr(rc, "apply_pending_turn_settings", observe_apply)
                monkeypatch.setattr(state.updates, "acquire", observe_acquire)
                phase["name"] = "update"
                rpc_probe = asyncio.create_task(rpc.rpc_raw(4, "turn/settings/update",
                    {"threadId": thread_id, "turnId": turn_id, "effort": "high"}))
                if fault in {"rpc_cancel_after_registration", "turn_finalize_before_constructor_return"}:
                    await until(worker_entered.is_set)
                    assert len(settings_tasks) == 1 and settings_tasks[0] in rpc.session._inbound_tasks
                    rpc_owner = settings_tasks[0]
                    assert state.updates.locked() and rc.model_execution is original
                    if fault == "rpc_cancel_after_registration":
                        assert len(adapters) == 2 and adapters[-1] in owner_lists[-1]
                        rpc_owner.cancel()
                        await asyncio.sleep(.01)
                        assert not rpc_owner.done() and rpc_owner.cancelling()
                        worker_release.set()
                        with pytest.raises(asyncio.CancelledError):
                            await asyncio.wait_for(asyncio.shield(rpc_owner), 20)
                        rpc_probe.cancel()
                        await asyncio.gather(rpc_probe, return_exceptions=True)
                        receipt["rpcCancellationPreservedAfterWorkerSettled"] = True
                    else:
                        assert len(adapters) == 1
                        first_release.set()
                        await until(lambda: active.finalizing and sdk._closed and len(lock_attempts) >= 2)
                        assert not task.done() and state.updates.locked() and not old._closed
                        assert lock_attempts[-1] is not rpc_owner
                        worker_release.set()
                        response = await asyncio.wait_for(rpc_probe, 20)
                        assert response["result"]["status"] == "targetUnavailable"
                        receipt["turnCleanupWaitedBeforeLateConstructorReturned"] = True
                        receipt["lateRPCOutcome"] = response
                else:
                    response = await asyncio.wait_for(rpc_probe, 20)
                    assert response["error"]["code"] == -32600
                    assert "controlled" in response["error"]["message"]
                    assert len(adapters) == (1 if fault == "constructor_before_allocation" else 2)
                    if len(adapters) == 2:
                        assert adapters[-1] in owner_lists[-1]
                    receipt["failedRPCOutcome"] = response
                assert rc.model_execution is original and rc.active_model_execution is original
                assert old._settings == settings and old.model_request_policy() == policy and receiver.requests[0].body == body
                saved = service.repository.get_conversation(thread_id)
                assert saved.model_selection == selection and saved.context_snapshot.get("app_server_settings") == defaults
                first_release.set()
                completed = await rpc.wait_for_notification("turn/completed", after_index=mark,
                    predicate=lambda message: message["params"]["turn"]["id"] == turn_id, timeout=20)
                assert completed["params"]["turn"]["status"] == "completed"
                await asyncio.wait_for(asyncio.shield(task), 20)
                assert len(receiver.requests) == 1 and receiver.requests[0].body == body
                assert rc.model_execution is original and owner_lists and owner_lists[-1] == []
                receipt.update({"candidateRuntimeObserved": True, "noRejectedSettingsPublication": True,
                    "heldRequestAndOldAdapterPolicyUnchanged": True, "futureDefaultsUnchanged": True,
                    "actualFirstBody": body, "createdAdapterCount": len(adapters), "settingsRPCOwnerCount": len(settings_tasks),
                    "updateLockAcquireAttemptCount": len(lock_attempts), "turnId": turn_id, "threadId": thread_id})
            finally:
                worker_release.set()
                first_release.set()
                if rpc_probe is not None and not rpc_probe.done():
                    rpc_probe.cancel()
                    await asyncio.gather(rpc_probe, return_exceptions=True)
                try:
                    await rpc.close()
                finally:
                    await service.shutdown()
                assert rpc._task.done() and all(task.done() for task in settings_tasks)
                assert all(adapter._closed and adapter._http_client is None for adapter in adapters)
                receipt["sourceHTTPClosureRecords"] = _effort_source_http_closure_records(clients, native_connections)
                assert all(pool.closed and not pool.active and not pool.idle
                    for adapter in adapters for pool in [adapter._responses_websocket, *adapter._responses_side_pools])
                assert all(not adapter._session_warmup_tasks and not adapter._session_warmups
                    and not adapter._responses_turn_states for adapter in adapters)
                assert all(owner.closed and not any(not task.done() for task in owner.lifecycle_cleanup_tasks) for owner in sessions)
                assert all(owner._closed and not owner._active_query and owner._active_query_task is None
                    and owner._active_query_stream is None and not any(not task.done() for task in
                        owner.lifecycle_cleanup_tasks | owner._lifecycle_cleanup_waiters) for owner in sdks)
                receipt["createdAdaptersSDKSourceHTTPNativeProcessesPoolsAndSettingsTasksClosed"] = True
        assert all(request.closed for request in receiver.requests)
        receipt["actualHTTPFixtureAndRequestsClosed"] = True
        receipt["actualReceiptsComplete"] = True
    finally:
        (tmp_path / "effort-captured-spec-worker-resource-receipt.json").write_text(json.dumps(receipt, ensure_ascii=False, indent=2) + "\n")


@pytest.mark.parametrize("restored,checkpoint,reuse,expected_lookups", [
    (False, "usable", True, 0),
    (True, None, True, 0),
    (True, "unusable", True, 0),
    (True, "usable", False, 0),
    (True, "usable", True, 1),
])
def test_parent_model_binding_only_resolves_reviewer_for_usable_cold_checkpoint(
        tmp_path, monkeypatch, restored, checkpoint, reuse, expected_lookups):
    from dataclasses import replace
    from backend.agent.context import ContextBuilder
    from backend.agent.guardian import config as guardian_config
    from backend.feature_flags import FeatureFlags
    from backend.llm.base import LLMMessage
    from backend.llm.native_compaction import NATIVE_COMPACTION_TYPE
    from backend.tests.guardian.test_codex_guardian import guardian_context

    context, _ = guardian_context(tmp_path)
    execution = replace(context.model_execution,
        model_info=replace(context.model_execution.model_info, comp_hash="captured-reviewer"),
        config=replace(context.model_execution.config, feature_flags=FeatureFlags({
            "guardian_approval": True, "guardian_reuse_parent_compaction": reuse})))
    builder = ContextBuilder()
    if checkpoint is not None:
        item = {"type": "compaction", "id": "cold-checkpoint" if checkpoint == "usable" else None,
            "encrypted_content": "actual-fixture-opaque-state"}
        builder._history_store.append(LLMMessage(role="assistant", provider_items=[{
            "type": NATIVE_COMPACTION_TYPE, "origin": "actual-fixture-origin",
            "compaction_model_hash": "captured-reviewer", "output": [item]}]))
    seen = []
    real_selector = guardian_config.review_model_for_execution

    def observe(parent):
        seen.append(parent)
        return real_selector(parent)

    monkeypatch.setattr(guardian_config, "review_model_for_execution", observe)
    history = deepcopy(builder.export_snapshot()["history"])
    builder.bind_guardian_model(execution, restored=restored)
    assert seen == [execution] * expected_lookups
    assert builder.export_snapshot()["history"] == history
    assert builder._guardian_model_execution is execution
    assert builder._guardian_reviewer_compaction_hash == ("captured-reviewer" if expected_lookups else None)
    builder.release_turn_bindings()
    assert builder._guardian_model_execution is None


def test_legacy_compaction_resolves_reviewer_from_current_continuing_turn(tmp_path, monkeypatch):
    from dataclasses import replace
    from backend.agent.context import ContextBuilder
    from backend.agent.guardian import config as guardian_config
    from backend.feature_flags import FeatureFlags
    from backend.llm.base import LLMMessage
    from backend.llm.native_compaction import NATIVE_COMPACTION_TYPE
    from backend.tests.guardian.test_codex_guardian import guardian_context

    context, _ = guardian_context(tmp_path)
    original = replace(context.model_execution,
        model_info=replace(context.model_execution.model_info, comp_hash="old-request"),
        config=replace(context.model_execution.config, feature_flags=FeatureFlags({
            "guardian_approval": True, "guardian_reuse_parent_compaction": True})))
    current = replace(original, model_info=replace(original.model_info, comp_hash="continuing-turn"))
    builder = ContextBuilder()
    builder.bind_guardian_model(original)
    context.model_execution = original
    context.run_context.model_execution = current
    builder._tool_execution_context = context
    builder.guardian_evidence.context_mode = "legacy"
    seen = []
    real_selector = guardian_config.review_model_for_execution

    def observe(parent):
        seen.append(parent)
        return real_selector(parent)

    monkeypatch.setattr(guardian_config, "review_model_for_execution", observe)
    checkpoint = {"type": "compaction", "id": "late-checkpoint", "encrypted_content": "actual-fixture-opaque-state"}
    builder._install_compacted_history([LLMMessage(role="assistant", provider_items=[{
        "type": NATIVE_COMPACTION_TYPE, "origin": "actual-fixture-origin",
        "compaction_model_hash": "continuing-turn", "output": [checkpoint]}])],
        removed_prefix=0, recent_count=0, restore_state=None)
    assert seen == [current]
    assert builder._guardian_reviewer_compaction_hash == "continuing-turn"
    assert builder.guardian_evidence.context_mode == "thread_owned"
    assert builder.guardian_evidence.parent_compaction.item == checkpoint
    assert builder.guardian_evidence.parent_compaction.model_hash == "continuing-turn"
    seen.clear()
    builder.guardian_evidence.context_mode = "legacy"
    builder._install_compacted_history([LLMMessage(role="assistant", content="ordinary text compaction")],
        removed_prefix=0, recent_count=0, restore_state=None)
    assert seen == []
    assert builder._guardian_reviewer_compaction_hash is None
    assert builder.guardian_evidence.parent_compaction is None
