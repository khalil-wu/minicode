from __future__ import annotations

import pytest

from backend.agent.public_projection import project_public_subagent_run
from backend.agent.runtime import AgentRuntime
from backend.agent.runtime_records import _subagent_from_dict
from backend.services.subagent_service import build_subagent_status_event
from backend.ws.agent_runner import _ui_agent_state_for_event, _reset_ui_agent_state_snapshot, _reconcile_ui_agent_state_with_runtime
from backend.tools.agent_tools import TaskTool
from backend.conversations.public_projection import project_public_tool_call


def test_display_identity_survives_dispatch_status_and_session_replay_without_becoming_a_teammate(tmp_path):
    runtime = AgentRuntime(swarm_store_dir=tmp_path / "swarm", enable_lease_heartbeat=False)
    try:
        runtime.start_run(run_id="parent", conversation_id="conversation", session_id="session")
        record = runtime.start_subagent(subagent_id="ordinary", parent_run_id="parent", agent_type="explore",
            prompt_summary="Review parser", task_id="ordinary", resume_config={"task_name": "parser_review", "execution_started_at": 0})
        assert record.teammate_name == ""
        assert record.display_name == "parser_review"
        assert record.started_at > 0 and record.public_dict()["started_at"] == 0
        assert TaskTool._delegation_record(record)["started_at"] == 0
        execution_started_at = record.started_at + 25
        record = runtime.update_subagent_resume_config(record.subagent_id,
            {**record.resume_config, "execution_started_at": execution_started_at, "execution_workspace_root": str(tmp_path / "child-root")},
            agent_path=record.agent_path, mailbox_epoch=record.mailbox_epoch)
        receipt = project_public_tool_call({"id": "dispatch", "name": "task", "args": {},
            "delegations": [TaskTool._delegation_record(record)]})["delegations"][0]
        assert receipt["name"] == record.display_name
        assert receipt["agent_path"] == record.agent_path
        assert receipt["started_at"] == execution_started_at
        restored = _subagent_from_dict(record.to_dict())
        assert restored.display_name == record.display_name and restored.teammate_name == ""
        for status in ("running", "completed"):
            event = build_subagent_status_event(record.subagent_id, {**record.to_dict(), "status": status}, conversation_id="conversation")
            replay = _ui_agent_state_for_event({}, event.type, event.data)["subagents"][0]
            assert replay["displayName"] == receipt["name"]
            assert replay["agentPath"] == receipt["agent_path"]
            assert replay["startedAt"] == execution_started_at
            assert replay["acceptedAt"] == record.accepted_at
            assert replay["workspaceRoot"] == str(tmp_path / "child-root")
        record = runtime.complete_subagent(record.subagent_id, status="completed", agent_path=record.agent_path, mailbox_epoch=record.mailbox_epoch)
        event = build_subagent_status_event(record.subagent_id, record.to_dict(), conversation_id="conversation")
        replay = _ui_agent_state_for_event({}, event.type, event.data)["subagents"][0]
        assert replay["completedAt"] == record.completed_at
    finally:
        runtime.close(release_lease=True)


@pytest.mark.parametrize("evidence, expected", [
    ({"status": "running"}, 0),
    ({"status": "failed", "result_summary": "preflight failed"}, 0),
    ({"status": "cancelled"}, 0),
    ({"iteration": 1}, 123),
    ({"tool_count": 1}, 123),
    ({"status": "completed", "result_summary": "retained answer"}, 123),
])
def test_legacy_resources_are_not_start_evidence(evidence, expected):
    record = _subagent_from_dict({"subagent_id": "legacy", "started_at": 123, "accepted_at": 120, **evidence})
    projected = record.public_dict()
    assert projected["started_at"] == TaskTool._delegation_record(record)["started_at"] == expected
    assert project_public_subagent_run(projected)["started_at"] == expected


def test_legacy_child_directory_uses_its_retained_actual_worktree_without_borrowing_the_parent():
    record = _subagent_from_dict({"subagent_id": "legacy", "resume_config": {"worktree_path": "C:/fixture/worktrees/child", "cwd": "C:/fixture"}})
    assert record.workspace_root == record.public_dict()["workspace_root"] == "C:/fixture/worktrees/child"
    assert project_public_subagent_run({"resume_config": record.resume_config})["workspace_root"] == record.workspace_root
    record.resume_config["execution_workspace_root"] = ""
    assert record.workspace_root == record.public_dict()["workspace_root"] == ""


