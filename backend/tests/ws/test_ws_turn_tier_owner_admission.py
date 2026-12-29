"""Existing WS owner/manager/catalog consumer must retain independent future tier.

This exercises production WS admission consumers with the existing model fixture;
it does not claim a WS HTTP transport receipt or shared host tier acceptance.
"""
from __future__ import annotations

import asyncio
from copy import deepcopy
from dataclasses import replace
import json

import pytest

from backend.agent.model_activation import admit_model_activation
from backend.agent.run_context import RunContext
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.sandbox.policy import SandboxPolicy, PermissionProfile, FileSystemSandboxPolicy
from backend.tests.models.test_model_control_ownership import controls
from backend.tests.models.test_model_execution_ownership import setup
from backend.ws.handlers.model import handle_turn_settings_update


@pytest.mark.asyncio
@pytest.mark.parametrize("phase", ["success", "target_unavailable", "target_replaced", "target_ended"])
async def test_explicit_ws_turn_tier_never_persists_future_selection(tmp_path, monkeypatch, phase):
    fixture = setup(tmp_path, monkeypatch, None)
    host, repository = controls(fixture, tmp_path, monkeypatch)
    owner = fixture.owner
    get_model = host.catalog.get_model

    def owned_tier_definition(provider, model):
        definition = get_model(provider, model)
        return replace(definition, extra={**definition.extra, "service_tiers": [{"id": "fast"}]}) if definition is not None else None

    monkeypatch.setattr(host.catalog, "get_model", owned_tier_definition)
    owner.model_execution = replace(owner.model_execution, model_info=owned_tier_definition("custom", "model-a"))
    host._service_tier_override = "default"
    repository.update_model_selection("conv_model_control", service_tier="default")
    future = deepcopy(repository.get_conversation_summary("conv_model_control").model_selection)
    ready, finish, auth_entered, auth_release = (asyncio.Event() for _ in range(4))
    cancel = asyncio.Event()

    async def live_task():
        owner.model_owner_task = asyncio.current_task()
        owner.context_builder = fixture.builder
        context = ToolExecutionContext(permission=PermissionContext(), workspace_root=tmp_path, run_context=owner,
            sandbox_policy=SandboxPolicy(permission_profile=PermissionProfile.managed(FileSystemSandboxPolicy.restricted([]))))
        fixture.builder.bind_tool_context(context)
        admit_model_activation(owner, task=asyncio.current_task(), cancel_event=cancel,
            permission=context.permission, turn_id="target-turn")
        ready.set()
        await finish.wait()

    task = replacement = operation = None
    receipt = {"phase": phase, "candidateRuntimeObserved": False, "futureSelectionBefore": future,
        "httpTransportAcceptance": False}
    try:
        task = asyncio.create_task(live_task())
        host.run_manager.cleanup(conversation_id="conv_model_control", task=asyncio.current_task(), task_id="model-run",
            cancel_event=host.run_manager.cancel_events["conv_model_control"])
        host.run_manager.register(conversation_id="conv_model_control", task=task, task_id="original-tier-task",
            cancel_event=cancel, active_conversation_id="conv_model_control", run_context=owner)
        await asyncio.wait_for(ready.wait(), 5)
        original = owner.model_execution
        original_state = owner.model_activation
        if phase == "target_ended":
            # SessionRunManager keeps the registration until cleanup. A
            # completed owner can still reject a tier outside its catalog.
            finish.set()
            await task
            assert host.run_manager.running_task_for("conv_model_control") is task
            assert await handle_turn_settings_update(host, {
                "conversation_id": "conv_model_control", "turn_id": "target-turn", "service_tier": "unsupported"})
            host.emit_command_result.assert_not_awaited()
            error = host.send_event.await_args.args[0].data
            assert error["level"] == "error" and "not supported" in error["message"]
            result = await host.update_turn_model_settings("conv_model_control", "target-turn", service_tier="fast")
            assert result is False and owner.model_execution is original
            assert not fixture.created
        elif phase == "target_replaced":
            async def refresh(_):
                auth_entered.set()
                await auth_release.wait()

            monkeypatch.setattr(host.catalog, "refresh_provider_auth", refresh)
            operation = asyncio.create_task(host.update_turn_model_settings("conv_model_control", "target-turn", service_tier="fast"))
            await asyncio.wait_for(auth_entered.wait(), 5)
            finish.set()
            await task
            replacement_owner = RunContext(model_execution=original)
            replacement = asyncio.create_task(asyncio.Event().wait())
            host.run_manager.register(conversation_id="conv_model_control", task=replacement, task_id="replacement-tier-task",
                cancel_event=asyncio.Event(), active_conversation_id="conv_model_control", run_context=replacement_owner)
            auth_release.set()
            result = await operation
            assert result is False
            assert host.run_manager.context_for("conv_model_control") is replacement_owner
            assert replacement_owner.model_execution is original and not replacement.done()
        else:
            target = "missing-target" if phase == "target_unavailable" else "target-turn"
            result = await host.update_turn_model_settings("conv_model_control", target, service_tier="fast")
            assert result is (phase == "success")
            assert owner.model_activation is original_state and original_state.task is task
            assert not task.done() and not cancel.is_set()
            if phase == "success":
                assert owner.model_execution.config.model_request_policy.service_tier == "fast"
                assert owner.model_execution.model == original.model
            else:
                assert owner.model_execution is original
        assert repository.get_conversation_summary("conv_model_control").model_selection == future
        assert host._service_tier_override == "default"
        assert original.config.model_request_policy is None
        receipt.update({"candidateRuntimeObserved": True, "actualApplied": result,
            "futureSelectionAfter": deepcopy(repository.get_conversation_summary("conv_model_control").model_selection),
            "futureOverrideAfter": host._service_tier_override, "originalSnapshotRetained": True})
    finally:
        finish.set()
        auth_release.set()
        if task is not None:
            await asyncio.gather(task, return_exceptions=True)
        if operation is not None:
            if not operation.done():
                operation.cancel()
            await asyncio.gather(operation, return_exceptions=True)
        if replacement is not None:
            replacement.cancel()
            await asyncio.gather(replacement, return_exceptions=True)
        await host.run_manager.shutdown_notification_wakes()
        await fixture.session.aclose()
        await fixture.model.aclose()
        for adapter in fixture.created:
            await adapter.aclose()
        fixture.runtime.close(release_lease=True)
        receipt.update({
            "initialFixtureAdapterClosed": fixture.model.closed,
            "createdFixtureAdaptersClosed": all(adapter.closed for adapter in fixture.created),
            "agentSessionClosed": fixture.session.closed,
            "runtimeCloseDone": fixture.runtime._close_done,
            "notificationWakeIntakeClosed": host.run_manager._notification_wakes_closed,
            "notificationWakeTasksSettled": all(task.done() for task in host.run_manager._retired_notification_wake_tasks)
                and not host.run_manager._notification_wake_tasks,
            "originalTaskSettled": task is None or task.done(),
            "operationTaskSettled": operation is None or operation.done(),
            "replacementTaskSettled": replacement is None or replacement.done(),
        })
        (tmp_path / "ws-turn-tier-owner-receipt.json").write_text(json.dumps(receipt, ensure_ascii=False, indent=2) + "\n")
        if task is not None:
            task.result()
        assert all(receipt[key] for key in (
            "initialFixtureAdapterClosed", "createdFixtureAdaptersClosed", "agentSessionClosed", "runtimeCloseDone",
            "notificationWakeIntakeClosed", "notificationWakeTasksSettled", "originalTaskSettled",
            "operationTaskSettled", "replacementTaskSettled"))
