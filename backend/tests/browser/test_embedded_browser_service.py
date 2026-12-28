"""Frozen browser admission, native/legacy approvals and original cleanup owners."""
from __future__ import annotations

import asyncio
from dataclasses import replace

import httpx
import pytest

import backend.tools.browser_approval as approval
from backend.agent.final_tool_request import canonical_tool_request_digest
from backend.tests.support.embedded_browser_fixture import COMMAND, ORIGIN, OwnedBrowser, final_context
from backend.tools.browser_execution import EmbeddedBrowserExecution


async def admitted(case, arguments=COMMAND, *, owns_arguments=False, context=None):
    context = context or case.context
    capture = await case.service.capture(context, arguments)
    return case.service.admit(capture, context.final_tool_request, context,
        prepared_tool=case.prepared, owns_arguments=owns_arguments)


@pytest.mark.asyncio
async def test_capture_freezes_nested_site_tool_input_before_its_first_await(monkeypatch, tmp_path):
    case = OwnedBrowser(monkeypatch, tmp_path)
    arguments = {"action": "webmcp_invoke_tool", "target_id": "original-page", "registration_id": "original-tool",
        "input": {"rows": [{"name": "original"}]}}
    case.capture_release.clear()
    task = asyncio.create_task(case.service.capture(case.context, arguments))
    try:
        await asyncio.wait_for(case.capture_entered.wait(), 1)
        arguments["input"]["rows"][0]["name"] = "changed after capture started"
        case.capture_release.set()
        captured = await asyncio.wait_for(task, 1)
        frozen = captured.argument_values()
        assert frozen["input"] == {"rows": [{"name": "original"}]}
        assert captured.captured_command()["command"]["input"] == frozen["input"]
        assert captured.arguments_digest == canonical_tool_request_digest("browser_control", frozen)
        assert case.calls[0][1]["input"] == frozen["input"]
    finally:
        case.capture_release.set()
        await asyncio.gather(task, return_exceptions=True)
        await case.close()


@pytest.mark.parametrize("changed", ["prepared", "final", "call", "window", "token", "conversation", "turn", "execution"])
@pytest.mark.asyncio
async def test_admission_rejects_changes_to_the_original_prepared_call_or_window(monkeypatch, tmp_path, changed):
    case = OwnedBrowser(monkeypatch, tmp_path)
    try:
        captured = await case.service.capture(case.context, COMMAND)
        context, prepared, final = case.context, case.prepared, case.context.final_tool_request
        if changed == "prepared":
            prepared = object()
        elif changed == "final":
            final = replace(final)
        elif changed == "call":
            context = replace(context, tool_call_id="another-call")
        elif changed == "window":
            context = replace(context, metadata={"window_instance_id": "another-window"})
        elif changed == "token":
            context = replace(context, window_binding_token="another-binding")
        elif changed == "conversation":
            context = replace(context, conversation_id="another-conversation")
        elif changed == "turn":
            context = replace(context, turn_id="another-turn")
        else:
            context.run_context.browser_execution = EmbeddedBrowserExecution(context.turn_id)
        with pytest.raises(ValueError, match="original"):
            case.service.admit(captured, final, context, prepared_tool=prepared, owns_arguments=False)
        assert [path for path, _ in case.calls] == ["/v1/capture"]
    finally:
        await case.close()


@pytest.mark.asyncio
async def test_legacy_admission_requires_its_frozen_arguments_but_cua_keeps_its_actual_js_parent(monkeypatch, tmp_path):
    case = OwnedBrowser(monkeypatch, tmp_path)
    try:
        capture = await case.service.capture(case.context, COMMAND)
        with pytest.raises(ValueError, match="arguments changed"):
            case.service.admit(capture, case.context.final_tool_request, case.context,
                prepared_tool=case.prepared, owns_arguments=True)
        accepted = case.service.admit(capture, case.context.final_tool_request, case.context,
            prepared_tool=case.prepared, owns_arguments=False)
        assert accepted.final_request is case.context.final_tool_request
        assert not accepted.owns_arguments
        assert accepted.captured.argument_values() == COMMAND
        assert case.service.operation_records[0]["parent_call_id"] == "original-cua-call"
    finally:
        await case.close()