def test_relative_legacy_child_worktree_remains_unknown_instead_of_using_parent_cwd():
    record = _subagent_from_dict({"subagent_id": "legacy", "resume_config": {"worktree_path": "relative-child", "cwd": "C:/parent"}})
    assert record.workspace_root == record.public_dict()["workspace_root"] == ""
    assert project_public_subagent_run({"resume_config": record.resume_config})["workspace_root"] == ""


def test_new_parent_turn_keeps_durable_children_and_resets_only_turn_state(tmp_path):
    runtime = AgentRuntime(swarm_store_dir=tmp_path / "swarm", enable_lease_heartbeat=False)
    try:
        runtime.start_run(run_id="parent", conversation_id="owner-A", session_id="session")
        child = runtime.start_subagent(subagent_id="child", parent_run_id="parent", agent_type="explore")
        child = runtime.complete_subagent("child", status="completed", agent_path=child.agent_path, mailbox_epoch=child.mailbox_epoch)
        event = build_subagent_status_event("child", child.to_dict(), conversation_id="owner-A")
        ui = _ui_agent_state_for_event(None, event.type, event.data)
        ui.update(plan={"title": "Old turn"}, todos=[{"id": "old"}], agentProgress=[{"id": "old-progress"}])
        snapshot = {"history": ["model context"], "ui_agent_state": ui}
        reset = _reset_ui_agent_state_snapshot(snapshot)
        assert reset["history"] == snapshot["history"]
        assert reset["ui_agent_state"] == {"plan": None, "todos": [], "subagents": ui["subagents"], "agentProgress": []}
        assert snapshot["ui_agent_state"]["plan"] == {"title": "Old turn"}
        reconciled, _ = _reconcile_ui_agent_state_with_runtime(reset["ui_agent_state"], runtime=runtime, conversation_id="owner-A")
        assert reconciled["subagents"][0]["id"] == "child"
        assert reconciled["subagents"][0]["status"] == "done"
    finally:
        runtime.close(release_lease=True)


def test_restored_new_child_epoch_wins_over_previous_terminal_ui_and_old_delivery(tmp_path):
    runtime = AgentRuntime(swarm_store_dir=tmp_path / "swarm", enable_lease_heartbeat=False)
    try:
        runtime.start_run(run_id="parent", conversation_id="owner-A", session_id="session")
        first = runtime.start_subagent(subagent_id="child", parent_run_id="parent", agent_type="explore")
        first = runtime.complete_subagent("child", status="completed", agent_path=first.agent_path, mailbox_epoch=first.mailbox_epoch)
        previous_event = build_subagent_status_event("child", first.to_dict(), conversation_id="owner-A")
        previous = _ui_agent_state_for_event(None, previous_event.type, previous_event.data)
        previous["subagents"][0].update(resultAvailable=True, resultContent="Retained old result", durationMs=20,
                                        toolCallCount=3, terminationReason="success", transcriptMessages=[{"content": "Old thread turn"}])
        second = runtime.start_subagent(subagent_id="child", parent_run_id="parent", agent_type="explore")
        restored, changed = _reconcile_ui_agent_state_with_runtime(previous, runtime=runtime, conversation_id="owner-A")
        assert changed and restored["subagents"][0]["status"] == "running"
        assert restored["subagents"][0]["mailboxEpoch"] == second.mailbox_epoch
        assert restored["subagents"][0]["resultAvailable"] is False
        for field in ("resultContent", "resultError", "completedAt", "durationMs", "toolCallCount", "terminationReason"):
            assert restored["subagents"][0][field] is None
        assert restored["subagents"][0]["transcriptMessages"] == [{"content": "Old thread turn"}]
        assert _ui_agent_state_for_event(restored, previous_event.type, previous_event.data) == restored
        wrong_path = {**previous_event.data, "mailbox_epoch": second.mailbox_epoch, "agent_path": "/wrong-incarnation", "record": {}, "snapshot": {}}
        assert _ui_agent_state_for_event(restored, "subagent.done", wrong_path) == restored
        assert _ui_agent_state_for_event(restored, "subagent.done", {**wrong_path, "mailbox_epoch": second.mailbox_epoch + 1}) == restored
        second = runtime.complete_subagent("child", status="completed", agent_path=second.agent_path, mailbox_epoch=second.mailbox_epoch)
        current_event = build_subagent_status_event("child", second.to_dict(), conversation_id="owner-A")
        completed = _ui_agent_state_for_event(restored, current_event.type, current_event.data)
        assert completed["subagents"][0]["status"] == "done"
        assert completed["subagents"][0]["mailboxEpoch"] == second.mailbox_epoch
    finally:
        runtime.close(release_lease=True)


