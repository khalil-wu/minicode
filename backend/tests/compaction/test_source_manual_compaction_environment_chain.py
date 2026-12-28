"""Captured thread environments survive the actual manual HTTP compact operation.

Source: tasks/compact.rs::CompactTask::run, session/mod.rs::capture_step_context_inner,
session/world_state.rs and compact.rs::insert_initial_context_before_last_real_user_or_summary.
This checks environment ownership and real wire/history consumers. Full source
AuthManager/RemoteCompactionV2 and canonical initial-context installation are separate.
"""
from __future__ import annotations

import asyncio
import json
from copy import deepcopy
from dataclasses import replace
from types import SimpleNamespace

import pytest

import backend.tests.executor.test_executor_tool_admission as executor_fixtures
from backend.agent.context import ContextBuilder
from backend.agent.environment_selection import (
    TurnEnvironmentRequest,
    TurnEnvironmentSelection,
)
from backend.agent.run_context import RunContext
from backend.agent.state import AgentState
from backend.llm.base import StreamEventType
from backend.permissions.context import ToolExecutionContext
from backend.tests.compaction.test_manual_compaction_model_lifetime import (
    CompactEndpoint,
    assert_original_transcript_and_real_compactions,
    prepare,
)
from backend.ws.execution_context import ConversationExecutionRegistry
from backend.ws.handlers.conversation import (
    _capture_manual_compaction_model,
    handle_context_compact,
)

executor_host = executor_fixtures.executor_host


async def attach_manual_owner(host, monkeypatch, tmp_path, endpoint, *, empty=False):
    controller, target = tmp_path / "controller-project", tmp_path / "selected-project"
    for directory, text in ((controller, "CONTROLLER_OWNER_MUST_NOT_LEAK"),
            (target, "SELECTED_OWNER_AGENTS_BYTES")):
        directory.mkdir()
        (directory / ".git").mkdir()
        (directory / "AGENTS.md").write_text(text, encoding="utf-8")
    selections = () if empty else (TurnEnvironmentSelection.from_request(
        TurnEnvironmentRequest("local", target.as_uri(), (target.as_uri(),))),)
    await host.owner.update_selections(selections)
    captures = []
    original_capture = host.owner.snapshot

    async def capture():
        snapshot = await original_capture()
        captures.append(snapshot)
        return snapshot

    monkeypatch.setattr(host.owner, "snapshot", capture)
    session, adapters, before = await prepare(monkeypatch, controller, endpoint)
    # Default source settings include environment context and its time fields.
    session.config = replace(session.config,
        include_environment_context=True, include_environment_context_time=True)
    monkeypatch.setattr("backend.config.load_config", lambda **_kwargs: session.config)
    registry = ConversationExecutionRegistry()
    runtime = registry.thread_runtime(session.conversation_repo.store_instance_id(), before.id)
    runtime.thread_environments = host.owner
    foreign = registry.thread_runtime("foreign-store", before.id)
    session.ws_manager = SimpleNamespace(execution_contexts=registry)
    monkeypatch.setattr("backend.agent.prompting.build_static_environment_info",
        lambda *_: pytest.fail("A captured manual operation must not discover controller OS or shell"))
    return SimpleNamespace(session=session, adapters=adapters, before=before, runtime=runtime,
        foreign=foreign, controller=controller, target=target, captures=captures)


def assert_closed_captures(captures):
    assert captures
    assert all(snapshot._resources.close_task is not None and snapshot._resources.close_task.done()
        for snapshot in captures)


def environment_text(body):
    return [part["text"] for item in body["input"] if item.get("type") == "message"
        for part in item["content"] if "<environment_context>" in part.get("text", "")]