@pytest.mark.asyncio
async def test_hard_page_denial_never_runs_a_permission_prompt_or_command(monkeypatch, tmp_path):
    case = OwnedBrowser(monkeypatch, tmp_path)
    case.decision, case.subjects = "deny", (ORIGIN,)
    try:
        result = await case.service.execute(await admitted(case))
        assert not result["ok"] and result["status"] == "blocked"
        assert not case.events and not case.commands
        assert [path for path, _ in case.calls] == ["/v1/capture"]
    finally:
        await case.close()


@pytest.mark.asyncio
async def test_legacy_initial_and_dynamic_approvals_keep_the_existing_callback_signature(monkeypatch, tmp_path):
    case = OwnedBrowser(monkeypatch, tmp_path)
    case.subjects, case.dynamic_subject = (ORIGIN,), ORIGIN
    case.prepared, case.context = final_context(case.context, COMMAND, prepared=case.prepared, name="browser_control")
    requests = []

    async def original_callback(context, subject, command, *, request_id=None):
        assert context.final_tool_request is case.context.final_tool_request
        assert subject == ORIGIN and command == COMMAND
        requests.append(request_id)
        return True

    async def unexpected_cua(*_args, **_kwargs):
        raise AssertionError("Legacy Browser must retain its original permission callback")

    monkeypatch.setattr(approval, "approve_browser_permission", original_callback)
    monkeypatch.setattr(approval, "approve_cua_browser_permission", unexpected_cua)
    try:
        result = await case.service.execute(await admitted(case, owns_arguments=True))
        assert result["ok"] and result["value"] == "original operation resumed"
        assert requests == [None, "browser_permission_original-redirect"]
        assert [path for path, _ in case.calls] == ["/v1/capture", "/v1/command", "/v1/operation"]
    finally:
        await case.close()


@pytest.mark.parametrize("cua", [False, True])
@pytest.mark.asyncio
async def test_real_permission_digest_keeps_legacy_identity_and_binds_only_cua_actions(monkeypatch, tmp_path, cua):
    case = OwnedBrowser(monkeypatch, tmp_path)
    case.subjects = (ORIGIN,)
    # A legacy owner can have an arbitrary displayed tool name; admission,
    # rather than that name, determines the original permission contract.
    if not cua:
        case.prepared, case.context = final_context(case.context, COMMAND, prepared=case.prepared, name="aliased-browser")
    try:
        request = await admitted(case, owns_arguments=not cua)
        assert (await case.service.execute(request))["ok"]
        event = next(data for kind, data in case.events if kind == "approval_request")
        inputs = {"request_id": event["request_id"], "original_request_digest": case.context.final_tool_request.digest,
            "subject": ORIGIN, "tool_params": {"origin": ORIGIN["origin"]}}
        if cua:
            inputs["action_digest"] = request.action_digest
        assert event["request_digest"] == canonical_tool_request_digest("browser-use.permission", inputs)
        expected_owner = "mcp__cua_repl__js" if cua else "browser_control"
        assert event["tool_name"] == event["source_tool"] == expected_owner
        assert case.context.cleanup_receipts == {}
        assert not case.context.run_context.elicitations.paused
    finally:
        await case.close()


@pytest.mark.asyncio
async def test_two_operations_preserve_distinct_receipts_until_both_real_observers_finish(monkeypatch, tmp_path):
    case = OwnedBrowser(monkeypatch, tmp_path)
    case.pending_commands = True
    try:
        first = await case.service.execute(await admitted(case))
        second = await case.service.execute(await admitted(case, {**COMMAND, "target_id": "second-page"}))
        ids = [await asyncio.wait_for(case.wait_entered.get(), 1) for _ in range(2)]
        execution = case.context.run_context.browser_execution
        aggregate = execution.receipt_for_call(case.context.tool_call_id)
        assert len(set(ids)) == 2 and aggregate["pending"] == 2 and not aggregate["completed"]
        assert {receipt["resource_id"] for receipt in aggregate["resources"]} == set(ids)
        case.operation_releases[ids[0]].set()
        first_tasks = tuple(execution._cleanup_tasks[ids[0]])
        await asyncio.wait_for(asyncio.gather(*first_tasks), 1)
        assert aggregate["pending"] == 1 and not aggregate["completed"] and not aggregate["retry_safe"]
        assert not case.context.cleanup_receipts[case.context.tool_call_id]["completed"]
        case.operation_releases[ids[1]].set()
        await asyncio.wait_for(asyncio.gather(*tuple(case.context.pending_cleanup_tasks)), 1)
        assert aggregate["completed"] and aggregate["pending"] == 0 and not aggregate["retry_safe"]
        assert all(result["cleanup_receipt"]["completed"] for result in (first, second))
        assert case.context.cleanup_receipts[case.context.tool_call_id]["resource_cleanup"] is aggregate
        await execution.finish_after(())
        assert len(case.releases) == 1
        assert case.releases[0]["agent_control_id"] == execution.control_id
    finally:
        await case.close()


