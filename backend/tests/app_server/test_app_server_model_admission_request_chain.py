"""Actual RPC and three-HTTP-request admission outcomes using existing fixtures.

Source: Codex 097a2c3a077df104c771fd85e4707ed8030b0579
session/step_activation.rs:234-415 and models-manager/models.json.
This does not assert selected/request effort-pin equivalence.
"""
from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
from copy import deepcopy
from dataclasses import replace
import hashlib
import json

import pytest

from backend.agent.query_engine import QueryEngine
from backend.app_server.protocol import INVALID_REQUEST
from backend.app_server.service import AppServerService
from backend.config_requirements import ConfigRequirements
from backend.conversations.repository import ConversationRepository
from backend.llm import model_registry
from backend.llm.provider_contracts import ModelOrigin
from backend.tests.support.guardian_http_fixture import http_endpoint, send_sse, classifier_events
from backend.tests.app_server.test_app_server_prompt_and_shell_lifecycle import _RpcHarness, _isolate_settings_env
from backend.tests.config.test_settings_default_active_owner_request_chain import MODEL_A, MODEL_B, PROVIDER, DECLARATION, STEER, STEER_ID


CASES = [
    ("unsafe_destination", True, {"model": "unregistered-model"}, "error", "fallback metadata"),
    ("different_review", True, {"model": "gpt-6.2-sol"}, "error", "node REPL review requirement"),
    ("disabled_model", False, {"model": MODEL_B}, "error", "step_model_switching"),
    ("disabled_empty", False, {}, "error", "step_model_switching"),
    ("disabled_same_model", False, {"model": MODEL_A}, "error", "step_model_switching"),
    ("disabled_nulls", False, {"model": None, "effort": None, "summary": None}, "error", "step_model_switching"),
    ("disabled_effort", False, {"effort": "high"}, "error", "step_model_switching"),
    ("disabled_summary", False, {"summary": "none"}, "error", "step_model_switching"),
    ("disabled_tier", False, {"serviceTier": "default"}, "error", "step_model_switching"),
    ("disabled_wrong_target", False, {"model": MODEL_B}, "error", "step_model_switching"),
    ("enabled_wrong_target", True, {"model": MODEL_B}, "targetUnavailable", ""),
    ("reviewer_only", False, {"approvalsReviewer": "user"}, "applied", ""),
    ("reviewer_disallowed", False, {"approvalsReviewer": "auto_review"}, "error", "reviewer is no longer allowed"),
    ("enabled_same_model", True, {"model": MODEL_A}, "applied", ""),
    ("enabled_empty", True, {}, "applied", ""),
    ('disabled_legacy_tier_reviewer', False, {'serviceTierForTurn': 'default', 'approvalsReviewer': 'user'}, 'error', 'step_model_switching'),
    ('disabled_legacy_tier_null_reviewer', False, {'serviceTierForTurn': None, 'approvalsReviewer': 'user'}, 'error', 'step_model_switching'),
    ('disabled_legacy_tier_reviewer_wrong_target', False, {'serviceTierForTurn': 'default', 'approvalsReviewer': 'user'}, 'error', 'step_model_switching'),
    ('disabled_legacy_tier_env', False, {'serviceTierForTurn': 'default', 'environments': []}, 'error', 'step_model_switching'),
    ('disabled_legacy_tier_null_env', False, {'serviceTierForTurn': None, 'environments': []}, 'error', 'step_model_switching'),
    ('enabled_legacy_tier_reviewer_wrong_target', True, {'serviceTierForTurn': 'default', 'approvalsReviewer': 'user'}, 'targetUnavailable', ''),
    ("enabled_start_only_tier", True, {"serviceTierForTurn": "priority"}, "error", "unknown field `serviceTierForTurn`"),
    ("enabled_same_model_before_delta", True, {"model": MODEL_A}, "applied", ""),
    ("enabled_same_model_instant_before_delta", True, {"model": MODEL_A}, "applied", ""),
]