@pytest.mark.asyncio
@pytest.mark.parametrize("executor_host", ["local"], indirect=True)
async def test_manual_selected_owner_repeated_http_compact_and_cold_provider_request(
    executor_host, monkeypatch, tmp_path,
):
    host = executor_host
    with CompactEndpoint() as endpoint:
        current = await attach_manual_owner(host, monkeypatch, tmp_path, endpoint)
        session = current.session
        await handle_context_compact(session, {"conversation_id": current.before.id})
        session.conversation_repo.update_model_selection(current.before.id, provider="openai", model="beta")
        await handle_context_compact(session, {"conversation_id": current.before.id})
        assert [body["model"] for _, body in endpoint.requests] == ["alpha", "beta"]
        assert len(current.captures) == 2
        assert_closed_captures(current.captures)
        assert not host.owner.closed and current.foreign.thread_environments is None
        wire = json.dumps(endpoint.requests)
        assert "SELECTED_OWNER_AGENTS_BYTES" in wire and "CONTROLLER_OWNER_MUST_NOT_LEAK" not in wire
        assert "## Environment" not in wire and "<environments_instructions>" not in wire
        second_environment = environment_text(endpoint.requests[1][1])
        assert len(second_environment) == 1
        assert f"<cwd>{current.target}</cwd>" in second_environment[0]
        assert "<shell>" in second_environment[0] and "<current_date>" in second_environment[0]
        assert "<timezone>" in second_environment[0] and "<filesystem>" in second_environment[0]
        assert str(current.controller) not in second_environment[0]
        assert endpoint.requests[1][1]["input"][-1] == {
            "type": "compaction", "encrypted_content": "retained-provider-window"}
        after = session.conversation_repo.get_conversation(current.before.id)
        assert_original_transcript_and_real_compactions(after, current.before, count=2)
        snapshot_path = tmp_path / "cold-snapshot.json"
        snapshot_path.write_text(json.dumps(after.context_snapshot), encoding="utf-8")
        execution, workspace, _ = _capture_manual_compaction_model(session, after, after.id)
        cold = ContextBuilder(llm=execution.llm, agent_settings=execution.config.agent,
            conversation_id=after.id, workspace_root=workspace)
        cold.load_snapshot(json.loads(snapshot_path.read_text(encoding="utf-8")))
        assert cold.export_snapshot()["history"] == after.context_snapshot["history"]
        execution = cold.bind_context_window_model(execution, startup=True)
        run_context = RunContext(context_builder=cold, thread_environments=host.owner,
            model_execution=execution, active_model_execution=execution)
        context = ToolExecutionContext(permission=session.permission_context, session_id=session.session_id,
            conversation_id=after.id, workspace_root=workspace, llm=execution.llm, run_context=run_context)
        try:
            await run_context.capture_turn_environments()
            cold.bind_tool_context(context)
            state = AgentState(user_message="Continue after cold restore", conversation_id=after.id,
                workspace_root=workspace)
            await cold.start_turn(state.user_message, state)
            messages = await cold.build(state)
            events = [event async for event in execution.llm.stream_chat(messages, [])]
            assert any(event.type == StreamEventType.DONE for event in events)
            assert not any(event.type == StreamEventType.ERROR for event in events)
            assert endpoint.requests[-1][0] == "/v1/responses"
            followup = json.dumps(endpoint.requests[-1][1])
            assert "Continue after cold restore" in followup
            assert "SELECTED_OWNER_AGENTS_BYTES" in followup and "CONTROLLER_OWNER_MUST_NOT_LEAK" not in followup
            assert any(f"<cwd>{current.target}</cwd>" in text for text in environment_text(endpoint.requests[-1][1]))
            assert "retained-provider-window" in followup
        finally:
            await run_context.close_environment_snapshots()
            await execution.llm.aclose()
        assert len(current.captures) == 3
        assert_closed_captures(current.captures)


