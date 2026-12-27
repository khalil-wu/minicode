from backend.agent.message import AgentEvent
from backend.ws.stream_state import apply_stream_event, create_stream_state, get_stream_content_blocks
from backend.ws.events import SERVER_EVENT_TYPES
from backend.conversations.public_projection import project_public_transcript_message


def assessment(status="in_progress"):
    return {"id": "review", "target_item_id": "exec", "turn_id": "turn", "started_at_ms": 1000,
        "status": status, "action": {"type": "command", "source": "unified_exec", "command": "pwd", "cwd": "/workspace"}}


def test_guardian_live_snapshot_keeps_terminal_assessment_and_original_warning():
    assert {"guardian_assessment", "guardian_warning"} <= SERVER_EVENT_TYPES
    streams = {"conversation": create_stream_state("conversation", "answer", "turn")}
    event = AgentEvent.guardian_assessment(assessment(), conversation_id="conversation", message_id="answer")
    apply_stream_event(streams, "conversation", event.type, event.data)
    final = AgentEvent.guardian_assessment({**assessment("denied"), "completed_at_ms": 2000,
        "risk_level": "high", "rationale": "Original restriction"}, conversation_id="conversation", message_id="answer")
    apply_stream_event(streams, "conversation", final.type, final.data)
    apply_stream_event(streams, "conversation", event.type, event.data)
    warning = AgentEvent.guardian_warning("Repeated denials", conversation_id="conversation", message_id="answer", turn_id="turn", interruption=True)
    apply_stream_event(streams, "conversation", warning.type, warning.data)
    apply_stream_event(streams, "conversation", warning.type, warning.data)
    blocks = get_stream_content_blocks(streams["conversation"])
    assert len(blocks) == 2
    assert blocks[0] == {"type": "guardian_assessment", "review": {**assessment("denied"), "completed_at_ms": 2000,
        "risk_level": "high", "rationale": "Original restriction"}}
    assert blocks[1] == {"type": "guardian_warning", "message": "Repeated denials", "turnId": "turn", "interruption": True}
    cold = project_public_transcript_message({"id": "answer", "role": "assistant", "content": "", "blocks": blocks})
    assert cold["blocks"] == blocks


def test_guardian_snapshot_does_not_write_to_newer_turn_or_reopen_terminal_stream():
    streams = {"conversation": create_stream_state("conversation", "answer", "turn")}
    apply_stream_event(streams, "conversation", "guardian_assessment", {**assessment(), "message_id": "old-answer"})
    apply_stream_event(streams, "conversation", "guardian_assessment", {**assessment(), "message_id": "answer", "turn_id": "old-turn"})
    assert not get_stream_content_blocks(streams["conversation"])
    apply_stream_event(streams, "conversation", "done", {"message_id": "answer", "turn_id": "turn", "status": "completed"})
    apply_stream_event(streams, "conversation", "guardian_assessment", {**assessment(), "message_id": "answer"})
    assert not get_stream_content_blocks(streams["conversation"])