def test_legacy_record_reuses_resolved_resume_metadata_without_guessing_parent_selection():
    legacy = {
        "subagent_id": "child", "parent_run_id": "parent", "status": "completed",
        "resume_config": {"provider": "child-provider", "model": "child-model", "reasoning_effort": "high", "api_key": "never-public"},
    }
    record = _subagent_from_dict(legacy)
    projected = record.public_dict()
    assert (record.provider, record.model, record.reasoning_effort) == ("child-provider", "child-model", "high")
    assert projected["model"] == "child-model" and "resume_config" not in projected
    assert "never-public" not in str(projected)
    unknown = _subagent_from_dict({"subagent_id": "unknown"})
    assert (unknown.provider, unknown.model, unknown.reasoning_effort) == ("", "", "")
    cleared = project_public_subagent_run({**legacy, "model": "", "provider": "", "reasoning_effort": ""})
    assert (cleared["model"], cleared["provider"], cleared["reasoning_effort"]) == ("", "", "")


@pytest.mark.parametrize("spawn_version", ["v1", "v2"])
def test_execution_metadata_survives_persistence_live_refresh_status_and_new_incarnation(tmp_path, spawn_version):
    runtime = AgentRuntime(swarm_store_dir=tmp_path / "swarm")
    try:
        runtime.start_run(run_id="parent", conversation_id="conversation", session_id="session")
        record = runtime.start_subagent(
            subagent_id="child", parent_run_id="parent", agent_type="explore", session_id="session",
            provider="child-provider", model="child-model", reasoning_effort="medium",
            resume_config={"source_spawn_version": spawn_version},
        )
        fence = {"agent_path": record.agent_path, "mailbox_epoch": record.mailbox_epoch}
        runtime.update_subagent_lifecycle(
            "child", **fence, model="actual-next-model", provider="actual-next-provider", reasoning_effort="high",
        )
        stored = runtime._swarm_store.get_subagent("child")
        assert stored["model"] == stored["resume_config"]["model"] == "actual-next-model"
        assert stored["provider"] == stored["resume_config"]["provider"] == "actual-next-provider"
        assert stored["reasoning_effort"] == stored["resume_config"]["reasoning_effort"] == "high"
        loaded = runtime.load_persisted_subagent("child")
        assert loaded.model == "actual-next-model"
        assert loaded.public_dict()["source_spawn_version"] == spawn_version
        for status in ("running", "completed"):
            event = build_subagent_status_event("child", {**stored, "status": status}, conversation_id="conversation")
            assert event.data["model"] == "actual-next-model"
            assert event.data["snapshot"]["reasoning_effort"] == "high"
            state = _ui_agent_state_for_event({}, event.type, event.data)
            assert state["subagents"][0]["model"] == "actual-next-model"
            assert state["subagents"][0]["provider"] == "actual-next-provider"
            assert state["subagents"][0]["reasoningEffort"] == "high"
            assert state["subagents"][0]["sourceSpawnVersion"] == spawn_version
            reconciled, _ = _reconcile_ui_agent_state_with_runtime(state, runtime=runtime, conversation_id="conversation")
            assert reconciled["subagents"][0]["sourceSpawnVersion"] == spawn_version
        runtime.complete_subagent("child", status="completed", **fence)
        restarted = runtime.start_subagent(subagent_id="child", parent_run_id="parent", agent_type="explore")
        assert restarted.mailbox_epoch == record.mailbox_epoch + 1
        assert (restarted.model, restarted.provider, restarted.reasoning_effort) == ("", "", "")
    finally:
        runtime.close(release_lease=True)