@pytest.mark.parametrize("failure", ["observer", "completed_consumer"])
@pytest.mark.asyncio
async def test_turn_release_keeps_real_observer_or_completed_consumer_failure(monkeypatch, tmp_path, failure):
    case = OwnedBrowser(monkeypatch, tmp_path)
    consumers = ()
    try:
        if failure == "observer":
            case.pending_commands = True
            case.observation_error = httpx.ConnectError("Original observer disconnected")
            result = await case.service.execute(await admitted(case))
            operation_id = await asyncio.wait_for(case.wait_entered.get(), 1)
            case.operation_releases[operation_id].set()
            await asyncio.wait_for(asyncio.gather(*tuple(case.context.pending_cleanup_tasks)), 1)
            assert result["cleanup_receipt"]["pending"] == 1
            assert result["cleanup_receipt"]["observation_error"] == str(case.observation_error)
        else:
            await case.service.execute(await admitted(case))
            async def failed_consumer():
                raise RuntimeError("Original CUA retirement failed")
            consumer = asyncio.create_task(failed_consumer())
            await asyncio.gather(consumer, return_exceptions=True)
            assert consumer.done()
            consumers = (consumer,)
        with pytest.raises(ExceptionGroup) as raised:
            await case.context.run_context.browser_execution.finish_after(consumers)
        text = repr(raised.value.exceptions)
        assert ("not confirmed" if failure == "observer" else "Original CUA retirement failed") in text
        assert not case.releases
    finally:
        await case.close()


@pytest.mark.asyncio
async def test_new_call_waits_for_old_operation_cleanup_without_blocking_same_call_operations(monkeypatch, tmp_path):
    case = OwnedBrowser(monkeypatch, tmp_path)
    case.pending_commands = True
    second_capture = None
    try:
        await case.service.execute(await admitted(case))
        operation_id = await asyncio.wait_for(case.wait_entered.get(), 1)
        # The existing call can continue to execute another actual action.
        await asyncio.wait_for(case.service.capture(case.context, {**COMMAND, "target_id": "same-call-page"}), 1)
        _, next_context = final_context(case.context, {"code": "next actual js"}, call_id="next-cua-call")
        count = len(case.calls)
        second_capture = asyncio.create_task(case.service.capture(next_context, COMMAND))
        await asyncio.sleep(0)
        assert not second_capture.done() and len(case.calls) == count
        case.operation_releases[operation_id].set()
        captured = await asyncio.wait_for(second_capture, 1)
        assert captured.execution is case.context.run_context.browser_execution
        assert len(case.calls) == count + 1 and case.calls[-1][0] == "/v1/capture"
    finally:
        await case.close()
        if second_capture is not None:
            await asyncio.gather(second_capture, return_exceptions=True)


@pytest.mark.asyncio
async def test_capture_only_request_keeps_the_prior_real_operation_as_turn_release_owner(monkeypatch, tmp_path):
    case = OwnedBrowser(monkeypatch, tmp_path)
    try:
        first = await admitted(case)
        assert (await case.service.execute(first))["ok"]
        case.decision = "deny"
        denied = await admitted(case, {**COMMAND, "target_id": "denied-page"})
        assert not (await case.service.execute(denied))["ok"]
        assert denied.captured.operation_id not in case.commands
        await case.context.run_context.browser_execution.finish_after(())
        assert len(case.releases) == 1
        assert case.releases[0]["operation_id"] == first.captured.operation_id
        assert case.releases[0]["operation_id"] != denied.captured.operation_id
        assert case.releases[0]["window_binding_token"] == "original-binding"
    finally:
        await case.close()