def test_agent_turn_state_persists_guardian_blocks_across_partial_terminal_and_interrupted_reload(tmp_path):
    from backend.agent.turn_state import AgentTurnState
    from backend.conversations.repository import ConversationRepository

    repo = ConversationRepository(tmp_path / "conversations")
    conv = repo.create_conversation(workspace_root=str(tmp_path))
    turn = AgentTurnState(now_ms=lambda: 5000)
    turn.record_tool_call({"id": "exec", "name": "run_command", "args": {"command": "pwd"}})
    turn.record_guardian_assessment(assessment("in_progress"))

    partial = turn.finalize(terminal_status="partial")
    partial_reviews = [b for b in partial.blocks if b.get("type") == "guardian_assessment"]
    assert partial_reviews and partial_reviews[0]["review"]["status"] == "in_progress"

    turn.record_guardian_warning({"message": "Automatic approval review denied (risk: high): Original restriction", "turn_id": "turn"})
    turn.record_guardian_warning({"message": "Repeated denials", "turn_id": "turn", "interruption": True})
    turn.record_guardian_warning({"message": "Repeated denials", "turn_id": "turn", "interruption": True})
    turn.record_guardian_assessment({
        **assessment("denied"),
        "completed_at_ms": 2000,
        "risk_level": "high",
        "user_authorization": "low",
        "rationale": "Original restriction",
    })
    # Late in_progress must never overwrite a settled terminal decision.
    turn.record_guardian_assessment(assessment("in_progress"))
    turn.record_tool_result({"id": "exec", "is_error": True, "summary": "blocked by guardian"})
    final = turn.finalize(terminal_status="completed")

    repo.commit_turn_projection(
        conv.id,
        assistant_message={
            "id": "answer-1",
            "turn_id": "turn",
            "role": "assistant",
            "content": final.content,
            "blocks": final.blocks,
            "tool_calls": final.tool_calls,
            "terminal_status": "completed",
        },
        context_snapshot={},
    )
    reloaded = ConversationRepository(tmp_path / "conversations").get_conversation_view(conv.id)
    assert reloaded is not None
    blocks = reloaded["transcript"][-1]["blocks"]
    assessments = [b for b in blocks if b.get("type") == "guardian_assessment"]
    warnings = [b for b in blocks if b.get("type") == "guardian_warning"]
    assert len(assessments) == 1
    assert assessments[0]["review"]["status"] == "denied"
    assert assessments[0]["review"]["risk_level"] == "high"
    assert assessments[0]["review"]["rationale"] == "Original restriction"
    assert len(warnings) == 2 and warnings[1]["interruption"] is True

    # In-flight review interrupted on Stop/abort finalizes cleanly to "aborted" in cold history.
    interrupted = AgentTurnState(now_ms=lambda: 6000)
    interrupted.record_guardian_assessment(assessment("in_progress"))
    aborted = interrupted.finalize(terminal_status="cancelled")
    assert aborted.blocks == [{
        "type": "guardian_assessment",
        "review": {**assessment("aborted"), "completed_at_ms": 6000},
    }]