@pytest.mark.asyncio
async def test_transcript_receipt_keeps_actual_child_execution_metadata_after_memory_eviction(tmp_path, monkeypatch):
    from backend.tests.ws.test_ws_subagent_ownership import Session
    from backend.ws.handlers.subagent import handle_subagent_transcript

    runtime = AgentRuntime(swarm_store_dir=tmp_path / "swarm")
    monkeypatch.setattr("backend.agent.runtime.default_runtime", lambda: runtime)
    try:
        runtime.start_run(run_id="parent", conversation_id="conversation-1", session_id="session-1")
        child = runtime.start_subagent(
            subagent_id="child", parent_run_id="parent", agent_type="review", session_id="session-1",
            model="actual-child-model", provider="actual-child-provider", reasoning_effort="high",
        )
        runtime.execution_journal(child.subagent_id).append("user_prompt", {"content": "Inspect the fixture"})
        runtime._subagents.clear()
        session = Session(tmp_path)
        await handle_subagent_transcript(session, {"subagent_id": "child"})
        data = session.results[-1]["data"]
        assert (data["model"], data["provider"], data["reasoning_effort"]) == ("actual-child-model", "actual-child-provider", "high")
        assert data["agent_path"] == child.agent_path and data["mailbox_epoch"] == child.mailbox_epoch
        assert data["messages"][0]["content"] == "Inspect the fixture"
        assert runtime.get_subagent("child") is None
    finally:
        runtime.close(release_lease=True)


def test_thread_recency_advances_at_turn_or_message_start_without_reusing_completion(tmp_path):
    runtime = AgentRuntime(swarm_store_dir=tmp_path / "swarm", enable_lease_heartbeat=False)
    try:
        runtime.start_run(run_id="parent", conversation_id="owner")
        child = runtime.start_subagent(subagent_id="child", parent_run_id="parent", agent_type="explore")
        fence = {"agent_path": child.agent_path, "mailbox_epoch": child.mailbox_epoch}
        turn_start = child.accepted_at + 10
        message_start = turn_start + 20
        child = runtime.update_subagent_lifecycle("child", **fence, recency_at=turn_start)
        child = runtime.update_subagent_lifecycle("child", **fence, last_assistant_message_at=message_start)
        runtime.update_subagent_lifecycle("child", **fence, last_progress_at=message_start + 1000)
        child = runtime.complete_subagent("child", **fence, status="completed")
        assert child.public_dict()["recency_at"] == child.last_assistant_message_at == message_start
        resumed = runtime.start_subagent(subagent_id="child", parent_run_id="parent", agent_type="explore")
        assert resumed.last_assistant_message_at == message_start
        assert resumed.completed_at is None
        resumed = runtime.update_subagent_lifecycle("child", agent_path=resumed.agent_path,
            mailbox_epoch=resumed.mailbox_epoch, recency_at=message_start + 2000)
        assert resumed.public_dict()["recency_at"] == message_start + 2000
        assert resumed.last_assistant_message_at == message_start
    finally:
        runtime.close(release_lease=True)