@pytest.mark.asyncio
@pytest.mark.parametrize("executor_host", ["local"], indirect=True)
@pytest.mark.parametrize("failure", ["provider", "cancel"])
async def test_failed_or_cancelled_manual_operation_closes_snapshot_and_preserves_history(
    executor_host, monkeypatch, tmp_path, failure,
):
    with CompactEndpoint() as endpoint:
        current = await attach_manual_owner(executor_host, monkeypatch, tmp_path, endpoint)
        session = current.session
        live = deepcopy(session.context_builder.export_snapshot())
        if failure == "provider":
            endpoint.status = 400
            await handle_context_compact(session, {"conversation_id": current.before.id})
        else:
            endpoint.hold = True
            waiter = asyncio.create_task(handle_context_compact(session, {"conversation_id": current.before.id}))
            assert await asyncio.to_thread(endpoint.entered.wait, 10)
            operation = next(iter(session.cleanup_tasks))
            operation.cancel()
            with pytest.raises(asyncio.CancelledError):
                await waiter
            endpoint.release.set()
        assert_closed_captures(current.captures)
        assert not executor_host.owner.closed
        saved = session.conversation_repo.get_conversation(current.before.id)
        assert saved.context_snapshot == current.before.context_snapshot
        assert saved.transcript == current.before.transcript
        assert session.context_builder.export_snapshot() == live
        assert all(adapter._closed for adapter in current.adapters)


@pytest.mark.asyncio
@pytest.mark.parametrize("executor_host", ["local"], indirect=True)
async def test_cancelled_waiter_keeps_the_captured_original_environment_until_real_commit(
    executor_host, monkeypatch, tmp_path,
):
    with CompactEndpoint() as endpoint:
        current = await attach_manual_owner(executor_host, monkeypatch, tmp_path, endpoint)
        endpoint.hold = True
        waiter = asyncio.create_task(handle_context_compact(current.session, {"conversation_id": current.before.id}))
        assert await asyncio.to_thread(endpoint.entered.wait, 10)
        operation = next(iter(current.session.cleanup_tasks))
        captured = current.captures[0]
        assert captured.primary().selection.cwd == current.target.as_uri()
        waiter.cancel()
        with pytest.raises(asyncio.CancelledError):
            await waiter
        assert not operation.done() and captured._resources.close_task is None
        await executor_host.owner.update_selections((TurnEnvironmentSelection.from_request(
            TurnEnvironmentRequest("local", current.controller.as_uri(), (current.controller.as_uri(),))),))
        assert captured.primary().selection.cwd == current.target.as_uri()
        assert captured._resources.close_task is None
        endpoint.release.set()
        await operation
        await asyncio.gather(*current.session._llm_close_tasks)
        assert_closed_captures(current.captures)
        assert not executor_host.owner.closed
        saved = current.session.conversation_repo.get_conversation(current.before.id)
        assert saved.compaction_state == "compacted"
        assert_original_transcript_and_real_compactions(saved, current.before)
        assert "SELECTED_OWNER_AGENTS_BYTES" in json.dumps(endpoint.requests)
        assert "CONTROLLER_OWNER_MUST_NOT_LEAK" not in json.dumps(endpoint.requests)


@pytest.mark.asyncio
@pytest.mark.parametrize("executor_host", ["local"], indirect=True)
async def test_empty_attached_owner_has_no_controller_filesystem_or_shell_fallback(
    executor_host, monkeypatch, tmp_path,
):
    with CompactEndpoint() as endpoint:
        current = await attach_manual_owner(executor_host, monkeypatch, tmp_path, endpoint, empty=True)
        await handle_context_compact(current.session, {"conversation_id": current.before.id})
        await handle_context_compact(current.session, {"conversation_id": current.before.id})
        assert len(current.captures) == 2
        assert_closed_captures(current.captures)
        wire = json.dumps(endpoint.requests)
        assert "CONTROLLER_OWNER_MUST_NOT_LEAK" not in wire and "SELECTED_OWNER_AGENTS_BYTES" not in wire
        assert "<cwd>" not in wire and "<shell>" not in wire and "<filesystem>" not in wire
        assert "## Environment" not in wire and "<environments_instructions>" not in wire
        assert environment_text(endpoint.requests[1][1])