def _run_callback_guardian_scenario(tmp_path, monkeypatch, *, conversation_id: str, assistant_message_id: str,
                                    user_message_id: str, user_text: str, run_steps):
    import asyncio
    from pathlib import Path
    from types import SimpleNamespace
    from backend.agent.context import ContextBuilder
    from backend.agent.query_engine import QueryEngine
    from backend.agent.runtime import default_runtime
    from backend.artifact.store import ArtifactStore
    from backend.config import AppConfig, LLMSettings, PermissionSettings
    from backend.conversations.repository import ConversationRepository
    from backend.llm.base import LLMAdapter
    from backend.permissions.checker import PermissionChecker
    from backend.tools.registry import ToolRegistry
    from backend.ws.agent_runner import SessionAgentRunnerMixin
    from backend.ws.approval_runtime import SessionApprovalRuntimeMixin
    from backend.ws.command_dispatcher import SessionCommandDispatcher
    from backend.ws.conversation_runtime import ConversationRuntime
    from backend.ws.execution_context import ConversationExecutionRegistry
    from backend.ws.run_manager import SessionRunManager
    from backend.ws.session_lifecycle import SessionLifecycle
    from backend.ws.utils import build_summary_from_transcript

    class _NoopLLM(LLMAdapter):
        async def stream_chat(self, messages, tools=None):
            if False:
                yield None

        async def simple_chat(self, messages):
            return ""

    class _Host(SessionAgentRunnerMixin, SessionApprovalRuntimeMixin):
        def __init__(self, root: Path):
            self.session_id = f"session_{conversation_id}"
            self.is_connected = True
            self.conversation_repo = ConversationRepository(root / "conversations")
            conv = self.conversation_repo.create_conversation(
                conversation_id=conversation_id,
                title=f"Guardian {conversation_id}",
                workspace_root=str(root),
            )
            self.active_conversation_id = conv.id
            self.active_conversation = conv
            self.tool_registry = ToolRegistry()
            self.artifact_store = ArtifactStore(storage_dir=str(root / "artifacts"))
            self.permission_checker = PermissionChecker(settings=PermissionSettings(), workspace_root=root)
            self.config = AppConfig(llm=LLMSettings(api_key="test-key"))
            self.llm = _NoopLLM()
            self.context_builder = ContextBuilder(
                token_budget=self.config.token_budget,
                agent_settings=self.config.agent,
                llm=self.llm,
            )
            self.conversation_runtime = ConversationRuntime(
                conversation_repo=self.conversation_repo,
                context_builder=self.context_builder,
                build_summary_from_transcript=build_summary_from_transcript,
            )
            self.provider = "openai"
            self.available_models = ["gpt-test"]
            self.selected_model = "gpt-test"
            self._model_override_active = False
            self._provider_override_active = False
            self.skill_executor = None
            self.memory_manager = None
            self.skill_manager = None
            self.environment_manager = None
            self.vector_memory = None
            self.task_manager = None
            self.background_manager = None
            self.terminal_manager = None
            self.checkpoint_manager = None
            self.approval_handler = None
            self._conversation_streams = {}
            self.cleanup_tasks = set()
            self.session_lifecycle = SessionLifecycle(self)
            self.ws_manager = None
            self.execution_contexts = ConversationExecutionRegistry()
            self._conversation_projection_locks = {}
            self._conversation_lifecycle_lock = asyncio.Lock()
            self.conversation_lifecycle_lock = lambda: self._conversation_lifecycle_lock
            self.command_dispatcher = SessionCommandDispatcher(self, root_dir=root / "client-cmd-log")
            self.run_manager = SessionRunManager(self)
            self._interrupted = False
            self.last_agent_state = None
            self.events = []
            self.partial_snapshots = []
            self.query_engine = None

        async def send_event(self, event):
            payload = event.to_ws_message()
            self.events.append(payload)
            if payload.get("type") in {"guardian_assessment", "guardian_warning"}:
                reloaded_mid = ConversationRepository(self.conversation_repo._base_dir).get_conversation_view(
                    conversation_id
                )
                self.partial_snapshots.append((payload.get("type"), payload.get("status"), reloaded_mid))

        async def send_payload(self, payload, *, log_context=""):
            self.events.append(dict(payload))

        def refresh_tool_registry_if_mcp_changed(self):
            return False

        def schedule_next_queued_user_message(self, _conversation_id):
            return None

        def _conversation_tool_registry(self, *_args, **_kwargs):
            return self.tool_registry

        def _ensure_active_conversation(self):
            return None

        def _model_runtime_for_conversation(self, _conversation_id):
            return None

        def _resolve_llm_provider(self, _settings=None):
            return self.provider

        def _resolve_available_models(self, _provider, _settings=None):
            return list(self.available_models)

        def permission_context_for_conversation(self, _conversation, source="agent.run"):
            return self.permission_checker.build_context(mode="bypass", source=source)

        def load_active_conversation_snapshot(self, *_args, **_kwargs):
            return False

        def sync_permission_mode_with_active_conversation(self, source=""):
            return None

    monkeypatch.setattr("backend.ws.agent_runner.load_config", lambda cwd=None, **_kwargs: AppConfig(llm=LLMSettings(api_key="test-key")))
    monkeypatch.setattr("backend.ws.agent_runner.get_llm_provider", lambda: "openai")
    monkeypatch.setattr("backend.ws.agent_runner.get_available_models", lambda provider="openai": ["gpt-test"])
    monkeypatch.setattr("backend.llm.model_registry.create_session_llm", lambda *_args, **_kwargs: _NoopLLM())

    host = _Host(tmp_path)
    late_emit = {}

    async def runner(**kwargs):
        context = kwargs["context_builder"]
        history_start = context.history_length
        context.append_user(kwargs["user_message"])
        await kwargs["metadata"]["commit_turn_admission"](
            boundary_input=SimpleNamespace(consumed_steer=None),
            history_start=history_start,
            history_end=context.history_length,
            capture_snapshot=context.export_snapshot,
        )
        cb_ctx = SimpleNamespace(
            emit_event=kwargs["emit_event"],
            conversation_id=conversation_id,
            metadata={"assistant_message_id": assistant_message_id},
            turn_id=kwargs["metadata"].get("turn_id") or kwargs["metadata"]["run_id"],
            run_context=kwargs["run_context"],
            cancel_event=kwargs["run_context"].cancel_event,
        )
        late_emit["cb_ctx"] = cb_ctx
        async for ev in run_steps(cb_ctx):
            yield ev

    host.query_engine = QueryEngine(runner=runner)

    async def scenario(after_run=None):
        from backend.memory.generation import drain_memory_background_tasks

        runtime = default_runtime()
        try:
            await host._run_agent_locked(
                user_text,
                conversation_id=conversation_id,
                metadata={
                    "agent_runtime": runtime,
                    "assistant_message_id": assistant_message_id,
                    "user_message_id": user_message_id,
                },
            )
            if after_run is not None:
                await after_run(late_emit["cb_ctx"])
        finally:
            await host.run_manager.shutdown_notification_wakes()
            host.run_manager.close_durable_queue()
            await drain_memory_background_tasks(timeout=5.0)

    return host, asyncio.run, scenario