@pytest.mark.asyncio
async def test_nonreasoning_subagent_followup_and_cold_resume_do_not_turn_internal_off_into_override(
    tmp_path, monkeypatch
):
    from backend.agent.model_execution import ModelExecutionSnapshot
    from backend.agent.run_context import RunContext
    from backend.artifact.store import ArtifactStore
    from backend.config import AgentSettings, AppConfig, LLMSettings, TokenBudget, permission_settings_from_config
    from backend.hooks.manager import HookManager, HookResult
    from backend.llm.base import LLMAdapter, StreamEvent, StreamEventType
    from backend.permissions.checker import PermissionChecker
    from backend.permissions.context import ToolExecutionContext
    from backend.tools.registry import ToolRegistry
    from unittest.mock import AsyncMock

    class _CustomChatLLM(LLMAdapter):
        def __init__(self, *, supported: tuple[str, ...] = (), effort: str = "off") -> None:
            self._settings = LLMSettings(
                api_key="fixture-key",
                provider="custom",
                model="r10-fixture",
                reasoning_effort=effort,
            )
            self._supported = supported
            self.seen_prompts: list[list[dict[str, object]]] = []

        def supported_reasoning_efforts(self) -> tuple[str, ...]:
            return self._supported

        async def stream_chat(self, messages, tools=None, metadata=None):
            self.seen_prompts.append(
                [{"role": m.role, "content": m.content} for m in messages]
            )
            yield StreamEvent(
                type=StreamEventType.TEXT_CHUNK,
                content=f"turn-{len(self.seen_prompts)}",
                phase="final_answer",
            )
            yield StreamEvent(type=StreamEventType.DONE, finish_reason="stop")

        async def simple_chat(self, messages):
            return ""

    workspace = tmp_path / "workspace"
    workspace.mkdir()
    hooks = HookManager(workspace_root=workspace)
    for hook in (
        "run_task_created", "run_subagent_start", "run_subagent_stop",
        "run_pre_tool", "run_post_tool", "run_post_tool_failure",
        "run_permission_denied", "run_permission_request",
    ):
        setattr(hooks, hook, AsyncMock(return_value=HookResult()))
    monkeypatch.setattr("backend.hooks.manager.load_hook_manager_for_workspace", lambda *_a, **_kw: hooks)
    monkeypatch.setattr("backend.hooks.manager.register_hook_manager_for_session", lambda *_a, **_kw: None)

    llm = _CustomChatLLM(supported=(), effort="off")
    monkeypatch.setattr("backend.llm.model_registry.create_session_llm", lambda *_a, **_kw: llm)

    config = AppConfig(llm=llm._settings, agent=AgentSettings(max_iterations=2), token_budget=TokenBudget())
    parent_snapshot = ModelExecutionSnapshot(
        llm=llm,
        config=config,
        provider="custom",
        model="r10-fixture",
        thinking_level="off",
        model_info=None,
        model_runtime=None,
    )

    artifacts = ArtifactStore(storage_dir=tmp_path / "artifacts")
    checker = PermissionChecker(permission_settings_from_config({}), workspace_root=workspace)
    registry = ToolRegistry()
    runtime = AgentRuntime(
        metrics_file=tmp_path / "metrics.jsonl",
        swarm_store_dir=tmp_path / "swarm",
        enable_lease_heartbeat=False,
    )
    tool = TaskTool(
        llm_provider=llm,
        tool_registry_provider=registry,
        artifact_store=artifacts,
        permission_checker_provider=checker,
        agent_settings_provider=config.agent,
        token_budget_provider=config.token_budget,
    )
    registry.register(tool)
    context = ToolExecutionContext(
        permission=checker.build_context(mode="bypass"),
        workspace_root=workspace,
        session_id="session-nonreasoning",
        conversation_id="conv-nonreasoning",
        task_id="parent-task",
        model_execution=parent_snapshot,
        metadata={"run_id": "parent-run", "_tool_registry": registry},
        run_context=RunContext(
            agent_runtime=runtime,
            hook_manager=hooks,
            model_execution=parent_snapshot,
        ),
    )

    cold_runtime = None
    try:
        runtime.start_run(run_id="parent-run", conversation_id="conv-nonreasoning")
        launch = await tool.execute(
            {"description": "Nonreasoning child", "prompt": "Initial check", "run_in_background": True},
            context=context,
        )
        assert not launch.is_error, launch.content
        subagent_id = launch.runtime_metadata["subagent_id"]
        await runtime.wait_for_subagent_execution(subagent_id)
        initial_record = runtime.get_subagent(subagent_id)
        assert initial_record is not None and initial_record.status == "completed"
        assert initial_record.resume_config.get("reasoning_effort_explicit") is False
        assert len(llm.seen_prompts) == 1

        # Same-process followup succeeds and sends a second real model request with prior history.
        await tool.resume_background_subtask(
            subagent_id=subagent_id,
            prompt="Same-process followup",
            context=context,
        )
        await runtime.wait_for_subagent_execution(subagent_id)
        resumed_record = runtime.get_subagent(subagent_id)
        assert resumed_record is not None and resumed_record.status == "completed"
        assert len(llm.seen_prompts) == 2
        assert any("Initial check" in str(m["content"]) for m in llm.seen_prompts[1])
        assert any("Same-process followup" in str(m["content"]) for m in llm.seen_prompts[1])

        # Cold restart (including legacy persisted records lacking reasoning_effort_explicit) also succeeds.
        legacy_cfg = dict(resumed_record.resume_config)
        legacy_cfg.pop("reasoning_effort_explicit", None)
        legacy_cfg["reasoning_effort"] = "off"
        runtime._swarm_store.upsert_subagent(
            {**resumed_record.to_dict(), "resume_config": legacy_cfg},
            expected_owner_token=runtime._runtime_owner_token,
            allow_takeover_terminal=True,
        )
        await runtime.aclose(release_lease=True)

        cold_runtime = AgentRuntime(
            metrics_file=tmp_path / "metrics.jsonl",
            swarm_store_dir=tmp_path / "swarm",
            enable_lease_heartbeat=False,
        )
        cold_runtime.start_run(run_id="parent-run-cold", conversation_id="conv-nonreasoning")
        cold_context = ToolExecutionContext(
            permission=checker.build_context(mode="bypass"),
            workspace_root=workspace,
            session_id="session-nonreasoning-cold",
            conversation_id="conv-nonreasoning",
            task_id="parent-task-cold",
            model_execution=parent_snapshot,
            metadata={"run_id": "parent-run-cold", "_tool_registry": registry},
            run_context=RunContext(
                agent_runtime=cold_runtime,
                hook_manager=hooks,
                model_execution=parent_snapshot,
            ),
        )
        await tool.resume_background_subtask(
            subagent_id=subagent_id,
            prompt="Cold restart followup",
            context=cold_context,
        )
        await cold_runtime.wait_for_subagent_execution(subagent_id)
        cold_record = cold_runtime.get_subagent(subagent_id)
        assert cold_record is not None and cold_record.status == "completed"
        assert len(llm.seen_prompts) == 3
        assert any("Cold restart followup" in str(m["content"]) for m in llm.seen_prompts[2])

        # Explicit unsupported effort requests are still rejected accurately.
        for bad_effort in ("off", "high"):
            rejected = await tool.execute(
                {
                    "description": "Explicit bad effort",
                    "prompt": "Should fail",
                    "reasoning_effort": bad_effort,
                },
                context=cold_context,
            )
            assert rejected.is_error
            assert "is not supported" in rejected.content
            assert "Supported reasoning efforts: none." in rejected.content

        # Reasoning models that explicitly support "off" preserve both explicit and inherited "off".
        reasoning_llm = _CustomChatLLM(supported=("off", "low", "medium", "high"), effort="off")
        monkeypatch.setattr("backend.llm.model_registry.create_session_llm", lambda *_a, **_kw: reasoning_llm)
        from backend.llm.provider_contracts import ModelDefinition

        reasoning_snapshot = ModelExecutionSnapshot(
            llm=reasoning_llm,
            config=AppConfig(llm=reasoning_llm._settings, agent=config.agent, token_budget=config.token_budget),
            provider="custom",
            model="reasoning-with-off",
            thinking_level="off",
            model_info=ModelDefinition(
                provider="custom",
                id="reasoning-with-off",
                name="Reasoning With Off",
                api="openai-completions",
                base_url="",
                reasoning=True,
                reasoning_effort_levels=("off", "low", "medium", "high"),
                default_reasoning_effort="medium",
                context_window=128000,
            ),
            model_runtime=None,
        )
        for label, extra in (("explicit", {"reasoning_effort": "off"}), ("inherited", {})):
            reasoning_ctx = ToolExecutionContext(
                permission=checker.build_context(mode="bypass"),
                workspace_root=workspace,
                session_id="session-reasoning-off",
                conversation_id="conv-nonreasoning",
                task_id=f"parent-task-{label}",
                model_execution=reasoning_snapshot,
                metadata={"run_id": f"parent-{label}", "_tool_registry": registry},
                run_context=RunContext(
                    agent_runtime=cold_runtime,
                    hook_manager=hooks,
                    model_execution=reasoning_snapshot,
                ),
            )
            res = await tool.execute(
                {"description": f"Reasoning {label}", "prompt": "Start", "run_in_background": True, **extra},
                context=reasoning_ctx,
            )
            assert not res.is_error, res.content
            cid = res.runtime_metadata["subagent_id"]
            await cold_runtime.wait_for_subagent_execution(cid)
            await tool.resume_background_subtask(subagent_id=cid, prompt="Followup", context=reasoning_ctx)
            await cold_runtime.wait_for_subagent_execution(cid)
            rec = cold_runtime.get_subagent(cid)
            assert rec is not None and rec.status == "completed"
            assert rec.reasoning_effort == "off"
            assert rec.resume_config.get("reasoning_effort_explicit") is (label == "explicit")
    finally:
        if cold_runtime is not None:
            await cold_runtime.aclose(release_lease=True)
        await runtime.aclose(release_lease=True)
        await artifacts.aclose()