@pytest.mark.asyncio
@pytest.mark.parametrize("case,feature,update,outcome,reason", CASES)
async def test_actual_model_admission_preserves_held_and_future_owners(tmp_path, monkeypatch, case, feature, update, outcome, reason):
    settings_path = _isolate_settings_env(monkeypatch, tmp_path)
    monkeypatch.setenv("CUSTOM_API_KEY", "admission-local-fixture")
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    received = [asyncio.Event(), asyncio.Event()]
    releases = [asyncio.Event(), asyncio.Event()]
    before_delta = case.endswith("_before_delta")
    instant_interrupt = case == "enabled_same_model_instant_before_delta"
    delta_ready, dispatch_delta, delta_processed = asyncio.Event(), asyncio.Event(), asyncio.Event()
    if before_delta:
        from backend.agent import provider_stream_runtime
        from backend.llm.base import StreamEventType

        dispatch = provider_stream_runtime.dispatch_provider_event

        async def observe_dispatch(event, **kwargs):
            first_delta = event.type == StreamEventType.TEXT_CHUNK and event.content == "Admission response 1"
            if first_delta:
                # Hold a real in-flight SSE delta between acquisition and
                # projection. This isolates the race from the wait wake-up.
                delta_ready.set()
                await dispatch_delta.wait()
            async for update in dispatch(event, **kwargs):
                yield update
            if first_delta:
                delta_processed.set()

        monkeypatch.setattr(provider_stream_runtime, "dispatch_provider_event", observe_dispatch)
    adapters, sessions, factories = [], [], []
    real_submit = QueryEngine.submit
    real_factory = model_registry.create_session_llm

    def observe_submit(engine, submission):
        sessions.append(submission.session)
        return real_submit(engine, submission)

    def observe_factory(config, *args, **kwargs):
        adapter = real_factory(config, *args, **kwargs)
        adapters.append(adapter)
        factories.append({"configModel": config.llm.model, "adapterModel": adapter.model_id(),
            "sourceMetadata": adapter.provider_adapter_spec.model.source_model_metadata is not None})
        return adapter

    monkeypatch.setattr(QueryEngine, "submit", observe_submit)
    monkeypatch.setattr(model_registry, "create_session_llm", observe_factory)
    if case == "reviewer_disallowed":
        from backend import config as config_module
        original_load = config_module.load_config

        def load_with_managed_reviewer(**kwargs):
            config = original_load(**kwargs)
            stack = replace(config.config_layer_stack,
                requirements=ConfigRequirements(raw={"allowed_approvals_reviewers": ["user"]}))
            return replace(config, config_layer_stack=stack)

        monkeypatch.setattr(config_module, "load_config", load_with_managed_reviewer)

    async def respond(request, reader, writer):
        assert request.method == "POST" and request.path.endswith("/responses")
        assert request.index in {1, 2, 3}
        gate = releases[request.index - 1] if request.index <= 2 else None
        if request.index <= 2:
            received[request.index - 1].set()
        await send_sse(writer, classifier_events(request.index,
            choice=f"Admission response {request.index}", encrypted=False), gate=gate, reader=reader)

    receipt = {"case": case, "feature": feature, "update": update, "expectedOutcome": outcome,
        "candidateRuntimeObserved": False, "effortPinAcceptance": False, "factoryRecords": factories}
    service = rpc = receiver = None
    try:
        async with http_endpoint(respond) as receiver:
            settings_path.write_text(json.dumps({
                "features": {"hooks": False, "memories": False, "step_model_switching": feature,
                    "instant_interrupt": instant_interrupt, "interrupt_on_cancel": False},
                "agent": {"code_mode_only": False, "max_iterations": 4},
                "llm": {"provider": PROVIDER, "provider_profiles": {PROVIDER: {
                    "provider": "custom", "model": MODEL_A, "base_url": receiver.url,
                    "wire_api": "responses", "auth_header": False, "proxy_mode": "direct",
                    "responses_websocket": False, "available_models": [MODEL_A, MODEL_B, "gpt-6.2-sol", "unregistered-model"],
                    "model_metadata": {model: {"input_modalities": DECLARATION}
                        for model in [MODEL_A, MODEL_B, "gpt-6.2-sol", "unregistered-model"]},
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
                mark = len(rpc.transport.all_messages)
                begun = await rpc.rpc(3, "turn/start", {"threadId": thread_id,
                    "input": [{"type": "text", "text": "Hold the first native request"}]})
                turn_id = begun["turn"]["id"]
                await asyncio.wait_for(received[0].wait(), 20)
                if before_delta:
                    await asyncio.wait_for(delta_ready.wait(), 20)
                active = service._active_turns[(thread_id, turn_id)]
                task, cancel, queue = active.task, active.cancel_event, active.turn_input_queue
                rc, context, sdk = active.run_context, active.context_builder, active.sdk_session
                assert len(sessions) == 1
                session = sessions[0]
                state, original, issuing = rc.model_activation, rc.model_execution, rc.active_model_execution
                epoch = queue.turn_epoch
                future = service.repository.get_conversation(thread_id)
                selection = deepcopy(future.model_selection)
                defaults = deepcopy(future.context_snapshot.get("app_server_settings"))
                body = deepcopy(receiver.requests[0].body)
                assert state.owner is rc and state.task is task and state.turn_id == turn_id
                assert state.admitted is original and issuing is original
                assert original.model == MODEL_A and body["model"] == MODEL_A
                assert not receiver.requests[0].closed and active.pending_settings_updates == []
                target = turn_id + "_unavailable" if "wrong_target" in case else turn_id
                response = await rpc.rpc_raw(4, "turn/settings/update", {"threadId": thread_id, "turnId": target, **update})
                if outcome == "error":
                    assert response["error"]["code"] == INVALID_REQUEST
                    assert reason in response["error"]["message"]
                    assert rc.model_execution is original
                else:
                    assert response["result"]["status"] == outcome
                    if outcome == "targetUnavailable":
                        assert rc.model_execution is original
                assert active.pending_settings_updates == []
                saved = service.repository.get_conversation(thread_id)
                assert saved.model_selection == selection
                assert saved.context_snapshot.get("app_server_settings") == defaults
                assert rc.active_model_execution is issuing
                assert context._llm is original.llm and session.llm is original.llm
                assert sdk.context_builder is context and sdk._active_run_context is rc
                assert session.context_builder is context and len(sessions) == 1
                assert state.owner is rc and rc.model_activation is state
                assert active.task is task and not task.done()
                assert active.cancel_event is cancel and not cancel.is_set()
                assert active.turn_input_queue is queue and queue.turn_epoch == epoch and queue.turn_id == turn_id
                assert active.run_context is rc and active.context_builder is context and active.sdk_session is sdk
                assert receiver.requests[0].body == body and not receiver.requests[0].closed
                await rpc.rpc(5, "turn/steer", {"threadId": thread_id, "turnId": turn_id,
                    "input": [{"type": "text", "text": STEER}], "clientUserMessageId": STEER_ID})
                assert queue.pending_count() == 1
                assert queue._steering[0].content == STEER and queue._steering[0].user_message_id == STEER_ID
                if before_delta:
                    dispatch_delta.set()
                    await asyncio.wait_for(delta_processed.wait(), 20)
                    if instant_interrupt:
                        assert queue.pending_count() == 0
                    else:
                        assert queue.pending_count() == 1
                        assert queue._steering[0].user_message_id == STEER_ID
                        assert len(receiver.requests) == 1 and not receiver.requests[0].closed
                releases[0].set()
                await asyncio.wait_for(received[1].wait(), 20)
                assert queue.pending_count() == 0 and queue.turn_epoch == epoch
                assert json.dumps(receiver.requests[1].body["input"]).count(STEER) == 1
                assert rc.model_execution.model == MODEL_A and rc.active_model_execution.model == MODEL_A
                assert active.task is task and active.cancel_event is cancel and not cancel.is_set()
                assert active.turn_input_queue is queue and active.run_context is rc
                assert active.context_builder is context and active.sdk_session is sdk
                assert sdk.context_builder is context and sdk._active_run_context is rc
                assert session.context_builder is context and len(sessions) == 1
                assert receiver.requests[0].body == body and receiver.requests[1].body["model"] == MODEL_A
                assert service.repository.get_conversation(thread_id).model_selection == selection
                releases[1].set()
                completed = await rpc.wait_for_notification("turn/completed", after_index=mark,
                    predicate=lambda x: x["params"]["turn"]["id"] == turn_id, timeout=20)
                assert completed["params"]["turn"]["status"] == "completed"
                await asyncio.wait_for(asyncio.shield(task), 20)
                saved = service.repository.get_conversation(thread_id)
                assert saved.model_selection == selection and saved.context_snapshot.get("app_server_settings") == defaults
                next_mark = len(rpc.transport.all_messages)
                begun_next = await rpc.rpc(6, "turn/start", {"threadId": thread_id,
                    "input": [{"type": "text", "text": "Inspect the unchanged future selection"}]})
                next_id = begun_next["turn"]["id"]
                assert next_id != turn_id
                next_completed = await rpc.wait_for_notification("turn/completed", after_index=next_mark,
                    predicate=lambda x: x["params"]["turn"]["id"] == next_id, timeout=20)
                assert next_completed["params"]["turn"]["status"] == "completed"
                assert len(receiver.requests) == 3 and [x.body["model"] for x in receiver.requests] == [MODEL_A] * 3
                assert len(sessions) == 2 and sessions[0] is session
                assert hashlib.sha256(settings_path.read_bytes()).hexdigest() == settings_hash
                receipt.update({"candidateRuntimeObserved": True, "actualOutcome": deepcopy(response),
                    "actualModels": [x.body["model"] for x in receiver.requests], "sameHeldTaskQueueEpochSDKAndContext": True,
                    "heldFirstBodyUnchanged": True, "futureSelectionUnchanged": True, "settingsFileUnchanged": True,
                    "requests": [deepcopy(x.body) for x in receiver.requests]})
            finally:
                dispatch_delta.set()
                for release in releases:
                    release.set()
                await rpc.close()
                await service.shutdown()
                assert rpc._task.done() and all(adapter._closed for adapter in adapters)
                assert all(owner.closed for owner in sessions)
                receipt["rpcSDKAndAdaptersClosed"] = True
        assert all(x.closed for x in receiver.requests)
        receipt["httpFixtureAndRequestsClosed"] = True
    finally:
        (tmp_path / "model-admission-three-request-receipt.json").write_text(json.dumps(receipt, ensure_ascii=False, indent=2) + "\n")


@pytest.mark.asyncio
@pytest.mark.parametrize("model,target,rejected", [
    ("gpt-5.5", "gpt-5.5", None),
    ("gpt-5.5", "gpt-5.4", "destination"),
    ("gpt-5.4", "gpt-5.5", "active"),
])
async def test_toml_provider_turn_update_uses_catalog_origin(tmp_path, monkeypatch, model, target, rejected):
    """37103d7f session/step_activation.rs::check_legacy_model_safety, lines 97–102."""
    _isolate_settings_env(monkeypatch, tmp_path)
    codex_home = tmp_path / "codex-home"
    codex_home.mkdir()
    monkeypatch.setenv("CODEX_HOME", str(codex_home))
    monkeypatch.setenv("OPENAI_API_KEY", "")
    monkeypatch.setenv("CUSTOM_API_KEY", "")
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    received, release = asyncio.Event(), asyncio.Event()

    async def respond(request, reader, writer):
        assert request.method == "POST" and request.path == "/v1/responses"
        assert request.body["model"] == model
        received.set()
        await send_sse(writer, classifier_events(request.index, encrypted=False), gate=release, reader=reader)

    async with http_endpoint(respond) as endpoint:
        (codex_home / "config.toml").write_text(
            f'model = "{model}"\nmodel_provider = "paired_local"\n'
            '[model_providers.paired_local]\nname = "Paired local"\n'
            f'base_url = "{endpoint.url}/v1"\nwire_api = "responses"\n'
            'requires_openai_auth = false\nsupports_websockets = false\n'
            '[features]\nstep_model_switching = true\nhooks = false\nmemories = false\n'
        )
        service = AppServerService(repository=ConversationRepository(tmp_path / "repository"), default_workspace=workspace)
        rpc = _RpcHarness(service)
        try:
            await rpc.init()
            started = await rpc.rpc(2, "thread/start", {"cwd": str(workspace), "modelProvider": "paired_local"})
            thread_id = started["thread"]["id"]
            begun = await rpc.rpc(3, "turn/start", {"threadId": thread_id,
                "input": [{"type": "text", "text": "Hold this request during a settings update."}]})
            turn_id = begun["turn"]["id"]
            await asyncio.wait_for(received.wait(), 20)
            context = service._active_turns[(thread_id, turn_id)].run_context
            issuing = context.active_model_execution
            assert issuing.model_info.origin is (ModelOrigin.SYNTHETIC if rejected == "active" else ModelOrigin.BUNDLED)
            response = await rpc.rpc_raw(4, "turn/settings/update", {
                "threadId": thread_id, "turnId": turn_id, "model": target})
            if rejected:
                assert response["error"]["code"] == INVALID_REQUEST
                assert response["error"]["message"] == f"the {rejected} model has only fallback metadata"
                assert context.model_execution is issuing
            else:
                assert response.get("result") == {"status": "applied"}, response
                assert context.model_execution.model_info.origin is ModelOrigin.BUNDLED
            assert context.active_model_execution is issuing
            assert len(endpoint.requests) == 1 and not endpoint.requests[0].closed
            release.set()
            completed = await rpc.wait_for_notification("turn/completed",
                predicate=lambda event: event["params"]["turn"]["id"] == turn_id, timeout=20)
            assert completed["params"]["turn"]["status"] == "completed"
        finally:
            release.set()
            await rpc.close()
            await service.shutdown()


@asynccontextmanager
async def _native_thread_endpoint(tmp_path, monkeypatch, model, defaults, *, fast_mode=True):
    _isolate_settings_env(monkeypatch, tmp_path)
    home = tmp_path / "codex-home"
    home.mkdir()
    monkeypatch.setenv("CODEX_HOME", str(home))
    monkeypatch.setenv("OPENAI_API_KEY", "")
    monkeypatch.setenv("CUSTOM_API_KEY", "")
    workspace = tmp_path / "workspace"
    workspace.mkdir()

    async def respond(request, reader, writer):
        assert request.method == "POST" and request.path == "/v1/responses"
        assert request.body["model"] == model
        await send_sse(writer, classifier_events(request.index, encrypted=False), reader=reader)

    async with http_endpoint(respond) as endpoint:
        (home / "config.toml").write_text(
            f'model = "{model}"\nmodel_provider = "paired_local"\n{defaults}'
            '[model_providers.paired_local]\nname = "Paired local"\n'
            f'base_url = "{endpoint.url}/v1"\nwire_api = "responses"\n'
            'requires_openai_auth = false\nsupports_websockets = false\n'
            '[features]\nhooks = false\nmemories = false\n'
            f'fast_mode = {str(fast_mode).lower()}\n'
        )
        yield workspace, endpoint
    assert all(request.closed for request in endpoint.requests)


@pytest.mark.asyncio
@pytest.mark.parametrize("model,defaults,initial,ultra", [
    ("gpt-5.4", "", {"summary": "auto"}, "medium"),
    ("paired-unknown-model", "", {"summary": "auto"}, "medium"),
    ("gpt-5.5", "", {"effort": "medium"}, "xhigh"),
    ("gpt-6.1-sol", "", {"effort": "low"}, "xhigh"),
    ("gpt-5.4", 'model_reasoning_effort = "high"\nmodel_reasoning_summary = "detailed"\n',
        {"effort": "high", "summary": "detailed"}, "medium"),
])
async def test_native_responses_reasoning_across_turns_resume_and_compaction(
    tmp_path, monkeypatch, model, defaults, initial, ultra,
):
    """37103d7f core/client.rs::build_reasoning and openai_models/reasoning_effort.rs."""
    context = {"context": "all_turns"} if model == "gpt-6.1-sol" else {}
    low = {"effort": "low", "summary": "concise"}
    before = [
        ({}, initial),
        ({"summary": "none"}, {k: v for k, v in initial.items() if k != "summary"}),
        ({"effort": "none", "summary": "auto"}, {"effort": "none", "summary": "auto"}),
        ({"effort": "persistent"}, {"effort": "disabled", "summary": "auto"}),
        ({"effort": "Provider-Specific"}, {"effort": "Provider-Specific", "summary": "auto"}),
        ({"effort": "ultra"}, {"effort": ultra, "summary": "auto"}),
        (low, low),
    ]
    after = [({}, low), (None, low), ({"effort": "max", "summary": "none"}, {"effort": "max"})]
    tid = None
    async with _native_thread_endpoint(tmp_path, monkeypatch, model, defaults) as (workspace, endpoint):
        for cold, cases in ((False, before), (True, after)):
            service = AppServerService(repository=ConversationRepository(tmp_path / "repository"), default_workspace=workspace)
            rpc = _RpcHarness(service)
            try:
                await rpc.init()
                started = await rpc.rpc(2, "thread/resume" if cold else "thread/start",
                    {"threadId": tid} if cold else {"cwd": str(workspace), "modelProvider": "paired_local"})
                assert started["reasoningEffort"] == ("low" if cold else "high" if defaults else None)
                tid = started["thread"]["id"]
                for index, (settings, expected) in enumerate(cases, 3):
                    mark = len(rpc.transport.all_messages)
                    request_count = len(endpoint.requests)
                    if settings is None:
                        await rpc.rpc(index, "thread/compact/start", {"threadId": tid})
                    else:
                        await rpc.rpc(index, "turn/start", {"threadId": tid,
                            "input": [{"type": "text", "text": f"Question {index}"}], **settings})
                    terminal = await rpc.wait_for_notification("turn/completed", after_index=mark, timeout=20)
                    assert terminal["params"]["turn"]["status"] == "completed", terminal
                    assert len(endpoint.requests) == request_count + 1
                    assert endpoint.requests[-1].body["reasoning"] == {**context, **expected}
                    if settings and "effort" in settings:
                        event = await rpc.wait_for_notification("thread/settings/updated", after_index=mark)
                        assert event["params"]["threadSettings"]["effort"] == settings["effort"]
            finally:
                await rpc.close()
                await service.shutdown()


@pytest.mark.asyncio
@pytest.mark.parametrize("model,enabled,start,initial,priority", [
    ("gpt-5.5", True, {}, "priority", "priority"),
    ("gpt-5.5", True, {"serviceTier": None}, "default", "priority"),
    ("gpt-5.4", True, {"serviceTier": "fast"}, None, None),
    ("gpt-5.5", False, {"serviceTier": "priority"}, None, None),
])
async def test_native_thread_tiers_and_start_only_overrides(tmp_path, monkeypatch, model, enabled, start, initial, priority):
    """37103d7f step_settings.rs:269–278, turn_context.rs:1271–1274, client.rs:1278–1288."""
    before = [
        ({}, initial if initial != "default" else None),
        ({"serviceTier": "fast"}, priority),
        ({"serviceTier": "priority"}, priority),
        ({"serviceTierForTurn": None}, priority),
        ({"serviceTierForTurn": "default"}, None),
        ({"serviceTierForTurn": "flex"}, "flex"),
        ({}, priority),
        ({"serviceTier": "X-Service-Tier"}, None),
        ({"serviceTier": None}, None),
        ({"serviceTier": "flex"}, "flex"),
        ({"serviceTierForTurn": "fast"}, None),
        ({"serviceTier": "priority", "serviceTierForTurn": "flex"}, "flex"),
    ]
    after = [({}, priority), (None, priority), ({}, priority)]
    tid = None
    async with _native_thread_endpoint(tmp_path, monkeypatch, model, 'service_tier = "fast"\n',
            fast_mode=enabled) as (workspace, endpoint):
        for cold, cases in ((False, before), (True, after)):
            service = AppServerService(repository=ConversationRepository(tmp_path / "repository"), default_workspace=workspace)
            rpc = _RpcHarness(service)
            try:
                await rpc.init()
                opened = await rpc.rpc(2, "thread/resume" if cold else "thread/start",
                    {"threadId": tid} if cold else {"cwd": str(workspace), **start})
                assert opened["serviceTier"] == (priority if cold else initial)
                tid = opened["thread"]["id"]
                for index, (settings, expected) in enumerate(cases, 3):
                    mark = len(rpc.transport.all_messages)
                    count = len(endpoint.requests)
                    if settings is None:
                        await rpc.rpc(index, "thread/compact/start", {"threadId": tid})
                    else:
                        await rpc.rpc(index, "turn/start", {"threadId": tid,
                            "input": [{"type": "text", "text": f"Question {index}"}], **settings})
                    terminal = await rpc.wait_for_notification("turn/completed", after_index=mark, timeout=20)
                    assert terminal["params"]["turn"]["status"] == "completed", terminal
                    assert len(endpoint.requests) == count + 1
                    body = endpoint.requests[-1].body
                    assert (body["service_tier"] == expected if expected is not None else "service_tier" not in body)
                tiers = [event["params"]["threadSettings"]["serviceTier"] for event in rpc.transport.all_messages
                    if event.get("method") == "thread/settings/updated"]
                expected_tiers = ([] if initial == "priority" else ["priority"]) + ["X-Service-Tier", "default", "flex", "priority"]
                assert tiers == ([] if cold else expected_tiers)
                warnings = [event["params"] for event in rpc.transport.all_messages
                    if event.get("method") == "warning" and "Configured service tier" in event["params"]["message"]]
                assert warnings == ([{"threadId": tid, "message":
                    f"Configured service tier `priority` is not advertised as supported for model `{model}` and will be omitted from requests."}]
                    if enabled and priority is None else [])
            finally:
                await rpc.close()
                await service.shutdown()


@pytest.mark.asyncio
@pytest.mark.parametrize("defaults,configured", [("", None), ('service_tier = "fast"\n', "priority")])
async def test_native_fork_resolves_configured_tier_without_inheriting_parent_selection(
    tmp_path, monkeypatch, defaults, configured,
):
    """37103d7f thread_processor.rs:5646–5678 resolves new config for ordinary forks."""
    async with _native_thread_endpoint(tmp_path, monkeypatch, "gpt-5.5", defaults) as (workspace, endpoint):
        service = AppServerService(repository=ConversationRepository(tmp_path / "repository"), default_workspace=workspace)
        rpc = _RpcHarness(service)
        try:
            await rpc.init()
            parent = await rpc.rpc(2, "thread/start", {"cwd": str(workspace), "serviceTier": "flex"})
            tid = parent["thread"]["id"]
            for index, (patch, selected) in enumerate([
                (None, "flex"), ({}, configured), ({"serviceTier": "fast"}, "priority"),
                ({"serviceTier": None, "config": {"service_tier": "fast"}}, "default"),
                ({"config": {"service_tier": "flex"}}, "flex"), (None, "flex"),
            ], 3):
                opened = parent if patch is None else await rpc.rpc(index * 2, "thread/fork", {"threadId": tid, **patch})
                assert opened["serviceTier"] == selected
                mark = len(rpc.transport.all_messages)
                await rpc.rpc(index * 2 + 1, "turn/start", {"threadId": opened["thread"]["id"],
                    "input": [{"type": "text", "text": f"Question {index}"}]})
                terminal = await rpc.wait_for_notification("turn/completed", after_index=mark, timeout=20)
                assert terminal["params"]["turn"]["status"] == "completed", terminal
                assert len(endpoint.requests) == index - 2
                body = endpoint.requests[-1].body
                assert ("service_tier" not in body if selected in (None, "default") else body["service_tier"] == selected)
        finally:
            await rpc.close()
            await service.shutdown()