def test_runtime_callback_guardian_events_persist_partial_terminal_and_reload(tmp_path, monkeypatch):
    from backend.agent.guardian.service import GuardianReviewService
    from backend.conversations.repository import ConversationRepository

    guardian = GuardianReviewService(lambda: None)

    async def run_steps(cb_ctx):
        yield AgentEvent.tool_call("exec-cb", "run_command", {"command": "touch secret"})
        await guardian._emit(cb_ctx, "guardian_assessment", assessment("in_progress"))
        await guardian._emit(
            cb_ctx,
            "guardian_warning",
            {"message": "Automatic approval review denied (risk: high): Original restriction", "turn_id": "turn"},
        )
        await guardian._emit(
            cb_ctx,
            "guardian_assessment",
            {
                **assessment("denied"),
                "completed_at_ms": 2000,
                "risk_level": "high",
                "user_authorization": "low",
                "rationale": "Original restriction",
            },
        )
        # Late in_progress via callback must not regress settled terminal decision.
        await guardian._emit(cb_ctx, "guardian_assessment", assessment("in_progress"))
        # Duplicate warning must not duplicate persisted block.
        await guardian._emit(
            cb_ctx,
            "guardian_warning",
            {"message": "Automatic approval review denied (risk: high): Original restriction", "turn_id": "turn"},
        )
        yield AgentEvent.tool_result("exec-cb", "blocked by guardian", is_error=True)
        yield AgentEvent.agent_message_completed("Blocked by guardian", item_id="final-cb", source="model_final")
        yield AgentEvent.done()

    async def after_run(cb_ctx):
        # Projection fence closed after completion: stale callback cannot pollute history.
        await guardian._emit(
            cb_ctx,
            "guardian_warning",
            {"message": "Stale post-turn warning", "turn_id": "turn"},
        )

    host, run_async, scenario = _run_callback_guardian_scenario(
        tmp_path,
        monkeypatch,
        conversation_id="conv_guardian_cb",
        assistant_message_id="assistant-guardian-cb",
        user_message_id="user-guardian-cb",
        user_text="Run guarded command",
        run_steps=run_steps,
    )
    run_async(scenario(after_run=after_run))

    # Mid-turn partial snapshots were already persisted before send_event delivered them.
    denied_mid = [snap for kind, status, snap in host.partial_snapshots if kind == "guardian_assessment" and status == "denied"]
    assert len(denied_mid) == 1
    mid_blocks = denied_mid[0]["transcript"][-1]["blocks"]
    mid_reviews = [b for b in mid_blocks if b.get("type") == "guardian_assessment"]
    mid_warnings = [b for b in mid_blocks if b.get("type") == "guardian_warning"]
    assert len(mid_reviews) == 1 and mid_reviews[0]["review"]["status"] == "denied"
    assert len(mid_warnings) == 1 and mid_warnings[0]["message"].startswith("Automatic approval review denied")

    # Cold repository reload preserves exact assessment & warning without stale additions.
    cold = ConversationRepository(host.conversation_repo._base_dir).get_conversation_view("conv_guardian_cb")
    assert cold is not None
    blocks = cold["transcript"][-1]["blocks"]
    reviews = [b for b in blocks if b.get("type") == "guardian_assessment"]
    warnings = [b for b in blocks if b.get("type") == "guardian_warning"]
    assert len(reviews) == 1
    assert reviews[0]["review"]["status"] == "denied"
    assert reviews[0]["review"]["user_authorization"] == "low"
    assert reviews[0]["review"]["risk_level"] == "high"
    assert reviews[0]["review"]["rationale"] == "Original restriction"
    assert len(warnings) == 1
    assert all(w["message"] != "Stale post-turn warning" for w in warnings)


def test_runtime_callback_guardian_in_progress_aborts_on_stop_across_reload(tmp_path, monkeypatch):
    from backend.agent.guardian.service import GuardianReviewService
    from backend.conversations.repository import ConversationRepository

    guardian = GuardianReviewService(lambda: None)

    async def run_steps(cb_ctx):
        yield AgentEvent.tool_call("exec-stop", "run_command", {"command": "sleep 10"})
        await guardian._emit(cb_ctx, "guardian_assessment", assessment("in_progress"))
        yield AgentEvent.done(status="cancelled", reason="interrupted")

    host, run_async, scenario = _run_callback_guardian_scenario(
        tmp_path,
        monkeypatch,
        conversation_id="conv_guardian_stop",
        assistant_message_id="assistant-guardian-stop",
        user_message_id="user-guardian-stop",
        user_text="Stop during guardian review",
        run_steps=run_steps,
    )
    run_async(scenario())

    cold = ConversationRepository(host.conversation_repo._base_dir).get_conversation_view("conv_guardian_stop")
    assert cold is not None
    reviews = [b for b in cold["transcript"][-1]["blocks"] if b.get("type") == "guardian_assessment"]
    assert len(reviews) == 1
    assert reviews[0]["review"]["status"] == "aborted"
    assert isinstance(reviews[0]["review"].get("completed_at_ms"), int)
    done, = [event for event in host.events if event["type"] == "done"]
    assert "turn_error" not in done and "error" not in done


def test_runtime_callback_strict_abort_keeps_same_turn_error_and_unread(tmp_path, monkeypatch):
    from types import SimpleNamespace

    from backend.agent.guardian.config import AutoReviewConfig
    from backend.agent.guardian.contract import GuardianAssessment
    from backend.agent.guardian.service import GuardianReviewService
    from backend.conversations.repository import ConversationRepository

    guardian = GuardianReviewService(lambda: None)
    denial = GuardianAssessment("low", "low", "deny", "Action is outside the approved scope.")

    async def run_steps(cb_ctx):
        cb_ctx.model_execution = SimpleNamespace(
            model_info=None, config=AutoReviewConfig(circuit_break_action="strict"),
        )
        for _ in range(3):
            await guardian._record_denial(cb_ctx, cb_ctx.turn_id, denial)
        assert cb_ctx.cancel_event.is_set()
        yield AgentEvent.done(status="cancelled", reason="user_interrupted")

    conversation_id = "conv_guardian_strict"
    host, run_async, scenario = _run_callback_guardian_scenario(
        tmp_path,
        monkeypatch,
        conversation_id=conversation_id,
        assistant_message_id="assistant-guardian-strict",
        user_message_id="user-guardian-strict",
        user_text="Run guarded checks",
        run_steps=run_steps,
    )
    run_async(scenario())

    warning, = [event for event in host.events if event["type"] == "guardian_warning"]
    done, = [event for event in host.events if event["type"] == "done"]
    turn_id = done["turn_id"]
    message = warning["message"]
    expected = {"message": message, "codexErrorInfo": "tooManyDenials"}
    assert warning["interruption"] and warning["turn_id"] == turn_id
    assert host.events.index(warning) < host.events.index(done)
    assert (done["status"], done["reason"], done["turn_error"]) == ("cancelled", "guardian_denials", expected)
    assert done["error"] == {"message": message, "codex_error_info": "too_many_denials"}
    assert not [event for event in host.events if event["type"] == "error"]

    cold = ConversationRepository(host.conversation_repo._base_dir).get_conversation_view(conversation_id)
    assert cold is not None
    saved = cold["transcript"][-1]
    assert (saved["id"], saved["turn_id"], saved["content"]) == (done["message_id"], turn_id, "")
    assert (saved["terminal_status"], saved["termination_reason"], saved["turn_error"]) == (
        "cancelled", "guardian_denials", expected,
    )
    assert cold["read_state"]["firstUnread"] == {"type": "turn", "turnId": turn_id}
