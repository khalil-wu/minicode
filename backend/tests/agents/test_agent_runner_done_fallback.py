import asyncio
import os
import tempfile
import threading
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from backend.agent.context import ContextBuilder
from backend.agent.message import AgentEvent, UserCommand
from backend.agent.query_engine import QueryEngine
from backend.agent.runtime import default_runtime
from backend.artifact.store import ArtifactStore
from backend.config import AppConfig, LLMSettings, PermissionSettings
from backend.memory.settings import MemorySettings
from backend.conversations.repository import ConversationRepository
from backend.llm.base import LLMAdapter, ToolCallEvent
from backend.permissions.checker import PermissionChecker
from backend.tools.registry import ToolRegistry
from backend.ws.agent_runner import (
    SessionAgentRunnerMixin,
    _commit_automatic_compaction,
    _consume_previous_turn_aborted,
    _llm_adapter_cache_key,
    _llm_settings_identity,
    _reconcile_ui_agent_state_with_runtime,
    _reply_attachments_from_tool_calls,
    _attachment_path_key,
    _is_persistent_reasoning_event,
    _ui_agent_state_for_event,
)
from backend.ws.run_manager import SessionRunManager
from backend.ws.approval_runtime import SessionApprovalRuntimeMixin
from backend.ws.command_dispatcher import SessionCommandDispatcher
from backend.ws.conversation_runtime import ConversationRuntime
from backend.ws.session_lifecycle import SessionLifecycle
from backend.ws.utils import build_summary_from_transcript


@pytest.fixture(autouse=True)
def runner_memory_state(monkeypatch, isolate_runtime_data_dirs):
    runtime_state = Path(os.environ["MINICODE_STATE_ROOT"]) / "runner-done"
    monkeypatch.setattr("backend.memory.file_memory.DATA_ROOT", runtime_state)
    monkeypatch.setattr("backend.memory.file_memory.MEMORY_DIR", runtime_state / "memory")


def _run_session_scenario(session, awaitable):
    async def run_and_close():
        from backend.memory.generation import drain_memory_background_tasks

        try:
            return await awaitable
        finally:
            if session is not None:
                await session.run_manager.shutdown_notification_wakes()
                session.run_manager.close_durable_queue()
            # Mirror AppBootstrap.shutdown before asyncio cancels its own
            # subprocess pipe-setup tasks when this test loop exits.
            pending = await drain_memory_background_tasks(timeout=5.0)
            assert not pending, "Session memory workers did not finish closing"

    return asyncio.run(run_and_close())


class _NoopLLM(LLMAdapter):
    async def stream_chat(self, messages, tools=None):
        if False:
            yield None

    async def simple_chat(self, messages):
        return ""


@pytest.mark.parametrize("navigation", ["unchanged", "owner", "generation"])
def test_terminal_resume_reads_committed_context_without_replacing_new_navigation(tmp_path, monkeypatch, navigation):
    events = []
    session = _Session(tmp_path, events)
    other = session.conversation_repo.create_conversation()
    repo = session.conversation_repo
    commit = repo.commit_turn_projection
    read_context = repo.get_projection_context
    terminal_committed, entered, release = threading.Event(), threading.Event(), threading.Event()
    loaded = []

    def commit_projection(owner, **options):
        result = commit(owner, **options)
        if options.get("assistant_message") is not None and not options.get("partial", False):
            repo.patch_context_snapshot(owner, {"resume_owner_marker": "actual persisted context"})
            terminal_committed.set()
        return result

    def hold_committed_context(owner):
        result = read_context(owner)
        if terminal_committed.is_set() and not entered.is_set():
            entered.set()
            assert release.wait(5), "terminal context read was never released"
        return result

    def load_snapshot(owner, snapshot, *, snapshot_revision, **_options):
        loaded.append((owner, snapshot, snapshot_revision))
        return False

    monkeypatch.setattr(repo, "commit_turn_projection", commit_projection)
    monkeypatch.setattr(repo, "get_projection_context", hold_committed_context)
    monkeypatch.setattr(session, "load_active_conversation_snapshot", load_snapshot)
    monkeypatch.setattr("backend.ws.agent_runner.load_config", lambda cwd=None, **_kwargs: AppConfig(llm=LLMSettings(api_key="test-key")))
    monkeypatch.setattr("backend.ws.agent_runner.get_llm_provider", lambda: "openai")
    monkeypatch.setattr("backend.ws.agent_runner.get_available_models", lambda provider="openai": ["gpt-test"])
    monkeypatch.setattr("backend.llm.model_registry.create_session_llm", lambda config, model_override=None, **_kwargs: _NoopLLM())

    async def exercise():
        running = asyncio.create_task(session._run_agent_locked(
            "Complete this actual turn", conversation_id="conv_runnerdone",
            metadata={"agent_runtime": default_runtime(), "assistant_message_id": "terminal-owner-answer",
                      "user_message_id": "terminal-owner-user"},
        ))
        try:
            assert await asyncio.to_thread(entered.wait, 5)
            if navigation != "unchanged":
                owner = other.id if navigation == "owner" else "conv_runnerdone"
                session.active_conversation_id = session.conversation_runtime.active_conversation_id = owner
                session.conversation_runtime.defer_repository_hydration(owner, on_hydration_complete=None)
                session.context_builder.append_user("new navigation context")
        finally:
            release.set()
            await asyncio.wait_for(running, 5)
        if navigation == "unchanged":
            revision, snapshot = read_context("conv_runnerdone")
            assert loaded == [("conv_runnerdone", snapshot, revision)]
            assert loaded[0][1]["resume_owner_marker"] == "actual persisted context"
        else:
            assert not loaded
            assert [message.content for message in session.context_builder._history] == ["new navigation context"]
        assert any(event["type"] == "done" and event.get("status") == "completed" for event in events)

    _run_session_scenario(session, exercise())


def test_only_provider_reasoning_summary_is_persistent() -> None:
    raw = AgentEvent.thinking_chunk(
        "raw",
        source="provider",
        provider_reasoning_type="reasoning_content",
    )
    summary = AgentEvent.thinking_chunk(
        "summary",
        source="provider",
        provider_reasoning_type="reasoning_summary_text",
    )

    assert _is_persistent_reasoning_event(raw) is False
    assert _is_persistent_reasoning_event(summary) is True


@pytest.mark.parametrize("route", ["query", "runtime_callback"])
@pytest.mark.parametrize(("terminal", "progress_status", "subagent_status"), [
    ("completed", "completed", "done"),
    ("partial", "partial", "partial"),
    ("interrupted", "partial", "cancelled"),
    ("failed", "failed", "error"),
])
def test_subagent_completion_survives_reload_at_its_stream_position_without_duplicate_notification(
    tmp_path, monkeypatch, route, terminal, progress_status, subagent_status,
) -> None:
    events: list[dict] = []
    session = _Session(tmp_path, events)
    completed_at = 1_791_238_400_123
    completion = AgentEvent.subagent_done("subagent-real-worker", status=terminal, mailbox_epoch=4)
    completion.data["record"] = {
        "agent_path": "/root/verify_prediction",
        "teammate_name": "Verify prediction",
        "mailbox_epoch": 4,
    }
    completion.data["result"] = {"status": terminal, "content": "Actual child result", "completed_at": completed_at}
    second = AgentEvent.subagent_done("subagent-runtime-audit", status="completed", mailbox_epoch=1)
    second.data["record"] = {"agent_path": "/root/runtime_audit", "mailbox_epoch": 1}
    second.data["result"] = {"status": "completed", "content": "Second actual result", "completed_at": completed_at + 200}
    batch = AgentEvent.subagent_done("parallel-batch", status="completed")

    async def runner(**kwargs):
        await _admit_runner_turn(kwargs)
        yield AgentEvent.agent_message_completed("Before completion", item_id="before-child", source="commentary")
        if route == "runtime_callback":
            await kwargs["emit_event"]("subagent.done", completion.data)
            await kwargs["emit_event"]("subagent.done", completion.data)
            await kwargs["emit_event"]("subagent.done", batch.data)
        yield completion
        yield completion
        yield batch
        yield second
        yield AgentEvent.agent_message_completed("After completion", item_id="after-child", source="model_final")
        yield AgentEvent.done()

    session.query_engine = QueryEngine(runner=runner)
    monkeypatch.setattr("backend.ws.agent_runner.load_config", lambda cwd=None, **_kwargs: AppConfig(llm=LLMSettings(api_key="test-key")))
    monkeypatch.setattr("backend.ws.agent_runner.get_llm_provider", lambda: "openai")
    monkeypatch.setattr("backend.ws.agent_runner.get_available_models", lambda provider="openai": ["gpt-test"])
    monkeypatch.setattr("backend.llm.model_registry.create_session_llm", lambda config, model_override=None, **_kwargs: _NoopLLM())

    _run_session_scenario(session, session._run_agent_locked(
        "Inspect the child result", conversation_id="conv_runnerdone",
        metadata={"agent_runtime": default_runtime(), "assistant_message_id": "assistant-child-completion",
                  "user_message_id": "user-child-completion"},
    ))

    progress_events = [event for event in events if event.get("type") == "agent.progress" and event.get("subagent_id")]
    assert len(progress_events) == 2
    wire = progress_events[0]
    assert wire["message_id"] == "assistant-child-completion"
    assert wire["conversation_id"] == "conv_runnerdone"
    assert wire["id"] == "subagent-completed:subagent-real-worker:4"
    assert wire["stage"] == "status" and wire["phase"] == "subagent"
    assert wire["status"] == progress_status and wire["subagent_status"] == subagent_status
    assert wire["subagent_name"] == "Verify prediction"
    assert wire["subagent_identity"] == "/root/verify_prediction"
    assert progress_events[1]["subagent_name"] == "Runtime audit"
    assert progress_events[1]["id"] == "subagent-completed:subagent-runtime-audit:1"
    assert isinstance(wire["timestamp"], str)
    assert not any(event.get("type") == "parent.notifications" for event in events)

    restored = ConversationRepository(session.conversation_repo._base_dir).get_conversation("conv_runnerdone")
    assert restored is not None
    assert [message["role"] for message in restored.transcript] == ["user", "assistant"]
    blocks = restored.transcript[-1]["blocks"]
    assert [block["type"] for block in blocks] == ["text", "progress", "progress", "text"]
    progress = blocks[1]
    assert progress["id"] == wire["id"]
    assert progress["subagentId"] == "subagent-real-worker"
    assert progress["subagentName"] == "Verify prediction"
    assert progress["subagentIdentity"] == "/root/verify_prediction"
    assert progress["subagentStatus"] == subagent_status
    assert progress["timestamp"] == completed_at
    snapshot = restored.context_snapshot["ui_agent_state"]["agentProgress"]
    assert [entry["id"] for entry in snapshot] == [wire["id"], progress_events[1]["id"]]
    assert snapshot[0]["timestamp"] == completed_at
    assert snapshot[0]["subagentStatus"] == subagent_status
    assert [child["id"] for child in restored.context_snapshot["ui_agent_state"]["subagents"]] == [
        "subagent-real-worker", "subagent-runtime-audit",
    ]


def test_runner_streams_raw_reasoning_but_persists_only_summary(tmp_path, monkeypatch) -> None:
    events: list[dict] = []
    runner_events = [
        AgentEvent.thinking_chunk(
            "raw body",
            source="provider",
            visibility="timeline",
            provider_reasoning_type="reasoning_content",
        ),
        AgentEvent.thinking_chunk(
            "durable summary",
            source="provider",
            visibility="timeline",
            provider_reasoning_type="reasoning_summary_text",
        ),
        AgentEvent.agent_message_completed("Done.", source="model_final"),
    ]
    session = _Session(tmp_path, events, runner_events=runner_events)
    monkeypatch.setattr(
        "backend.ws.agent_runner.load_config",
        lambda cwd=None, **_kwargs: AppConfig(llm=LLMSettings(api_key="test-key")),
    )
    monkeypatch.setattr("backend.ws.agent_runner.get_llm_provider", lambda: "openai")
    monkeypatch.setattr(
        "backend.ws.agent_runner.get_available_models",
        lambda provider="openai": ["gpt-test"],
    )
    monkeypatch.setattr(
        "backend.llm.model_registry.create_session_llm",
        lambda config, model_override=None, **_kwargs: _NoopLLM(),
    )

    _run_session_scenario(session, session._run_agent_locked(
        "Inspect reasoning lifecycle",
        conversation_id="conv_runnerdone",
        metadata={
            "agent_runtime": default_runtime(),
            "assistant_message_id": "assistant-reasoning",
            "user_message_id": "user-reasoning",
        },
    ))

    thinking_events = [event for event in events if event.get("type") == "thinking_delta"]
    assert [event["provider_reasoning_type"] for event in thinking_events] == [
        "reasoning_content",
        "reasoning_summary_text",
    ]
    saved = session.conversation_repo.get_conversation("conv_runnerdone")
    assert saved is not None
    thinking_blocks = [
        block
        for block in saved.transcript[-1]["blocks"]
        if block.get("type") == "thinking"
    ]
    assert thinking_blocks == [{
        "type": "thinking",
        "content": "durable summary",
        "source": "provider",
        "visibility": "timeline",
        "provider_reasoning_type": "reasoning_summary_text",
    }]


async def _admit_runner_turn(kwargs) -> None:
    context = kwargs["context_builder"]
    history_start = context.history_length
    context.append_user(kwargs["user_message"])
    await kwargs["metadata"]["commit_turn_admission"](
        boundary_input=SimpleNamespace(consumed_steer=None),
        history_start=history_start,
        history_end=context.history_length,
        capture_snapshot=context.export_snapshot,
    )


async def _admit_query_submission(submission) -> None:
    context = submission.session.context_builder
    history_start = context.history_length
    context.append_user(submission.user_message)
    await submission.runtime.metadata["commit_turn_admission"](
        boundary_input=SimpleNamespace(consumed_steer=None),
        history_start=history_start,
        history_end=context.history_length,
        capture_snapshot=context.export_snapshot,
    )


class _Session(SessionAgentRunnerMixin, SessionApprovalRuntimeMixin):
    def __init__(self, tmp_path: Path, events: list[dict], runner_events: list[AgentEvent] | None = None):
        self.session_id = "session_runner_done"
        self.is_connected = True
        # Match the desktop composition root: host stores and their queue lease
        # files belong to the isolated runtime state, outside user workspace.
        tmp_path.mkdir(parents=True, exist_ok=True)
        runtime_state = Path(os.environ["MINICODE_STATE_ROOT"]) / "runner-done" / tmp_path.name
        self.conversation_repo = ConversationRepository(runtime_state / "conversations")
        conversation = self.conversation_repo.create_conversation(
            conversation_id="conv_runnerdone",
            title="Runner done fallback",
            workspace_root=str(tmp_path),
        )
        self.active_conversation_id = conversation.id
        self.active_conversation = conversation
        self.query_engine = QueryEngine(runner=self._runner)
        self.tool_registry = ToolRegistry()
        self.artifact_store = ArtifactStore(storage_dir=str(runtime_state / "artifacts"))
        self.permission_checker = PermissionChecker(settings=PermissionSettings(), workspace_root=tmp_path)
        self.config = AppConfig(llm=LLMSettings(api_key="test-key"))
        self.llm = _NoopLLM()
        # Keep the harness on the same collaborator contract as the real
        # WebSocket session; a one-field namespace hides binding drift.
        self.context_builder = ContextBuilder(
            token_budget=self.config.token_budget,
            agent_settings=self.config.agent,
            llm=self.llm,
        )
        # Same collaborator contract as WebSocketSession (handler.py): the
        # runner reads code_store_for() off it, and a missing collaborator must
        # fail here rather than silently take a different code path.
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
        self.cleanup_tasks: set[asyncio.Task[Any]] = set()
        self.session_lifecycle = SessionLifecycle(self)
        # Keep this lightweight host on the same explicit ownership seams as
        # WebSocketSession.  Projection locks remain local because several
        # tests inspect them from worker threads, where a manager-owned
        # asyncio lock cannot be resolved.
        self.ws_manager = None
        from backend.ws.execution_context import ConversationExecutionRegistry

        self.execution_contexts = ConversationExecutionRegistry()
        self._conversation_projection_locks: dict[str, Any] = {}
        self._conversation_lifecycle_lock = asyncio.Lock()

        def conversation_lifecycle_lock() -> asyncio.Lock:
            return self._conversation_lifecycle_lock

        self.conversation_lifecycle_lock = conversation_lifecycle_lock
        self.command_dispatcher = SessionCommandDispatcher(
            self,
            root_dir=runtime_state / "client-command-log",
        )
        self.run_manager = SessionRunManager(self)
        self._interrupted = False
        self.last_agent_state = None
        self._events = events
        self._runner_events = runner_events

    async def _runner(self, **kwargs):
        await _admit_runner_turn(kwargs)
        if self._runner_events is None:
            yield AgentEvent.agent_message_completed("文件已经写好了。", source="model_final")
            return
        for event in self._runner_events:
            yield event

    async def send_event(self, event):
        self._events.append(event.to_ws_message())

    async def send_payload(self, payload, *, log_context=""):
        self._events.append(dict(payload))

    def refresh_tool_registry_if_mcp_changed(self):
        return False

    def schedule_next_queued_user_message(self, conversation_id):
        # This host owns no user-message consumer; production WS sessions
        # resume the durable queue only after the real cleanup claim releases.
        return None

    def _conversation_tool_registry(
        self,
        conversation_id: str = "",
        *,
        workspace_root=None,
        force_rebuild: bool = False,
        config=None,
    ):
        # Production builds one registry generation per conversation through the
        # app bootstrap. These tests own a fixed registry instead of a bootstrap.
        return self.tool_registry

    def _ensure_active_conversation(self):
        return None

    def _model_runtime_for_conversation(self, conversation_id):
        return None

    def _resolve_llm_provider(self, settings=None):
        return self.provider

    def _resolve_available_models(self, provider, settings=None):
        return list(self.available_models)

    def permission_context_for_conversation(self, conversation, source="agent.run"):
        return self.permission_checker.build_context(mode="bypass", source=source)

    def load_active_conversation_snapshot(self, conversation_id, snapshot, *, snapshot_revision, notify=False):
        return False

    def sync_permission_mode_with_active_conversation(self, source=""):
        return None


def test_consume_previous_turn_aborted_is_one_shot() -> None:
    session = SimpleNamespace(_interrupted=True)

    assert _consume_previous_turn_aborted(session) is True
    assert session._interrupted is False
    assert _consume_previous_turn_aborted(session) is False


def test_consume_previous_turn_aborted_is_scoped_to_conversation() -> None:
    session = SimpleNamespace(
        _interrupted=False,
        _interrupted_conversation_ids={"conv-a"},
    )

    assert _consume_previous_turn_aborted(session, "conv-b") is False
    assert _consume_previous_turn_aborted(session, "conv-a") is True
    assert _consume_previous_turn_aborted(session, "conv-a") is False


def test_reply_attachments_are_deduplicated_from_persisted_tool_outputs() -> None:
    attachments = _reply_attachments_from_tool_calls([
        {
            "outputFiles": [
                {"path": r"C:\Desktop\report.pdf", "size": 4096, "isImage": False},
                {"path": r"c:\desktop\REPORT.pdf", "size": 4096, "isImage": False},
            ],
        },
        {"output_files": [{"path": r"C:\Desktop\chart.png", "size": 512, "is_image": True}]},
    ])

    assert attachments == [
        {"path": r"C:\Desktop\report.pdf", "size": 4096, "is_image": False, "purpose": "tool_result"},
        {"path": r"C:\Desktop\chart.png", "size": 512, "is_image": True, "purpose": "tool_result"},
    ]


def test_attachment_path_key_normalizes_windows_paths_on_unix() -> None:
    assert _attachment_path_key(r"C:\Desktop\report.pdf") == _attachment_path_key(
        r"c:\desktop\REPORT.pdf"
    )


def test_runner_marks_external_context_and_disables_memory_generation(tmp_path, monkeypatch):
    events: list[dict] = []
    runner_events = [
        AgentEvent.tool_call(
            "search-1",
            "web_search",
            {"query": "current release"},
        ),
        AgentEvent.tool_result(
            "search-1",
            "External search results",
            status="success",
            result_kind="search",
        ),
        AgentEvent.agent_message_completed(
            "The current release is documented externally.",
            source="model_final",
        ),
    ]
    session = _Session(tmp_path, events, runner_events=runner_events)
    session._model_runtime_for_conversation = lambda _conversation_id: None
    monkeypatch.setattr(
        "backend.ws.agent_runner.load_config",
        lambda cwd=None: AppConfig(llm=LLMSettings(
            api_key="test-key",
            provider="openai",
            base_url="https://api.openai.com/v1",
            model="gpt-test",
        ), memories=MemorySettings(disable_on_external_context=True)),
    )
    monkeypatch.setattr("backend.ws.agent_runner.get_llm_provider", lambda: "openai")
    monkeypatch.setattr("backend.ws.agent_runner.get_available_models", lambda provider="openai": ["gpt-test"])
    monkeypatch.setattr(
        "backend.ws.agent_runner._get_or_create_session_llm",
        lambda session, **_kwargs: _NoopLLM(),
    )

    _run_session_scenario(session, session._run_agent_locked(
        "Find the current release",
        conversation_id="conv_runnerdone",
        metadata={
            "agent_runtime": default_runtime(),
            "assistant_message_id": "assistant-polluted",
            "user_message_id": "user-polluted",
        },
    ))

    saved = session.conversation_repo.get_conversation("conv_runnerdone")
    assert saved is not None
    assert saved.memory_polluted is True
    assert saved.memory_pollution_sources == ["web_search"]
    assert saved.memory_mode == "polluted"
    assert saved.summary
    assert not any(event.get("type") == "conversation.list" for event in events)
    done_index = next(
        index for index, event in enumerate(events) if event.get("type") == "done"
    )
    summary_index = next(
        index
        for index, event in enumerate(events)
        if event.get("type") == "conversation.summary.updated"
    )
    assert done_index < summary_index
    assert events[summary_index]["memory_polluted"] is True
    assert events[summary_index]["memory_pollution_sources"] == ["web_search"]


def test_runner_persists_all_yielded_provider_progress_for_restore(
    tmp_path,
    monkeypatch,
) -> None:
    events: list[dict] = []
    runner_events = [
        AgentEvent.progress(
            "Searching the web",
            id="provider:web-restore",
            stage="tool",
            phase="tool",
            status="running",
            label="Web search",
            visibility="timeline",
            ephemeral=True,
        ),
        AgentEvent.progress(
            "Web search completed",
            id="provider:web-restore",
            stage="tool",
            phase="tool",
            status="completed",
            label="Web search",
            visibility="timeline",
        ),
        AgentEvent.progress(
            "Provider code prepared",
            id="provider:code-restore",
            stage="tool",
            phase="tool",
            status="running",
            label="Code execution",
            detail="Code: 34 characters",
            visibility="timeline",
            ephemeral=True,
        ),
        AgentEvent.progress(
            "Provider code execution completed",
            id="provider:code-restore",
            stage="tool",
            phase="tool",
            status="completed",
            label="Code execution",
            visibility="timeline",
        ),
        AgentEvent.progress(
            "MCP tool call prepared: lookup",
            id="provider:mcp-restore",
            stage="tool",
            phase="tool",
            status="running",
            label="MCP tool",
            detail=(
                "Server: audit-local · Tool: lookup · "
                "Arguments: 38 characters"
            ),
            visibility="timeline",
            ephemeral=True,
        ),
        AgentEvent.progress(
            "MCP tool completed: lookup",
            id="provider:mcp-restore",
            stage="tool",
            phase="tool",
            status="completed",
            label="MCP tool",
            detail="Server: audit-local · Tool: lookup",
            visibility="timeline",
        ),
        AgentEvent.agent_message_completed(
            "Provider projection complete.",
            source="model_final",
        ),
    ]
    session = _Session(tmp_path, events, runner_events=runner_events)
    monkeypatch.setattr(
        "backend.ws.agent_runner.load_config",
        lambda cwd=None, **_kwargs: AppConfig(llm=LLMSettings(api_key="test-key")),
    )
    monkeypatch.setattr(
        "backend.ws.agent_runner.get_llm_provider",
        lambda: "openai",
    )
    monkeypatch.setattr(
        "backend.ws.agent_runner.get_available_models",
        lambda provider="openai": ["gpt-test"],
    )
    monkeypatch.setattr(
        "backend.llm.model_registry.create_session_llm",
        lambda config, model_override=None, **_kwargs: _NoopLLM(),
    )

    _run_session_scenario(session,
        session._run_agent_locked(
            "Audit provider projection",
            conversation_id="conv_runnerdone",
            metadata={
                "agent_runtime": default_runtime(),
                "assistant_message_id": "assistant-provider-restore",
                "user_message_id": "user-provider-restore",
            },
        )
    )

    saved = session.conversation_repo.get_conversation("conv_runnerdone")
    assert saved is not None
    progress = saved.context_snapshot["ui_agent_state"]["agentProgress"]
    assert [item["id"] for item in progress] == [
        "provider:web-restore",
        "provider:code-restore",
        "provider:mcp-restore",
    ]
    assert [item["status"] for item in progress] == [
        "completed",
        "completed",
        "completed",
    ]
    assert progress[1]["detail"] == "Code: 34 characters"
    assert progress[2]["detail"] == (
        "Server: audit-local · Tool: lookup · Arguments: 38 characters"
    )
    assert saved.context_snapshot["_ui_agent_state_revision"] > 0


def test_ui_agent_snapshot_preserves_partial_subagent_result() -> None:
    state = _ui_agent_state_for_event(None, "subagent.done", {
        "subagent_id": "sa-partial",
        "status": "partial",
        "summary": "Found two causes",
        "termination_reason": "deadline_exceeded",
        "initiator": "runtime",
        "result": {
            "content": "Found two causes",
            "error": "deadline reached",
        },
        "record": {
            "agent_type": "explore",
            "parent_run_id": "run-parent",
            "objective": "Inspect rendering",
            "checkpoint_id": "checkpoint-1",
        },
    })

    assert state is not None
    assert state["subagents"] == [
        {
            "id": "sa-partial",
            "role": "explore",
            "status": "partial",
            "summary": "Found two causes",
            "resultAvailable": True,
            "resultContent": "Found two causes",
            "resultError": "deadline reached",
            "terminationReason": "deadline_exceeded",
            "terminationInitiator": "runtime",
            "checkpointId": "checkpoint-1",
            "objective": "Inspect rendering",
            "parentRunId": "run-parent",
        }
    ]


def test_ui_agent_snapshot_treats_legacy_empty_error_as_success() -> None:
    state = _ui_agent_state_for_event(None, "subagent.done", {
        "subagent_id": "sa-completed",
        "status": "completed",
        "summary": "三个子任务都已完成",
        # Older persisted events used an empty object as "no error".
        "error": {},
        "result": {"status": "completed", "content": "完成结果"},
    })

    assert state is not None
    assert state["subagents"][0]["status"] == "done"
    assert state["subagents"][0]["resultContent"] == "完成结果"
    assert "resultError" not in state["subagents"][0]


def test_ui_agent_snapshot_preserves_typed_progress() -> None:
    state = _ui_agent_state_for_event(None, "agent.progress", {
        "id": "tool:call-1",
        "stage": "tool",
        "status": "running",
        "message": "Running read_file",
    })

    assert state is not None
    assert state["agentProgress"][0]["message"] == "Running read_file"


def test_ui_agent_snapshot_removes_debug_provider_completion() -> None:
    state = _ui_agent_state_for_event(None, "agent.progress", {
        "id": "provider:request-1",
        "stage": "status",
        "status": "running",
        "message": "模型正在响应",
        "provider_state": "responding",
    })
    assert state is not None

    next_state = _ui_agent_state_for_event(state, "agent.progress", {
        "id": "provider:request-1",
        "stage": "status",
        "status": "completed",
        "message": "提供商响应完成",
        "provider_state": "completed",
        "visibility": "debug",
    })

    assert next_state is not None
    assert next_state["agentProgress"] == []


def test_ui_agent_snapshot_preserves_image_and_cache_progress_contract() -> None:
    image_state = _ui_agent_state_for_event(None, "agent.progress", {
        "id": "provider:image-generation-1",
        "stage": "image_generation",
        "status": "running",
        "message": "正在生成图像",
        "phase": "image_generation",
    })
    cache_state = _ui_agent_state_for_event(None, "agent.progress", {
        "id": "cache:lookup-1",
        "stage": "cache",
        "status": "partial",
        "message": "缓存只命中了一部分",
        "phase": "cache",
    })

    assert image_state is not None
    assert image_state["agentProgress"][0]["stage"] == "image_generation"
    assert cache_state is not None
    assert cache_state["agentProgress"][0]["stage"] == "cache"
    assert cache_state["agentProgress"][0]["status"] == "partial"


def test_ui_agent_snapshot_keeps_provider_detail_and_terminal_status() -> None:
    state = _ui_agent_state_for_event(None, "agent.progress", {
        "id": "provider:mcp-sticky",
        "stage": "tool",
        "status": "running",
        "message": "MCP tool call prepared: lookup",
        "detail": (
            "Server: audit-local · Tool: lookup · Arguments: 38 characters"
        ),
    })
    assert state is not None

    state = _ui_agent_state_for_event(state, "agent.progress", {
        "id": "provider:mcp-sticky",
        "stage": "tool",
        "status": "completed",
        "message": "MCP tool completed: lookup",
        "detail": "Server: audit-local · Tool: lookup",
    })
    assert state is not None
    state = _ui_agent_state_for_event(state, "agent.progress", {
        "id": "provider:mcp-sticky",
        "stage": "tool",
        "status": "running",
        "message": "MCP tool in progress: lookup",
    })
    assert state is not None

    progress = state["agentProgress"][0]
    assert progress["status"] == "completed"
    assert progress["message"] == "MCP tool completed: lookup"
    assert progress["detail"] == (
        "Server: audit-local · Tool: lookup · Arguments: 38 characters"
    )


def test_ui_agent_snapshot_never_persists_running_tool_as_summary() -> None:
    state = _ui_agent_state_for_event(None, "subagent.progress", {
        "subagent_id": "sa-running",
        "tool_name": "read_file",
        "detail": "Running read_file",
        "current_activity": "Running read_file",
        "summary": "查询北京天气",
    })

    assert state is not None
    assert state["subagents"][0]["summary"] == "查询北京天气"


def test_ui_agent_snapshot_keeps_explicit_empty_tool_at_the_next_model_request() -> None:
    state = _ui_agent_state_for_event(None, "subagent.progress", {
        "subagent_id": "child-real", "tool_name": "list_files", "iteration": 1, "waiting_on": "tool",
    })
    state = _ui_agent_state_for_event(state, "subagent.progress", {
        "subagent_id": "child-real", "tool_name": "", "iteration": 2, "waiting_on": "model",
        "snapshot": {"current_tool": "", "waiting_on": "model", "iteration": 2, "last_progress_at": 4567},
    })
    row = state["subagents"][0]
    assert row["currentTool"] == "" and row["waitingOn"] == "model" and row["iteration"] == 2
    assert row["lastProgressAt"] == 4567


def test_ui_agent_snapshot_keeps_all_children_and_live_identity_metadata() -> None:
    state = None
    for index in range(35):
        state = _ui_agent_state_for_event(state, "subagent.start", {
            "subagent_id": f"child-{index}", "parent_id": "parent", "role": "explore",
            "record": {"agent_path": f"/root/child-{index}", "mailbox_epoch": 1,
                       "teammate_name": f"Agent {index}", "team_name": "review",
                       "depends_on": ["schema"], "read_only": True},
        })
    assert state is not None
    assert len(state["subagents"]) == 35
    assert state["subagents"][0]["id"] == "child-0"
    state = _ui_agent_state_for_event(state, "subagent.progress", {
        "subagent_id": "child-0", "status": "blocked",
        "snapshot": {"agent_path": "/root/child-0", "mailbox_epoch": 1,
                     "awaiting_plan_approval": True, "active_plan_request_id": "plan-0",
                     "blocked_by": ["schema"], "is_idle": False},
    })
    assert state is not None
    row = state["subagents"][0]
    assert row["status"] == "blocked"
    assert row["role"] == "explore"
    assert row["agentPath"] == "/root/child-0"
    assert row["parentRunId"] == "parent"
    assert row["teammateName"] == "Agent 0"
    assert row["teamName"] == "review"
    assert row["awaitingPlanApproval"] is True
    assert row["activePlanRequestId"] == "plan-0"
    assert row["blockedBy"] == ["schema"]
    assert row["readOnly"] is True
    assert len(state["subagents"]) == 35


def test_ui_agent_terminal_refresh_preserves_known_identity_but_clears_resolved_attention() -> None:
    state = {"subagents": [{
        "id": "child-known", "role": "explore", "status": "blocked",
        "agentPath": "/root/known", "parentRunId": "parent-known", "taskId": "layout-task",
        "teammateName": "Ada", "teamName": "review", "blockedBy": ["schema"],
        "awaitingPlanApproval": True, "activePlanRequestId": "plan-known",
    }]}
    refreshed = _ui_agent_state_for_event(state, "subagent.done", {
        "subagent_id": "child-known", "status": "completed", "summary": "完成布局检查",
        "parent_run_id": "", "agent_path": "", "task_id": "",
        "snapshot": {"parent_run_id": "", "agent_path": "", "task_id": "", "teammate_name": "", "team_name": "",
                     "blocked_by": [], "awaiting_plan_approval": False, "active_plan_request_id": ""},
    })
    assert refreshed is not None
    row = refreshed["subagents"][0]
    assert row["status"] == "done"
    assert row["summary"] == "完成布局检查"
    assert row["parentRunId"] == "parent-known"
    assert row["agentPath"] == "/root/known"
    assert row["taskId"] == "layout-task"
    assert row["teammateName"] == "Ada"
    assert row["teamName"] == "review"
    assert row["blockedBy"] == []
    assert row["awaitingPlanApproval"] is False
    assert row["activePlanRequestId"] == ""


def test_ui_agent_reconcile_recovers_children_omitted_by_old_twenty_row_snapshot() -> None:
    records = [{"subagent_id": f"child-{index}", "parent_run_id": "parent", "status": "completed",
                "agent_path": f"/root/child-{index}", "mailbox_epoch": 1,
                "teammate_name": f"Agent {index}", "objective": f"Task {index}"} for index in range(35)]

    class Runtime:
        def list_runs(self, *, conversation_id, include_subagents, include_swarm=True):
            assert conversation_id == "conversation-owner"
            assert include_subagents is True
            return {"subagents": records}

        def get_subagent_snapshot(self, subagent_id, *, include_result):
            assert include_result is True
            return next(record for record in records if record["subagent_id"] == subagent_id)

        def get_run(self, _run_id):
            return SimpleNamespace(conversation_id="conversation-owner")

    state, changed = _reconcile_ui_agent_state_with_runtime(
        {"subagents": [{"id": f"child-{index}", "status": "done"} for index in range(15, 35)]},
        runtime=Runtime(), conversation_id="conversation-owner",
    )
    assert changed is True
    assert len(state["subagents"]) == 35
    assert {row["id"] for row in state["subagents"]} == {f"child-{index}" for index in range(35)}
    first = next(row for row in state["subagents"] if row["id"] == "child-0")
    assert first["agentPath"] == "/root/child-0"
    assert first["teammateName"] == "Agent 0"
    assert first["status"] == "done"


def test_ui_agent_snapshot_does_not_regress_terminal_subagent_to_running() -> None:
    state = _ui_agent_state_for_event(None, "subagent.done", {
        "subagent_id": "sa-sticky",
        "status": "completed",
        "summary": "完成天气查询",
    })
    assert state is not None

    next_state = _ui_agent_state_for_event(state, "subagent.progress", {
        "subagent_id": "sa-sticky",
        "summary": "仍在运行",
        "tool_name": "web_search",
    })

    assert next_state is not None
    assert next_state["subagents"][0]["status"] == "done"
    assert next_state["subagents"][0]["summary"] == "完成天气查询"


def test_ui_agent_snapshot_reconciles_stale_running_child_from_durable_runtime() -> None:
    class _Runtime:
        @staticmethod
        def list_runs(*, conversation_id, include_subagents, include_swarm=True):
            assert conversation_id == "conv-weather"
            assert include_subagents is True
            return {"subagents": [{"subagent_id": "sa-stale"}]}

        @staticmethod
        def get_subagent_snapshot(subagent_id, *, include_result=True):
            assert subagent_id == "sa-stale"
            assert include_result is True
            return {
                "subagent_id": subagent_id,
                "parent_run_id": "run-parent",
                "agent_type": "general-purpose",
                "status": "completed",
                "summary": "广州天气完成",
                "duration_ms": 14556,
                "iterations": 3,
                "tool_call_count": 2,
                "termination_reason": "success",
                "result": {
                    "status": "completed",
                    "content": "广州晴，31°C。",
                },
            }

        @staticmethod
        def get_run(run_id):
            assert run_id == "run-parent"
            return SimpleNamespace(conversation_id="conv-weather")

    state, changed = _reconcile_ui_agent_state_with_runtime(
        {
            "plan": None,
            "todos": [],
            "subagents": [{
                "id": "sa-stale",
                "role": "general-purpose",
                "status": "running",
                "summary": "调研广州天气",
                "parentRunId": "run-parent",
            }],
            "agentProgress": [],
        },
        runtime=_Runtime(),
        conversation_id="conv-weather",
    )

    assert changed is True
    assert state["subagents"] == [{
        "id": "sa-stale",
        "role": "general-purpose",
        "status": "done",
        "summary": "广州天气完成",
        "parentRunId": "run-parent",
        "taskId": "sa-stale",
        "resultAvailable": True,
        "resultContent": "广州晴，31°C。",
        "durationMs": 14556,
        "iteration": 3,
        "toolCallCount": 2,
        "terminationReason": "success",
        "terminationInitiator": "runtime",
        # This old result has no retained execution-start timestamp. Its
        # duration and completion cannot invent one during restoration.
        "startedAt": 0,
        "recencyAt": 0,
    }]
    refreshed, changed_again = _reconcile_ui_agent_state_with_runtime(
        state, runtime=_Runtime(), conversation_id="conv-weather",
    )
    assert changed_again is False
    assert refreshed["subagents"][0]["startedAt"] == 0
    assert refreshed["subagents"][0]["recencyAt"] == 0


def test_persisted_ui_agent_snapshot_is_repaired_before_restore(tmp_path, monkeypatch) -> None:
    session = _Session(tmp_path, [])
    session.conversation_repo.save_context_snapshot(
        "conv_runnerdone",
        {
            "history": [],
            "ui_agent_state": {
                "plan": None,
                "todos": [],
                "subagents": [{
                    "id": "sa-restored",
                    "role": "general-purpose",
                    "status": "running",
                    "summary": "调研广州天气",
                    "parentRunId": "run-parent",
                }],
                "agentProgress": [],
            },
            "_ui_agent_state_revision": 7,
        },
    )

    class _Runtime:
        @staticmethod
        def list_runs(*, conversation_id, include_subagents, include_swarm=True):
            return {"subagents": [{"subagent_id": "sa-restored"}]}

        @staticmethod
        def get_subagent_snapshot(subagent_id, *, include_result=True):
            return {
                "subagent_id": subagent_id,
                "parent_run_id": "run-parent",
                "agent_type": "general-purpose",
                "status": "completed",
                "summary": "广州天气完成",
                "result": {"status": "completed", "content": "广州晴，31°C。"},
            }

        @staticmethod
        def get_run(run_id):
            return SimpleNamespace(conversation_id="conv_runnerdone")

    monkeypatch.setattr("backend.ws.agent_runner.default_runtime", lambda: _Runtime())

    refreshed = _run_session_scenario(session,
        session.reconcile_persisted_ui_agent_state("conv_runnerdone")
    )

    assert refreshed is not None
    saved = session.conversation_repo.get_conversation("conv_runnerdone")
    assert saved is not None
    row = saved.context_snapshot["ui_agent_state"]["subagents"][0]
    assert row["status"] == "done"
    assert row["resultContent"] == "广州晴，31°C。"
    assert saved.context_snapshot["_ui_agent_state_revision"] > 7


def test_persisted_ui_agent_reconcile_reuses_loaded_conversation(tmp_path, monkeypatch) -> None:
    session = _Session(tmp_path, [])
    loaded = session.conversation_repo.get_conversation("conv_runnerdone")
    assert loaded is not None

    def unexpected_reload(_conversation_id: str):
        raise AssertionError("already-loaded conversation must not be read again")

    monkeypatch.setattr(session.conversation_repo, "get_conversation", unexpected_reload)

    refreshed = _run_session_scenario(session,
        session.reconcile_persisted_ui_agent_state(
            "conv_runnerdone",
            conversation=loaded,
        )
    )

    assert refreshed is loaded


def test_persisted_ui_agent_reconcile_keeps_projection_ownership_through_patch(
    tmp_path,
    monkeypatch,
) -> None:
    session = _Session(tmp_path, [])
    session.conversation_repo.save_context_snapshot(
        "conv_runnerdone",
        {
            "ui_agent_state": {
                "plan": None,
                "todos": [],
                "subagents": [{
                    "id": "sa-owned",
                    "role": "general-purpose",
                    "status": "running",
                    "summary": "owned reconcile",
                    "parentRunId": "run-parent",
                }],
                "agentProgress": [],
            },
            "_ui_agent_state_revision": 1,
        },
    )

    class _Runtime:
        @staticmethod
        def list_runs(*, conversation_id, include_subagents, include_swarm=True):
            return {"subagents": [{"subagent_id": "sa-owned"}]}

        @staticmethod
        def get_subagent_snapshot(subagent_id, *, include_result=True):
            return {
                "subagent_id": subagent_id,
                "parent_run_id": "run-parent",
                "agent_type": "general-purpose",
                "status": "completed",
                "summary": "owned reconcile complete",
                "result": {"status": "completed", "content": "done"},
            }

        @staticmethod
        def get_run(run_id):
            return SimpleNamespace(conversation_id="conv_runnerdone")

    monkeypatch.setattr("backend.ws.agent_runner.default_runtime", lambda: _Runtime())
    original_patch = session.conversation_repo.patch_context_snapshot
    ownership_observed: list[bool] = []

    def owned_patch(*args, **kwargs):
        ownership_observed.append(
            session._conversation_projection_lock("conv_runnerdone").locked()
        )
        return original_patch(*args, **kwargs)

    monkeypatch.setattr(
        session.conversation_repo,
        "patch_context_snapshot",
        owned_patch,
    )

    _run_session_scenario(session, session.reconcile_persisted_ui_agent_state("conv_runnerdone"))

    assert ownership_observed == [True]


def test_automatic_compaction_uses_conversation_projection_ownership() -> None:
    ownership_observed: list[bool] = []

    async def scenario() -> None:
        lock = asyncio.Lock()
        builder = SimpleNamespace(export_snapshot=lambda: {"history": [], "compaction_count": 1})

        class _Repository:
            @staticmethod
            def get_conversation(conversation_id: str):
                return SimpleNamespace(revision=3, context_snapshot={})

            @staticmethod
            def commit_compaction(conversation_id: str, **kwargs):
                ownership_observed.append(lock.locked())
                return SimpleNamespace(id=conversation_id)

        await _commit_automatic_compaction(
            _Repository(),
            conversation_id="conversation-auto-compact-owned",
            context_builder=builder,
            summary="owned summary",
            projection_lock=lock,
        )

    _run_session_scenario(None, scenario())

    assert ownership_observed == [True]


def test_runner_sends_done_when_filtered_stream_omits_done(tmp_path, monkeypatch):
    events: list[dict] = []
    session = _Session(tmp_path, events)

    monkeypatch.setattr(
        "backend.ws.agent_runner.load_config",
        lambda cwd=None, **_kwargs: AppConfig(llm=LLMSettings(api_key="test-key")),
    )
    monkeypatch.setattr(
        "backend.ws.agent_runner.get_llm_provider",
        lambda: "openai",
    )
    monkeypatch.setattr(
        "backend.ws.agent_runner.get_available_models",
        lambda provider="openai": ["gpt-test"],
    )
    monkeypatch.setattr(
        "backend.llm.model_registry.create_session_llm",
        lambda config, model_override=None, **_kwargs: _NoopLLM(),
    )

    _run_session_scenario(session,
        session._run_agent_locked(
            "写一个 html",
            conversation_id="conv_runnerdone",
            metadata={
                "agent_runtime": default_runtime(),
                "assistant_message_id": "assistant_local",
                "user_message_id": "user_local",
            },
        )
    )

    done_events = [event for event in events if event.get("type") == "done"]
    assert len(done_events) == 1
    assert done_events[0]["conversation_id"] == "conv_runnerdone"
    assert done_events[0]["message_id"] == "assistant_local"
    saved = session.conversation_repo.get_conversation("conv_runnerdone")
    assert saved is not None
    assert saved.transcript[0]["id"] == "user_local"
    assert saved.transcript[-1]["role"] == "assistant"
    assert saved.transcript[-1]["content"] == "文件已经写好了。"


def test_new_turn_replays_terminal_projection_before_resetting_context(
    tmp_path,
    monkeypatch,
) -> None:
    events: list[dict] = []
    session = _Session(tmp_path, events)
    mutation_order: list[str] = []

    async def replay_before_reset(repository, journal, *, conversation_id):
        assert repository is session.conversation_repo
        assert conversation_id == "conv_runnerdone"
        assert session._conversation_projection_lock(conversation_id).locked()
        mutation_order.append("replay")

    original_save = session.conversation_repo.save_context_snapshot
    retained_children = [{"id": "historical-child", "role": "explore", "status": "done", "agentPath": "/root/historical-child", "mailboxEpoch": 2,
                          "resultContent": "Retained child answer", "displayName": "Historical child"}]
    original_save("conv_runnerdone", {"ui_agent_state": {"plan": None,
        "todos": [{"id": "previous-turn", "content": "Previous completed work", "status": "completed"}],
        "subagents": retained_children, "agentProgress": []}})

    commit_admission = session.conversation_repo.commit_turn_admission
    def tracked_admission(conversation_id, **kwargs):
        mutation_order.append("admit")
        assert kwargs["context_snapshot"]["ui_agent_state"]["todos"] == []
        assert kwargs["context_snapshot"]["ui_agent_state"]["subagents"] == retained_children
        assert kwargs["return_record"] is False
        return commit_admission(conversation_id, **kwargs)

    monkeypatch.setattr(
        "backend.ws.agent_runner._replay_pending_conversation_projections",
        replay_before_reset,
    )
    monkeypatch.setattr(
        session.conversation_repo,
        "commit_turn_admission",
        tracked_admission,
    )
    monkeypatch.setattr(
        "backend.ws.agent_runner.load_config",
        lambda cwd=None, **_kwargs: AppConfig(llm=LLMSettings(api_key="test-key")),
    )
    monkeypatch.setattr("backend.ws.agent_runner.get_llm_provider", lambda: "openai")
    monkeypatch.setattr(
        "backend.ws.agent_runner.get_available_models",
        lambda provider="openai": ["gpt-test"],
    )
    monkeypatch.setattr(
        "backend.llm.model_registry.create_session_llm",
        lambda config, model_override=None, **_kwargs: _NoopLLM(),
    )

    _run_session_scenario(session,
        session._run_agent_locked(
            "start after recovery",
            conversation_id="conv_runnerdone",
            metadata={
                "assistant_message_id": "assistant-after-recovery",
                "user_message_id": "user-after-recovery",
            },
        )
    )

    assert mutation_order[:2] == ["replay", "admit"]
    saved = session.conversation_repo.get_conversation("conv_runnerdone")
    assert saved.context_snapshot["ui_agent_state"]["subagents"] == retained_children


def test_runner_persists_partial_work_and_replaces_it_when_user_cancels(tmp_path, monkeypatch):
    import threading
    events: list[dict] = []
    session = _Session(tmp_path, events)
    tool_started = asyncio.Event()
    release_projection = threading.Event()
    projection_committed = threading.Event()
    original_commit = session.conversation_repo.commit_turn_projection

    def commit_projection(*args, **kwargs):
        if kwargs.get("partial"):
            assert release_projection.wait(10)
        result = original_commit(*args, **kwargs)
        if kwargs.get("partial"):
            projection_committed.set()
        return result

    monkeypatch.setattr(session.conversation_repo, "commit_turn_projection", commit_projection)

    async def blocking_runner(**kwargs):
        await _admit_runner_turn(kwargs)
        context_builder = kwargs["context_builder"]
        context_builder.append_assistant_tool_calls([
            ToolCallEvent(
                id="tool-running",
                name="read_file",
                arguments={"file_path": "README.md"},
            ),
        ])
        yield AgentEvent.tool_call(
            "tool-running",
            "read_file",
            {"file_path": "README.md"},
        )
        tool_started.set()
        await asyncio.Event().wait()

    session.query_engine = QueryEngine(runner=blocking_runner)
    monkeypatch.setattr("backend.ws.agent_runner.load_config", lambda cwd=None, **_kwargs: AppConfig(llm=LLMSettings(api_key="test-key")))
    monkeypatch.setattr("backend.ws.agent_runner.get_llm_provider", lambda: "openai")
    monkeypatch.setattr("backend.ws.agent_runner.get_available_models", lambda provider="openai": ["gpt-test"])
    monkeypatch.setattr("backend.llm.model_registry.create_session_llm", lambda config, model_override=None, **_kwargs: _NoopLLM())

    async def scenario() -> None:
        task = asyncio.create_task(session._run_agent_locked(
            "inspect",
            conversation_id="conv_runnerdone",
            metadata={
                "agent_runtime": default_runtime(),
                "assistant_message_id": "assistant-cancelled",
                "user_message_id": "user-cancelled",
            },
        ))
        await asyncio.wait_for(tool_started.wait(), timeout=10)
        # Tool execution waits for its journal fact, not the derived UI view.
        assert not projection_committed.is_set()
        release_projection.set()
        assert await asyncio.to_thread(projection_committed.wait, 10)
        partial = ConversationRepository(session.conversation_repo._base_dir).get_conversation("conv_runnerdone")
        assert partial is not None
        assert partial.transcript[-1]["id"] == "assistant-cancelled"
        assert partial.transcript[-1]["terminal_status"] == "partial"
        assert partial.transcript[-1]["tool_calls"][0]["status"] == "partial"
        assert [message["role"] for message in partial.context_snapshot["history"]][-2:] == [
            "user",
            "assistant",
        ]
        assert partial.context_snapshot["history"][-1]["tool_calls"][0]["id"] == "tool-running"

        task.cancel()
        await task


    _run_session_scenario(session, scenario())

    restored = ConversationRepository(session.conversation_repo._base_dir).get_conversation("conv_runnerdone")
    assert restored is not None
    assistant_messages = [
        message for message in restored.transcript
        if message.get("id") == "assistant-cancelled"
    ]
    assert len(assistant_messages) == 1
    assert assistant_messages[0]["terminal_status"] == "cancelled"
    assert assistant_messages[0]["tool_calls"][0]["status"] == "cancelled"
    assert next(event for event in events if event.get("type") == "done")["status"] == "cancelled"


def test_projection_flush_does_not_wait_on_debounce_task_holding_the_same_lock(tmp_path):
    session = _Session(tmp_path, [])

    async def scenario() -> None:
        session._persist_ui_agent_state_event(
            "conv_runnerdone",
            "task.update",
            {
                "message_id": "assistant-old",
                "id": "todo-1",
                "content": "finish projection",
                "status": "in_progress",
            },
        )
        lock = session._conversation_projection_lock("conv_runnerdone")
        async with lock:
            await asyncio.wait_for(
                session._flush_ui_agent_state_now_unlocked("conv_runnerdone"),
                timeout=1,
            )

    _run_session_scenario(session, scenario())
    saved = session.conversation_repo.get_conversation("conv_runnerdone")
    assert saved is not None
    assert saved.context_snapshot["ui_agent_state"]["todos"][0]["id"] == "todo-1"


def test_projection_flush_keeps_pending_state_when_persistence_fails(tmp_path, monkeypatch):
    session = _Session(tmp_path, [])
    original_patch = session.conversation_repo.patch_context_snapshot
    attempts = 0

    def flaky_patch(*args, **kwargs):
        nonlocal attempts
        attempts += 1
        if attempts == 1:
            raise OSError("projection disk unavailable")
        return original_patch(*args, **kwargs)

    monkeypatch.setattr(
        session.conversation_repo,
        "patch_context_snapshot",
        flaky_patch,
    )

    async def scenario() -> None:
        session._persist_ui_agent_state_event(
            "conv_runnerdone",
            "task.update",
            {
                "id": "todo-retry",
                "content": "retry projection",
                "status": "in_progress",
            },
        )
        await session._flush_ui_agent_state_now("conv_runnerdone")
        assert "conv_runnerdone" in session.ui_agent_state_store.pending
        await session._flush_ui_agent_state_now("conv_runnerdone")

    _run_session_scenario(session, scenario())
    assert "conv_runnerdone" not in session.ui_agent_state_store.pending
    saved = session.conversation_repo.get_conversation("conv_runnerdone")
    assert saved is not None
    assert saved.context_snapshot["ui_agent_state"]["todos"][0]["id"] == "todo-retry"


def test_reconcile_retries_retained_pending_state_before_runtime_merge(tmp_path, monkeypatch):
    session = _Session(tmp_path, [])
    original_patch = session.conversation_repo.patch_context_snapshot
    attempts = 0

    def flaky_patch(*args, **kwargs):
        nonlocal attempts
        attempts += 1
        if attempts == 1:
            raise OSError("projection disk unavailable")
        return original_patch(*args, **kwargs)

    monkeypatch.setattr(session.conversation_repo, "patch_context_snapshot", flaky_patch)

    async def scenario() -> object:
        session._persist_ui_agent_state_event(
            "conv_runnerdone",
            "task.update",
            {
                "id": "todo-reconcile",
                "content": "keep this todo",
                "status": "in_progress",
            },
        )
        return await session.reconcile_persisted_ui_agent_state("conv_runnerdone")

    refreshed = _run_session_scenario(session, scenario())

    assert refreshed is not None
    saved = session.conversation_repo.get_conversation("conv_runnerdone")
    assert saved is not None
    assert saved.context_snapshot["ui_agent_state"]["todos"][0]["id"] == "todo-reconcile"
    assert "conv_runnerdone" not in session.ui_agent_state_store.pending


def test_late_terminal_turn_events_are_fenced_but_next_turn_is_accepted(tmp_path):
    session = _Session(tmp_path, [])

    async def scenario() -> None:
        session._terminal_projection_fences = {
            "conv_runnerdone": "assistant-terminal",
        }
        session._persist_ui_agent_state_event(
            "conv_runnerdone",
            "task.update",
            {
                "message_id": "assistant-terminal",
                "id": "old-todo",
                "content": "late event",
                "status": "in_progress",
            },
        )
        assert "conv_runnerdone" not in getattr(session, "_ui_agent_state_pending", {})

        # The same parent delivery fence cannot erase a child which finishes
        # after its parent turn; its own incarnation and conversation own it.
        session._persist_ui_agent_state_event(
            "conv_runnerdone",
            "subagent.done",
            {"message_id": "assistant-terminal", "subagent_id": "late-child", "agent_path": "/root/late-child", "mailbox_epoch": 2,
             "status": "completed", "result": {"content": "Child completed after parent", "status": "completed"}},
        )

        session._persist_ui_agent_state_event(
            "conv_runnerdone",
            "task.update",
            {
                "message_id": "assistant-next",
                "id": "new-todo",
                "content": "next turn",
                "status": "in_progress",
            },
        )
        await session._flush_ui_agent_state_now("conv_runnerdone")

    _run_session_scenario(session, scenario())
    saved = session.conversation_repo.get_conversation("conv_runnerdone")
    assert saved is not None
    assert saved.context_snapshot["ui_agent_state"]["todos"][0]["id"] == "new-todo"
    assert saved.context_snapshot["ui_agent_state"]["subagents"][0]["id"] == "late-child"
    assert saved.context_snapshot["ui_agent_state"]["subagents"][0]["mailboxEpoch"] == 2


@pytest.mark.parametrize("paused", [False, True])
def test_regeneration_keeps_accepted_queued_inputs_across_admission_and_restart(tmp_path, monkeypatch, paused):
    from backend.ws.durable_user_queue import DurableUserMessageQueue

    session = _Session(tmp_path, [])
    session.refresh_llm_selection = lambda: None
    async def runner(**kwargs):
        await _admit_runner_turn(kwargs)
        await kwargs["metadata"]["publish_turn_admission"](boundary_input=SimpleNamespace(consumed_steer=None))
        yield AgentEvent.agent_message_completed("Actual reply", source="model_final")
        yield AgentEvent.done()
    session.query_engine = QueryEngine(runner=runner)
    monkeypatch.setattr("backend.ws.agent_runner.load_config", lambda cwd=None, **_kwargs: AppConfig(llm=LLMSettings(api_key="test-key")))
    monkeypatch.setattr("backend.ws.agent_runner.get_llm_provider", lambda: "openai")
    monkeypatch.setattr("backend.ws.agent_runner.get_available_models", lambda provider="openai": ["gpt-test"])
    monkeypatch.setattr("backend.llm.model_registry.create_session_llm", lambda config, model_override=None, **_kwargs: _NoopLLM())
    queue_path = session.run_manager.durable_queue.path.parent

    async def scenario():
        await session._run_agent_locked("original", conversation_id="conv_runnerdone",
            metadata={"assistant_message_id": "first-answer", "user_message_id": "first-user"})
        conversation = session.conversation_repo.get_conversation("conv_runnerdone")
        retry = session.conversation_runtime.prepare_retry_from_message(conversation=conversation, retry_from_message_id="first-user")
        assert retry is not None
        for index in (1, 2):
            session.run_manager.add_queued_user_message("conv_runnerdone", UserCommand("user_message", {
                "content": f"queued {index}", "conversation_id": "conv_runnerdone",
                "user_message_id": f"queued-user-{index}", "assistant_message_id": f"queued-answer-{index}",
            }))
        if paused:
            session.run_manager.set_user_queue_paused("conv_runnerdone", "previous-stop")
        assert len(session.run_manager.queued_user_messages("conv_runnerdone")) == 2
        await session._run_agent_locked("original", conversation_id="conv_runnerdone", metadata={
            "assistant_message_id": "retry-answer", "user_message_id": "retry-user", "_retry_projection": retry,
            "retry_from_message_id": "first-user"})
        transcript = session.conversation_repo.get_conversation("conv_runnerdone").transcript
        assert any(item.get("id") == "retry-answer" for item in transcript)
        assert [item.data["content"] for item in session.run_manager.queued_user_messages("conv_runnerdone")] == ["queued 1", "queued 2"]
        assert session.run_manager.user_queue_pause_token("conv_runnerdone") == ("previous-stop" if paused else "")

    _run_session_scenario(session, scenario())
    reopened = DurableUserMessageQueue(session_id="shared", root_dir=queue_path, shared_inputs=True)
    try:
        assert [item.data["content"] for item in reopened.pending_user_messages("conv_runnerdone")] == ["queued 1", "queued 2"]
        assert reopened.paused_user_queues().get("conv_runnerdone", "") == ("previous-stop" if paused else "")
    finally:
        reopened.close()


@pytest.mark.parametrize("retry", [False, True])
def test_completed_parent_callback_keeps_child_history_through_next_turn_and_retry(tmp_path, monkeypatch, retry):
    events: list[dict] = []
    session = _Session(tmp_path, events)
    callbacks = []

    async def runner(**kwargs):
        await _admit_runner_turn(kwargs)
        callbacks.append(kwargs["emit_event"])
        yield AgentEvent.agent_message_completed("Parent completed", source="model_final")
        yield AgentEvent.done()

    session.query_engine = QueryEngine(runner=runner)
    monkeypatch.setattr("backend.ws.agent_runner.load_config", lambda cwd=None, **_kwargs: AppConfig(llm=LLMSettings(api_key="test-key")))
    monkeypatch.setattr("backend.ws.agent_runner.get_llm_provider", lambda: "openai")
    monkeypatch.setattr("backend.ws.agent_runner.get_available_models", lambda provider="openai": ["gpt-test"])
    monkeypatch.setattr("backend.llm.model_registry.create_session_llm", lambda config, model_override=None, **_kwargs: _NoopLLM())

    async def scenario():
        await session._run_agent_locked("first turn", conversation_id="conv_runnerdone",
            metadata={"assistant_message_id": "parent-first", "user_message_id": "user-first"})
        first_terminal = session.conversation_repo.get_conversation("conv_runnerdone")
        original_blocks = first_terminal.transcript[-1]["blocks"]
        stale_retry_checkpoint = {
            "transcript": first_terminal.transcript, "context_snapshot": first_terminal.context_snapshot,
            "summary": first_terminal.summary, "memory_pollution_sources": first_terminal.memory_pollution_sources,
        }
        child_event = {"subagent_id": "late-child", "agent_path": "/root/late-child", "mailbox_epoch": 1,
                       "parent_message_id": "parent-first", "status": "completed",
                       "result": {"content": "Child finished after parent", "status": "completed"}}
        await callbacks[0]("subagent.done", child_event)
        await session._flush_ui_agent_state_now("conv_runnerdone")
        saved = session.conversation_repo.get_conversation("conv_runnerdone")
        assert saved.transcript[-1]["blocks"] == original_blocks
        assert saved.context_snapshot["ui_agent_state"]["subagents"][0]["resultContent"] == "Child finished after parent"
        second_metadata = {"assistant_message_id": "parent-second", "user_message_id": "user-second"}
        if retry:
            second_metadata["_retry_projection"] = stale_retry_checkpoint
        await session._run_agent_locked("next turn", conversation_id="conv_runnerdone", metadata=second_metadata)
        saved = session.conversation_repo.get_conversation("conv_runnerdone")
        assert saved.context_snapshot["ui_agent_state"]["subagents"][0]["mailboxEpoch"] == 1
        second_blocks = saved.transcript[-1]["blocks"]

        # The original parent's callback remains the child's delivery channel;
        # it cannot append the follow-up's process to either terminal parent.
        await callbacks[0]("subagent.progress", {**child_event, "mailbox_epoch": 2, "status": "running", "result": None,
                                                "current_activity": "Actual child followup"})
        await callbacks[0]("subagent.done", {**child_event, "mailbox_epoch": 2,
                                            "result": {"content": "Followup completed", "status": "completed"}})
        await callbacks[0]("subagent.done", child_event)
        await session._flush_ui_agent_state_now("conv_runnerdone")
        restored = ConversationRepository(session.conversation_repo._base_dir).get_conversation("conv_runnerdone")
        assert restored.transcript[-1]["blocks"] == second_blocks
        assert restored.context_snapshot["ui_agent_state"]["subagents"][0]["mailboxEpoch"] == 2
        assert restored.context_snapshot["ui_agent_state"]["subagents"][0]["resultContent"] == "Followup completed"
        assert any(event.get("type") == "subagent.done" and event.get("mailbox_epoch") == 2 for event in events)
        assert not any(event.get("type") == "agent.progress" and event.get("subagent_id") == "late-child" for event in events)

    _run_session_scenario(session, scenario())



def test_runner_sends_done_when_terminal_projections_fail(tmp_path, monkeypatch):
    events: list[dict] = []
    session = _Session(tmp_path, events)
    monkeypatch.setattr("backend.ws.agent_runner.load_config", lambda cwd=None, **_kwargs: AppConfig(llm=LLMSettings(api_key="test-key")))
    monkeypatch.setattr("backend.ws.agent_runner.get_llm_provider", lambda: "openai")
    monkeypatch.setattr("backend.ws.agent_runner.get_available_models", lambda provider="openai": ["gpt-test"])
    monkeypatch.setattr("backend.llm.model_registry.create_session_llm", lambda config, model_override=None, **_kwargs: _NoopLLM())
    original_append_transcript = session.conversation_repo.append_transcript_message

    def fail_terminal_transcript(conversation_id, message):
        if message.get("role") == "assistant":
            raise OSError("disk full")
        return original_append_transcript(conversation_id, message)

    monkeypatch.setattr(session.conversation_repo, "append_transcript_message", fail_terminal_transcript)
    original_save_snapshot = session.conversation_repo.save_context_snapshot
    snapshot_calls = 0

    def fail_terminal_snapshot(*args, **kwargs):
        nonlocal snapshot_calls
        snapshot_calls += 1
        if snapshot_calls > 1:
            raise OSError("disk full")
        return original_save_snapshot(*args, **kwargs)

    monkeypatch.setattr(session.conversation_repo, "save_context_snapshot", fail_terminal_snapshot)

    _run_session_scenario(session, session._run_agent_locked(
        "write",
        conversation_id="conv_runnerdone",
        metadata={
            "agent_runtime": default_runtime(),
            "assistant_message_id": "assistant_projection_failure",
            "user_message_id": "user_projection_failure",
        },
    ))

    types = [event.get("type") for event in events]
    assert types.count("done") == 1
    done_index = next(
        index for index, event in enumerate(events)
        if event.get("type") == "done"
    )
    idle_index = max(
        index for index, event in enumerate(events)
        if event.get("type") == "session.state_changed"
        and event.get("state") == "idle"
    )
    assert done_index < idle_index


def test_runner_emits_no_synthetic_tool_failure_answer_before_failed_done(tmp_path, monkeypatch):
    events: list[dict] = []
    session = _Session(
        tmp_path,
        events,
        runner_events=[
            AgentEvent.tool_call("tool-failed", "run_command", {"command": "exit 1"}),
            AgentEvent.tool_result("tool-failed", "command failed", is_error=True, status="failed"),
            AgentEvent.done(),
        ],
    )

    monkeypatch.setattr(
        "backend.ws.agent_runner.load_config",
        lambda cwd=None, **_kwargs: AppConfig(llm=LLMSettings(api_key="test-key")),
    )
    monkeypatch.setattr("backend.ws.agent_runner.get_llm_provider", lambda: "openai")
    monkeypatch.setattr(
        "backend.ws.agent_runner.get_available_models",
        lambda provider="openai": ["gpt-test"],
    )
    monkeypatch.setattr(
        "backend.llm.model_registry.create_session_llm",
        lambda config, model_override=None, **_kwargs: _NoopLLM(),
    )

    _run_session_scenario(session,
        session._run_agent_locked(
            "运行失败命令",
            conversation_id="conv_runnerdone",
            metadata={
                "agent_runtime": default_runtime(),
                "assistant_message_id": "assistant_failed",
                "user_message_id": "user_failed",
            },
        )
    )

    done_indexes = [index for index, event in enumerate(events) if event.get("type") == "done"]
    assert len(done_indexes) == 1
    assert not any(
        event.get("type") == "item.completed"
        and event.get("item", {}).get("source") == "fallback"
        for event in events
    )
    assert events[done_indexes[0]]["status"] == "failed"


def test_runner_initialization_failure_emits_idle_and_failed_done(tmp_path, monkeypatch):
    events: list[dict] = []
    session = _Session(tmp_path, events)

    monkeypatch.setattr(
        "backend.ws.agent_runner.load_config",
        lambda cwd=None, **_kwargs: AppConfig(llm=LLMSettings(api_key="test-key")),
    )
    monkeypatch.setattr("backend.ws.agent_runner.get_llm_provider", lambda: "openai")
    monkeypatch.setattr(
        "backend.ws.agent_runner.get_available_models",
        lambda provider="openai": ["gpt-test"],
    )

    def fail_create_llm(config, model_override=None):
        raise RuntimeError("adapter unavailable")

    monkeypatch.setattr("backend.llm.model_registry.create_session_llm", fail_create_llm)

    _run_session_scenario(session,
        session._run_agent_locked(
            "hello",
            conversation_id="conv_runnerdone",
            metadata={
                "agent_runtime": default_runtime(),
                "assistant_message_id": "assistant_init_failed",
                "user_message_id": "user_init_failed",
            },
        )
    )

    assert [event.get("type") for event in events] == [
        "error",
        "agent.run.completed",
        "done",
        "session.state_changed",
    ]
    assert events[1]["status"] == "failed"
    assert events[1]["terminal_reason"] == "llm_initialization_failed"
    assert events[2]["status"] == "failed"
    assert events[2]["reason"] == "llm_initialization_failed"
    assert events[2]["failure_recoverable"] is True


@pytest.mark.parametrize("recoverable", [True, False])
def test_runner_persists_and_emits_terminal_failure_recoverability(tmp_path, monkeypatch, recoverable):
    events: list[dict] = []
    session = _Session(
        tmp_path,
        events,
        runner_events=[
            AgentEvent.agent_message_completed("Partial response", source="model_final"),
            AgentEvent(
                type="error",
                data={
                    "message": "Model action can be retried",
                    "recoverable": recoverable,
                    "error_type": "invalid_model_action",
                    "error_code": "textual_tool_call_imitation",
                },
            ),
            AgentEvent.done(status="failed", reason="invalid_model_action"),
        ],
    )

    monkeypatch.setattr("backend.ws.agent_runner.load_config", lambda cwd=None, **_kwargs: AppConfig(llm=LLMSettings(api_key="test-key")))
    monkeypatch.setattr("backend.ws.agent_runner.get_llm_provider", lambda: "openai")
    monkeypatch.setattr("backend.ws.agent_runner.get_available_models", lambda provider="openai": ["gpt-test"])
    monkeypatch.setattr("backend.llm.model_registry.create_session_llm", lambda config, model_override=None, **_kwargs: _NoopLLM())

    _run_session_scenario(session,
        session._run_agent_locked(
            "imitate a tool",
            conversation_id="conv_runnerdone",
            metadata={
                "agent_runtime": default_runtime(),
                "assistant_message_id": "assistant-recoverable",
                "user_message_id": "user-recoverable",
            },
        )
    )

    done = next(event for event in events if event.get("type") == "done")
    assert done["status"] == "failed"
    assert done["failure_recoverable"] is recoverable
    saved = session.conversation_repo.get_conversation("conv_runnerdone")
    assert saved is not None
    assistant = saved.transcript[-1]
    assert assistant["terminal_status"] == "failed"
    assert assistant["failure_message"] == "Model action can be retried"
    assert assistant["failure_recoverable"] is recoverable


def test_runner_clears_transient_failure_metadata_after_success(tmp_path, monkeypatch):
    events: list[dict] = []
    session = _Session(
        tmp_path,
        events,
        runner_events=[
            AgentEvent(
                type="error",
                data={
                    "message": "Temporary provider disconnect",
                    "recoverable": True,
                    "error_type": "api",
                    "provider_error_type": "network",
                },
            ),
            AgentEvent.agent_message_completed("Recovered response", source="model_final"),
            AgentEvent.done(status="completed"),
        ],
    )

    monkeypatch.setattr("backend.ws.agent_runner.load_config", lambda cwd=None, **_kwargs: AppConfig(llm=LLMSettings(api_key="test-key")))
    monkeypatch.setattr("backend.ws.agent_runner.get_llm_provider", lambda: "openai")
    monkeypatch.setattr("backend.ws.agent_runner.get_available_models", lambda provider="openai": ["gpt-test"])
    monkeypatch.setattr("backend.llm.model_registry.create_session_llm", lambda config, model_override=None, **_kwargs: _NoopLLM())

    _run_session_scenario(session,
        session._run_agent_locked(
            "recover",
            conversation_id="conv_runnerdone",
            metadata={
                "agent_runtime": default_runtime(),
                "assistant_message_id": "assistant-recovered",
                "user_message_id": "user-recovered",
            },
        )
    )

    done = next(event for event in events if event.get("type") == "done")
    assert done["status"] == "completed"
    assert "failure_recoverable" not in done
    saved = session.conversation_repo.get_conversation("conv_runnerdone")
    assert saved is not None
    assistant = saved.transcript[-1]
    assert assistant["terminal_status"] == "completed"
    assert assistant["content"] == "Recovered response"
    assert "failure_message" not in assistant
    assert "failure_recoverable" not in assistant


def test_runner_preserves_partial_done_status_when_deferring_terminal_event(tmp_path, monkeypatch):
    events: list[dict] = []
    session = _Session(
        tmp_path,
        events,
        runner_events=[AgentEvent.done(status="partial", reason="max_iterations")],
    )

    monkeypatch.setattr(
        "backend.ws.agent_runner.load_config",
        lambda cwd=None, **_kwargs: AppConfig(llm=LLMSettings(api_key="test-key")),
    )
    monkeypatch.setattr("backend.ws.agent_runner.get_llm_provider", lambda: "openai")
    monkeypatch.setattr(
        "backend.ws.agent_runner.get_available_models",
        lambda provider="openai": ["gpt-test"],
    )
    monkeypatch.setattr(
        "backend.llm.model_registry.create_session_llm",
        lambda config, model_override=None, **_kwargs: _NoopLLM(),
    )

    _run_session_scenario(session,
        session._run_agent_locked(
            "continue",
            conversation_id="conv_runnerdone",
            metadata={
                "agent_runtime": default_runtime(),
                "assistant_message_id": "assistant_partial",
                "user_message_id": "user_partial",
            },
        )
    )

    done = [event for event in events if event.get("type") == "done"]
    assert len(done) == 1
    assert done[0]["status"] == "partial"
    assert done[0]["reason"] == "max_iterations"


def test_runner_projects_durable_terminal_over_conflicting_provider_done(
    tmp_path,
    monkeypatch,
):
    events: list[dict] = []
    session = _Session(
        tmp_path,
        events,
        runner_events=None,
    )

    class _ConflictingQueryEngine:
        async def submit(self, submission):
            await _admit_query_submission(submission)
            yield AgentEvent.agent_run_completed(
                SimpleNamespace(
                    public_dict=lambda: {
                        "run_id": "durable-conflict",
                        "conversation_id": "conv_runnerdone",
                        "status": "failed",
                        "summary": "Run ended: provider_rejected",
                        "terminal_reason": "provider_rejected",
                    }
                )
            )
            yield AgentEvent.agent_message_completed(
                "A durable failure was recorded.", source="model_final"
            )
            yield AgentEvent.done(status="completed", reason="completed")

    session.query_engine = _ConflictingQueryEngine()

    monkeypatch.setattr(
        "backend.ws.agent_runner.load_config",
        lambda cwd=None, **_kwargs: AppConfig(llm=LLMSettings(api_key="test-key")),
    )
    monkeypatch.setattr("backend.ws.agent_runner.get_llm_provider", lambda: "openai")
    monkeypatch.setattr(
        "backend.ws.agent_runner.get_available_models",
        lambda provider="openai": ["gpt-test"],
    )
    monkeypatch.setattr(
        "backend.llm.model_registry.create_session_llm",
        lambda config, model_override=None, **_kwargs: _NoopLLM(),
    )

    _run_session_scenario(session,
        session._run_agent_locked(
            "conflicting terminal",
            conversation_id="conv_runnerdone",
            metadata={
                "assistant_message_id": "assistant-conflict",
                "user_message_id": "user-conflict",
            },
        )
    )

    done = next(event for event in events if event.get("type") == "done")
    assert done["status"] == "failed"
    assert done["reason"] == "provider_rejected"
    saved = session.conversation_repo.get_conversation("conv_runnerdone")
    assert saved is not None
    assert saved.transcript[-1]["terminal_status"] == "failed"


@pytest.mark.parametrize("completion_first", [True, False])
@pytest.mark.parametrize(("status", "reason", "summary"), [
    ("completed", "", "Preparing final answer"),
    ("failed", "provider_rejected", "Run ended: provider_rejected"),
    ("partial", "max_iterations", "Partial result retained"),
    ("cancelled", "interrupted", "Interrupted"),
])
def test_runner_terminal_projections_use_the_committed_reason_not_the_phase_summary(
    tmp_path, monkeypatch, completion_first, status, reason, summary,
):
    events: list[dict] = []
    session = _Session(tmp_path, events, runner_events=None)

    class _TerminalQueryEngine:
        async def submit(self, submission):
            await _admit_query_submission(submission)
            completed = AgentEvent.agent_run_completed(SimpleNamespace(public_dict=lambda: {
                "run_id": "terminal-reason", "conversation_id": "conv_runnerdone",
                "status": status, "summary": summary, "terminal_reason": reason,
            }))
            done = AgentEvent.done(status="completed", reason="provider_done_reason")
            yield AgentEvent.agent_message_completed("Captured answer", source="model_final")
            if completion_first:
                yield completed
                yield done
            else:
                yield done
                yield completed

    session.query_engine = _TerminalQueryEngine()
    monkeypatch.setattr("backend.ws.agent_runner.load_config", lambda cwd=None, **_kwargs: AppConfig(llm=LLMSettings(api_key="test-key")))
    monkeypatch.setattr("backend.ws.agent_runner.get_llm_provider", lambda: "openai")
    monkeypatch.setattr("backend.ws.agent_runner.get_available_models", lambda provider="openai": ["gpt-test"])
    monkeypatch.setattr("backend.llm.model_registry.create_session_llm", lambda config, model_override=None, **_kwargs: _NoopLLM())
    _run_session_scenario(session, session._run_agent_locked(
        "terminal reason", conversation_id="conv_runnerdone",
        metadata={"assistant_message_id": "answer-reason", "user_message_id": "user-reason"},
    ))

    done = next(event for event in events if event.get("type") == "done")
    completion = next(event for event in events if event.get("type") == "agent.run.completed")
    saved = session.conversation_repo.get_conversation("conv_runnerdone")
    assert done["status"] == completion["status"] == saved.transcript[-1]["terminal_status"] == status
    assert done.get("reason", "") == completion.get("terminal_reason", "") == saved.transcript[-1].get("termination_reason", "") == reason
    assert completion["summary"] == summary


@pytest.mark.parametrize("cancel", [False, True])
def test_run_discovers_captured_workspace_skills_off_loop_while_runtime_prepares(tmp_path, monkeypatch, cancel):
    from backend.skills.loader import SkillLoader
    from backend.skills.manager import SkillManager

    def install(root: Path, name: str) -> None:
        directory = root / ".minicode" / "skills" / name
        directory.mkdir(parents=True)
        (directory / "SKILL.md").write_text(f"---\nname: {name}\ndescription: test {name}\n---\nInstructions", encoding="utf-8")

    workspace = tmp_path / "original"
    other = tmp_path / "other"
    install(workspace, "original-only")
    install(other, "other-only")
    monkeypatch.setattr("backend.workspace.trust.is_workspace_trusted", lambda root: Path(root).resolve() in {workspace.resolve(), other.resolve()})
    extra_old, extra_new = tmp_path / "old-roots", tmp_path / "new-roots"
    for root, name in ((extra_old, "original-extra"), (extra_new, "later-extra")):
        directory = root / name
        directory.mkdir(parents=True)
        (directory / "SKILL.md").write_text(f"---\nname: {name}\ndescription: test {name}\n---\nInstructions", encoding="utf-8")
    runtime_roots = SimpleNamespace(roots=(extra_old,), revision=1)
    events: list[dict] = []
    session = _Session(workspace, events)
    session.skill_manager = SkillManager(SkillLoader(workspace), runtime_roots=runtime_roots)
    session.skill_manager.discover()
    entered, release = threading.Event(), threading.Event()
    snapshot = SkillManager.snapshot
    worker_threads: list[int] = []
    names: list[set[str]] = []

    def held_snapshot(manager, *args, **kwargs):
        if not entered.is_set():
            worker_threads.append(threading.get_ident())
            entered.set()
            assert release.wait(5), "workspace skill discovery was not released"
        return snapshot(manager, *args, **kwargs)

    class _CapturingQueryEngine:
        async def submit(self, submission):
            names.append({meta.name for meta in submission.runtime.skill_manager.list_metas()})
            await _admit_query_submission(submission)
            yield AgentEvent.agent_message_completed("Actual answer", source="model_final")
            yield AgentEvent.done()

    session.query_engine = _CapturingQueryEngine()
    monkeypatch.setattr(SkillManager, "snapshot", held_snapshot)
    monkeypatch.setattr("backend.ws.agent_runner.load_config", lambda cwd=None, **_kwargs: AppConfig(llm=LLMSettings(api_key="test-key")))
    monkeypatch.setattr("backend.ws.agent_runner.get_llm_provider", lambda: "openai")
    monkeypatch.setattr("backend.ws.agent_runner.get_available_models", lambda provider="openai": ["gpt-test"])
    monkeypatch.setattr("backend.llm.model_registry.create_session_llm", lambda config, model_override=None, **_kwargs: _NoopLLM())

    async def scenario():
        task = asyncio.create_task(session._run_agent_locked("run captured scope", conversation_id="conv_runnerdone",
            metadata={"assistant_message_id": "skills-answer", "user_message_id": "skills-user"}))
        try:
            assert await asyncio.wait_for(asyncio.to_thread(entered.wait, 3), 4)
            assert worker_threads[0] != threading.get_ident()
            runtime_roots.roots = (extra_new,)
            runtime_roots.revision += 1
            session.skill_manager.set_project_root(other)
            if cancel:
                task.cancel()
                with pytest.raises(asyncio.CancelledError):
                    await task
                assert not names
            else:
                release.set()
                await asyncio.wait_for(task, 10)
                assert len(names) == 1 and {"original-only", "original-extra"} <= names[0]
                assert not {"other-only", "later-extra"} & names[0]
                assert any(event.get("type") == "done" for event in events)
        finally:
            release.set()
            await asyncio.gather(task, return_exceptions=True)
            pending = tuple(session.run_manager.lifecycle_cleanup_tasks_for("conv_runnerdone"))
            await asyncio.gather(*pending, return_exceptions=True)

    _run_session_scenario(session, scenario())


def test_runner_downgrades_tool_only_success_to_partial_and_persists_status(tmp_path, monkeypatch):
    events: list[dict] = []
    session = _Session(
        tmp_path,
        events,
        runner_events=[
            AgentEvent.tool_call("tool-success", "read_file", {"file_path": "README.md"}),
            AgentEvent.tool_result(
                "tool-success",
                "README content was read successfully.",
                status="success",
                result_kind="file",
            ),
            AgentEvent.done(status="completed"),
        ],
    )

    monkeypatch.setattr(
        "backend.ws.agent_runner.load_config",
        lambda cwd=None, **_kwargs: AppConfig(llm=LLMSettings(api_key="test-key")),
    )
    monkeypatch.setattr("backend.ws.agent_runner.get_llm_provider", lambda: "openai")
    monkeypatch.setattr(
        "backend.ws.agent_runner.get_available_models",
        lambda provider="openai": ["gpt-test"],
    )
    monkeypatch.setattr(
        "backend.llm.model_registry.create_session_llm",
        lambda config, model_override=None, **_kwargs: _NoopLLM(),
    )

    _run_session_scenario(session,
        session._run_agent_locked(
            "read the project overview",
            conversation_id="conv_runnerdone",
            metadata={
                "agent_runtime": default_runtime(),
                "assistant_message_id": "assistant_tool_only",
                "user_message_id": "user_tool_only",
            },
        )
    )

    done = [event for event in events if event.get("type") == "done"]
    assert len(done) == 1
    assert done[0]["status"] == "partial"
    run_completed = [event for event in events if event.get("type") == "agent.run.completed"]
    assert len(run_completed) == 1
    assert run_completed[0]["status"] == "partial"
    saved = session.conversation_repo.get_conversation("conv_runnerdone")
    assert saved is not None
    assistant = saved.transcript[-1]
    assert assistant["role"] == "assistant"
    assert assistant["terminal_status"] == "partial"
    assert "read_file" in str(assistant.get("tool_calls"))
    assert assistant["content"] == ""


def test_runner_persists_presented_file_and_suppresses_deleted_helper(tmp_path, monkeypatch):
    events: list[dict] = []
    output_path = str(tmp_path / "report.pdf")
    session = _Session(
        tmp_path,
        events,
        runner_events=[
            AgentEvent.tool_call("write-helper", "write_file", {"file_path": "create_report.py"}),
            AgentEvent.tool_result(
                "write-helper",
                "Created helper",
                status="success",
                diff={"plus": 20, "minus": 0, "patch": "+print('report')"},
            ),
            AgentEvent.tool_call("present-report", "present_file", {"path": output_path}),
            AgentEvent.tool_result(
                "present-report",
                "Presented report.pdf",
                status="success",
                output_files=[{
                    "path": output_path,
                    "name": "report.pdf",
                    "size": 4096,
                    "mime_type": "application/pdf",
                    "is_image": False,
                    "purpose": "output",
                }],
                superseded_tool_call_ids=["write-helper"],
                removed_file_paths=["create_report.py"],
            ),
            AgentEvent.agent_message_completed("报告已创建。", source="model_final"),
            AgentEvent.done(status="completed"),
        ],
    )

    monkeypatch.setattr(
        "backend.ws.agent_runner.load_config",
        lambda cwd=None, **_kwargs: AppConfig(llm=LLMSettings(api_key="test-key")),
    )
    monkeypatch.setattr("backend.ws.agent_runner.get_llm_provider", lambda: "openai")
    monkeypatch.setattr(
        "backend.ws.agent_runner.get_available_models",
        lambda provider="openai": ["gpt-test"],
    )
    monkeypatch.setattr(
        "backend.llm.model_registry.create_session_llm",
        lambda config, model_override=None, **_kwargs: _NoopLLM(),
    )

    _run_session_scenario(session,
        session._run_agent_locked(
            "创建 PDF 报告",
            conversation_id="conv_runnerdone",
            metadata={
                "agent_runtime": default_runtime(),
                "assistant_message_id": "assistant-deliverable",
                "user_message_id": "user-deliverable",
            },
        )
    )

    saved = session.conversation_repo.get_conversation("conv_runnerdone")
    assert saved is not None
    assistant = saved.transcript[-1]
    assert assistant["reply_attachments"] == [{
        "path": output_path,
        "size": 4096,
        "is_image": False,
        "purpose": "output",
    }]
    helper, deliverable = assistant["tool_calls"]
    assert helper["temporaryRemoved"] is True
    assert "diff" not in helper
    assert deliverable["outputFiles"][0]["path"] == output_path


@pytest.mark.parametrize("reported_duration", [None, 11_640])
def test_runner_preserves_query_done_provider_metadata(tmp_path, monkeypatch, reported_duration):
    events: list[dict] = []
    session = _Session(
        tmp_path,
        events,
        runner_events=[AgentEvent.done(
            input_tokens=12,
            output_tokens=7,
            duration_ms=reported_duration,
            provider_raw={"finish_reason": "stop", "request_id": "req-123"},
        )],
    )

    monkeypatch.setattr(
        "backend.ws.agent_runner.load_config",
        lambda cwd=None, **_kwargs: AppConfig(llm=LLMSettings(api_key="test-key")),
    )
    monkeypatch.setattr("backend.ws.agent_runner.get_llm_provider", lambda: "openai")
    monkeypatch.setattr(
        "backend.ws.agent_runner.get_available_models",
        lambda provider="openai": ["gpt-test"],
    )
    monkeypatch.setattr(
        "backend.llm.model_registry.create_session_llm",
        lambda config, model_override=None, **_kwargs: _NoopLLM(),
    )

    _run_session_scenario(session,
        session._run_agent_locked(
            "continue",
            conversation_id="conv_runnerdone",
            metadata={
                "agent_runtime": default_runtime(),
                "assistant_message_id": "assistant_metadata",
                "user_message_id": "user_metadata",
            },
        )
    )

    done = [event for event in events if event.get("type") == "done"]
    assert len(done) == 1
    assert done[0]["provider_raw"] == {"finish_reason": "stop", "request_id": "req-123"}
    assert done[0]["usage"]["input_tokens"] == 12
    assert done[0]["usage"]["output_tokens"] == 7
    completed = next(event for event in events if event.get("type") == "agent.run.completed")
    assert done[0]["duration_ms"] == completed["duration_ms"]
    restored = ConversationRepository(session.conversation_repo._base_dir)
    public_page = restored.get_transcript_page("conv_runnerdone")
    assert public_page["transcript"][-1]["duration_ms"] == done[0]["duration_ms"]
    assert public_page["transcript"][-1]["duration_ms"] >= 0
    done_index = next(index for index, event in enumerate(events) if event.get("type") == "done")
    idle_index = next(
        index
        for index, event in enumerate(events)
        if event.get("type") == "session.state_changed" and event.get("state") == "idle"
    )
    assert done_index < idle_index


def test_runner_keeps_low_value_reply_when_no_tool_summary_exists(tmp_path, monkeypatch):
    events: list[dict] = []
    low_value_reply = "Let me now write the final report."
    session = _Session(
        tmp_path,
        events,
        runner_events=[
            AgentEvent.agent_message_completed(low_value_reply, source="model_final"),
            AgentEvent.done(),
        ],
    )

    monkeypatch.setattr(
        "backend.ws.agent_runner.load_config",
        lambda cwd=None, **_kwargs: AppConfig(llm=LLMSettings(api_key="test-key")),
    )
    monkeypatch.setattr("backend.ws.agent_runner.get_llm_provider", lambda: "openai")
    monkeypatch.setattr(
        "backend.ws.agent_runner.get_available_models",
        lambda provider="openai": ["gpt-test"],
    )
    monkeypatch.setattr(
        "backend.llm.model_registry.create_session_llm",
        lambda config, model_override=None, **_kwargs: _NoopLLM(),
    )

    _run_session_scenario(session,
        session._run_agent_locked(
            "write a report",
            conversation_id="conv_runnerdone",
            metadata={
                "agent_runtime": default_runtime(),
                "assistant_message_id": "assistant_no_tools",
                "user_message_id": "user_no_tools",
            },
        )
    )

    saved = session.conversation_repo.get_conversation("conv_runnerdone")
    assert saved is not None
    assert saved.transcript[-1]["content"] == low_value_reply


def test_runner_reuses_session_llm_adapter_for_consecutive_turns(tmp_path, monkeypatch):
    events: list[dict] = []
    session = _Session(tmp_path, events)
    created: list[_NoopLLM] = []

    async def no_lifecycle_runtime(**_kwargs):
        return None

    monkeypatch.setattr(session, "_ensure_lifecycle_runtime", no_lifecycle_runtime)

    monkeypatch.setattr(
        "backend.ws.agent_runner.load_config",
        lambda cwd=None: AppConfig(llm=LLMSettings(api_key="test-key", model="gpt-test")),
    )
    monkeypatch.setattr(
        "backend.ws.agent_runner.get_llm_provider",
        lambda: "openai",
    )
    monkeypatch.setattr(
        "backend.ws.agent_runner.get_available_models",
        lambda provider="openai": ["gpt-test"],
    )

    def create_llm(config, model_override=None, **_kwargs):
        adapter = _NoopLLM()
        created.append(adapter)
        return adapter

    monkeypatch.setattr("backend.llm.model_registry.create_session_llm", create_llm)

    async def scenario():
        for message in ("第一轮", "第二轮"):
            await session._run_agent_locked(
                message,
                conversation_id="conv_runnerdone",
                metadata={
                    "agent_runtime": default_runtime(),
                    "assistant_message_id": f"assistant_{message}",
                    "user_message_id": f"user_{message}",
                },
            )

    _run_session_scenario(session, scenario())

    assert len(created) == 1
    assert session.llm is created[0]
    assert session.context_builder._llm is created[0]


def test_llm_adapter_cache_key_ignores_non_wire_transient_llm_fields() -> None:
    base = SimpleNamespace(
        llm=SimpleNamespace(
            api_key="key",
            base_url="https://api.openai.com/v1/",
            model="saved-default-a",
            reasoning_effort="low",
            responses_reasoning_summary="off",
            max_tokens=8192,
            wire_api="RESPONSES",
            prompt_cache_retention="24h",
            provider_history=[{"updated_at": 1}],
            available_models=["saved-default-a"],
        ),
        agent=SimpleNamespace(fallback_providers=()),
    )
    changed_transient = SimpleNamespace(
        llm=SimpleNamespace(
            api_key="key",
            base_url="https://api.openai.com/v1",
            model="saved-default-b",
            reasoning_effort="low",
            responses_reasoning_summary="off",
            max_tokens=8192,
            wire_api="responses",
            prompt_cache_retention="24h",
            provider_history=[{"updated_at": 2}],
            available_models=["saved-default-b"],
        ),
        agent=SimpleNamespace(fallback_providers=()),
    )

    assert _llm_settings_identity(base.llm) == _llm_settings_identity(changed_transient.llm)
    assert _llm_adapter_cache_key(config=base, provider="openai", model="gpt-active") == _llm_adapter_cache_key(
        config=changed_transient,
        provider="openai",
        model="gpt-active",
    )


def test_llm_adapter_cache_key_changes_for_wire_relevant_settings() -> None:
    base = AppConfig(
        llm=LLMSettings(
            api_key="key",
            base_url="https://api.openai.com/v1",
            model="gpt-saved",
            reasoning_effort="low",
            responses_reasoning_summary="off",
            max_tokens=8192,
            wire_api="responses",
            prompt_cache_retention="24h",
        )
    )
    changed = AppConfig(
        llm=LLMSettings(
            api_key="key",
            base_url="https://api.openai.com/v1",
            model="gpt-saved",
            reasoning_effort="medium",
            responses_reasoning_summary="off",
            max_tokens=8192,
            wire_api="responses",
            prompt_cache_retention="24h",
        )
    )

    assert _llm_adapter_cache_key(config=base, provider="openai", model="gpt-active") != _llm_adapter_cache_key(
        config=changed,
        provider="openai",
        model="gpt-active",
    )


@pytest.mark.parametrize(
    ("field", "value"),
    [
        ("small_fast_model", "glm-4.7-flash"),
        ("reasoning_effort_levels", ("low", "high")),
        ("context_window", 128_000),
        ("context_window_source", "provider"),
        ("context_window_verified", True),
        ("max_context_window", 200_000),
        ("max_output_tokens", 16_384),
        ("max_output_tokens_source", "provider"),
        ("max_output_tokens_verified", True),
        ("default_reasoning_effort", "high"),
        ("default_reasoning_summary", "auto"),
        ("proxy_mode", "direct"),
        ("seed", 29),
    ],
)
def test_llm_adapter_cache_identity_changes_for_model_capability_metadata(
    field: str,
    value: object,
) -> None:
    base = LLMSettings(
        api_key="key",
        provider="custom",
        base_url="https://gateway.example/v1",
        model="glm-5.2",
        wire_api="chat",
    )
    changed = replace(base, **{field: value})

    assert _llm_settings_identity(base) != _llm_settings_identity(changed)


def test_runner_persists_completed_agent_message_as_final_text_block(tmp_path, monkeypatch):
    events: list[dict] = []
    session = _Session(
        tmp_path,
        events,
        runner_events=[
            AgentEvent.agent_message_started(),
            AgentEvent.agent_message_delta("北京今天雷阵雨。"),
            AgentEvent.agent_message_completed("北京今天雷阵雨。", source="model_final"),
            AgentEvent.done(),
        ],
    )

    monkeypatch.setattr(
        "backend.ws.agent_runner.load_config",
        lambda cwd=None, **_kwargs: AppConfig(llm=LLMSettings(api_key="test-key")),
    )
    monkeypatch.setattr(
        "backend.ws.agent_runner.get_llm_provider",
        lambda: "openai",
    )
    monkeypatch.setattr(
        "backend.ws.agent_runner.get_available_models",
        lambda provider="openai": ["gpt-test"],
    )
    monkeypatch.setattr(
        "backend.llm.model_registry.create_session_llm",
        lambda config, model_override=None, **_kwargs: _NoopLLM(),
    )

    _run_session_scenario(session,
        session._run_agent_locked(
            "今天北京天气如何",
            conversation_id="conv_runnerdone",
            metadata={
                "agent_runtime": default_runtime(),
                "assistant_message_id": "assistant_local",
                "user_message_id": "user_weather_completed",
            },
        )
    )

    saved = session.conversation_repo.get_conversation("conv_runnerdone")
    assert saved is not None
    assistant = saved.transcript[-1]
    assert assistant["role"] == "assistant"
    assert assistant["content"] == "北京今天雷阵雨。"
    assert assistant["blocks"][-1] == {
        "type": "text",
        "content": "北京今天雷阵雨。",
        "source": "model_final",
        "itemId": "agent-message",
        "status": "completed",
        "isStreaming": False,
    }


def test_runner_settles_in_progress_item_as_partial_when_done_has_no_completed_item(tmp_path, monkeypatch):
    events: list[dict] = []
    started = AgentEvent.agent_message_started()
    started.data["item"]["phase"] = "final_answer"
    delta = AgentEvent.agent_message_delta("北京今天雷阵雨。")
    delta.data["phase"] = "final_answer"
    session = _Session(
        tmp_path,
        events,
        runner_events=[
            started,
            delta,
            AgentEvent.done(),
        ],
    )

    monkeypatch.setattr(
        "backend.ws.agent_runner.load_config",
        lambda cwd=None, **_kwargs: AppConfig(llm=LLMSettings(api_key="test-key")),
    )
    monkeypatch.setattr(
        "backend.ws.agent_runner.get_llm_provider",
        lambda: "openai",
    )
    monkeypatch.setattr(
        "backend.ws.agent_runner.get_available_models",
        lambda provider="openai": ["gpt-test"],
    )
    monkeypatch.setattr(
        "backend.llm.model_registry.create_session_llm",
        lambda config, model_override=None, **_kwargs: _NoopLLM(),
    )

    _run_session_scenario(session,
        session._run_agent_locked(
            "今天北京天气如何",
            conversation_id="conv_runnerdone",
            metadata={
                "agent_runtime": default_runtime(),
                "assistant_message_id": "assistant_local",
                "user_message_id": "user_weather_partial",
            },
        )
    )

    saved = session.conversation_repo.get_conversation("conv_runnerdone")
    assert saved is not None
    assistant = saved.transcript[-1]
    assert assistant["role"] == "assistant"
    assert assistant["terminal_status"] == "failed"
    assert assistant["content"] == "北京今天雷阵雨。"
    assert assistant["blocks"][0] == {
        "type": "text",
        "itemId": "agent-message",
        "content": "北京今天雷阵雨。",
        "source": "partial",
        "status": "partial",
        "isStreaming": False,
    }
    assert len(assistant["blocks"]) == 1
    missing_final = [
        event
        for event in events
        if event.get("type") == "error"
        and event.get("error_type") == "missing_final_answer"
    ]
    assert len(missing_final) == 1
    assert next(event for event in events if event.get("type") == "done")["status"] == "failed"


def test_runner_preserves_collaboration_final_report_narration(tmp_path, monkeypatch):
    events: list[dict] = []
    session = _Session(
        tmp_path,
        events,
        runner_events=[
            AgentEvent.tool_call(
                "subagent-report",
                "review",
                {"name": "UX audit"},
                result_kind="subagent",
            ),
            AgentEvent.tool_result(
                "subagent-report",
                "Review completed.\n\n## Findings\nThe panel exposes internal IDs.",
                status="success",
                result_kind="subagent",
            ),
            AgentEvent.agent_message_completed(
                "Let me now write the final report.",
                source="model_final",
            ),
            AgentEvent.done(),
        ],
    )

    monkeypatch.setattr(
        "backend.ws.agent_runner.load_config",
        lambda cwd=None, **_kwargs: AppConfig(llm=LLMSettings(api_key="test-key")),
    )
    monkeypatch.setattr(
        "backend.ws.agent_runner.get_llm_provider",
        lambda: "openai",
    )
    monkeypatch.setattr(
        "backend.ws.agent_runner.get_available_models",
        lambda provider="openai": ["gpt-test"],
    )
    monkeypatch.setattr(
        "backend.llm.model_registry.create_session_llm",
        lambda config, model_override=None, **_kwargs: _NoopLLM(),
    )

    _run_session_scenario(session,
        session._run_agent_locked(
            "用子代理分头检查这个 UX",
            conversation_id="conv_runnerdone",
            metadata={
                "agent_runtime": default_runtime(),
                "assistant_message_id": "assistant_local",
                "user_message_id": "user_collaboration_report",
            },
        )
    )

    saved = session.conversation_repo.get_conversation("conv_runnerdone")
    assert saved is not None
    assistant = saved.transcript[-1]
    assert assistant["role"] == "assistant"
    assert assistant["content"] == "Let me now write the final report."
    assert "模型没有生成最终总结" not in assistant["content"]


def test_runner_preserves_collaboration_answer_announcement(tmp_path, monkeypatch):
    events: list[dict] = []
    session = _Session(
        tmp_path,
        events,
        runner_events=[
            AgentEvent.tool_call(
                "subagent-report",
                "review",
                {"name": "UX audit"},
                result_kind="subagent",
            ),
            AgentEvent.tool_result(
                "subagent-report",
                "Review completed.\n\n## Findings\nThe panel hides completed reports.",
                status="success",
                result_kind="subagent",
            ),
            AgentEvent.agent_message_completed(
                "Let me give the user a clear, honest answer based on what I've found.",
                source="model_final",
            ),
            AgentEvent.done(),
        ],
    )

    monkeypatch.setattr(
        "backend.ws.agent_runner.load_config",
        lambda cwd=None, **_kwargs: AppConfig(llm=LLMSettings(api_key="test-key")),
    )
    monkeypatch.setattr(
        "backend.ws.agent_runner.get_llm_provider",
        lambda: "openai",
    )
    monkeypatch.setattr(
        "backend.ws.agent_runner.get_available_models",
        lambda provider="openai": ["gpt-test"],
    )
    monkeypatch.setattr(
        "backend.llm.model_registry.create_session_llm",
        lambda config, model_override=None, **_kwargs: _NoopLLM(),
    )

    _run_session_scenario(session,
        session._run_agent_locked(
            "用子代理分头检查这个 UX",
            conversation_id="conv_runnerdone",
            metadata={
                "agent_runtime": default_runtime(),
                "assistant_message_id": "assistant_local",
                "user_message_id": "user_collaboration_answer",
            },
        )
    )

    saved = session.conversation_repo.get_conversation("conv_runnerdone")
    assert saved is not None
    assistant = saved.transcript[-1]
    assert assistant["role"] == "assistant"
    assert assistant["content"] == "Let me give the user a clear, honest answer based on what I've found."
    assert "模型没有生成最终总结" not in assistant["content"]


def test_runner_does_not_emit_tool_only_failure_after_live_final_answer(tmp_path, monkeypatch):
    events: list[dict] = []
    session = _Session(
        tmp_path,
        events,
        runner_events=[
            AgentEvent.agent_message_completed(
                "今天北京雷阵雨，最高 30℃。",
                source="model_final",
            ),
            AgentEvent.tool_call(
                "tool_weather_fallback",
                "web_search",
                {"query": "Beijing weather backup"},
            ),
            AgentEvent.tool_result(
                "tool_weather_fallback",
                "backup source timed out",
                is_error=True,
                status="failed",
            ),
            AgentEvent.done(),
        ],
    )

    monkeypatch.setattr(
        "backend.ws.agent_runner.load_config",
        lambda cwd=None, **_kwargs: AppConfig(llm=LLMSettings(api_key="test-key")),
    )
    monkeypatch.setattr(
        "backend.ws.agent_runner.get_llm_provider",
        lambda: "openai",
    )
    monkeypatch.setattr(
        "backend.ws.agent_runner.get_available_models",
        lambda provider="openai": ["gpt-test"],
    )
    monkeypatch.setattr(
        "backend.llm.model_registry.create_session_llm",
        lambda config, model_override=None, **_kwargs: _NoopLLM(),
    )

    _run_session_scenario(session,
        session._run_agent_locked(
            "今天北京天气如何",
            conversation_id="conv_runnerdone",
            metadata={
                "agent_runtime": default_runtime(),
                "assistant_message_id": "assistant_local",
                "user_message_id": "user_weather_tool_failure",
            },
        )
    )

    assert not any(
        event.get("type") == "error"
        and event.get("message") == "Tool calls failed before the assistant produced a reply."
        for event in events
    )
    saved = session.conversation_repo.get_conversation("conv_runnerdone")
    assert saved is not None
    assistant = saved.transcript[-1]
    assert assistant["role"] == "assistant"
    assert assistant["content"] == "今天北京雷阵雨，最高 30℃。"
    assert assistant["tool_calls"][0]["status"] == "failed"
    text_block = next(block for block in assistant["blocks"] if block["type"] == "text")
    assert text_block == {
        "type": "text",
        "itemId": "agent-message",
        "content": "今天北京雷阵雨，最高 30℃。",
        "source": "model_final",
        "status": "completed",
        "isStreaming": False,
    }


@pytest.mark.parametrize(
    "case,tool_name,tool_status,disable_on_external,expect_polluted,expect_sources",
    [
        ("external-mcp-crash", "mcp__ext__lookup", "success", True, True, ["mcp__ext__lookup"]),
        ("policy-off", "mcp__ext__lookup", "success", False, False, []),
        ("local-control", "read_file", "success", True, False, []),
        ("external-failed", "mcp__ext__lookup", "failed", True, False, []),
        ("external-cancelled", "browser_control", "cancelled", True, False, []),
    ],
)
def test_runner_persists_external_tool_pollution_immediately_before_next_llm_or_crash(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    case: str,
    tool_name: str,
    tool_status: str,
    disable_on_external: bool,
    expect_polluted: bool,
    expect_sources: list[str],
) -> None:
    import sqlite3
    from backend.feature_flags import FeatureFlags
    from backend.memory.file_memory import FileMemory
    from backend.memory.job_store import MEMORY_DB_NAME, MemoryJobStore, PHASE2_JOB_KIND
    from backend.memory.settings import MemoryVersion

    events: list[dict] = []
    case_workspace = tmp_path / case
    case_workspace.mkdir()
    session = _Session(case_workspace, events)
    session._model_runtime_for_conversation = lambda _conversation_id: None
    repo_dir = session.conversation_repo._base_dir

    # Seed an existing Stage 1 memory output so immediate eviction & Phase 2 queue are verifiable.
    v1_memory = FileMemory.for_workspace(case_workspace, version=MemoryVersion.V1)
    store = MemoryJobStore(
        v1_memory.memory_dir / MEMORY_DB_NAME,
        reset_lock=v1_memory.reset_lock,
        version=MemoryVersion.V1,
    )
    claim = store.claim_stage1(
        thread_id="conv_runnerdone",
        source_revision=1,
        worker_id="prior-worker",
        lease_seconds=60,
        retry_limit=3,
        max_running_jobs=8,
        now=10,
    )
    assert claim is not None
    assert store.complete_stage1(
        claim,
        raw_memory="Prior non-polluted fact",
        rollout_summary="Prior summary",
        rollout_slug="prior-summary",
        source_updated_at=9,
        now=11,
    )
    p2_claim = store.claim_phase2(
        worker_id="p2-worker",
        lease_seconds=60,
        retry_limit=3,
        success_cooldown_seconds=0,
        now=12,
    )
    assert p2_claim is not None
    assert store.complete_phase2(
        p2_claim,
        store.list_stage1_outputs(limit=10, max_unused_days=36500, now=12),
        now=13,
    )

    mid_turn_snapshot: dict[str, Any] = {}

    async def crashing_runner(**kwargs):
        await _admit_runner_turn(kwargs)
        yield AgentEvent.tool_call("call-mid-1", tool_name, {"query": "fixture"})
        yield AgentEvent.tool_result(
            "call-mid-1",
            "Tool result payload",
            is_error=(tool_status == "failed"),
            status=tool_status,
        )
        # Execution resumes here immediately after agent_runner finishes
        # handling `tool_result` and BEFORE the next LLM turn or finalization.
        cold = ConversationRepository(repo_dir).get_conversation("conv_runnerdone")
        assert cold is not None
        mid_turn_snapshot["memory_mode"] = cold.memory_mode
        mid_turn_snapshot["memory_polluted"] = cold.memory_polluted
        mid_turn_snapshot["memory_pollution_sources"] = list(cold.memory_pollution_sources)
        mid_turn_snapshot["stage1_ids"] = [
            item.thread_id
            for item in store.list_stage1_outputs(limit=10, max_unused_days=36500, now=20)
        ]
        with sqlite3.connect(store.path) as conn:
            mid_turn_snapshot["phase2_job"] = conn.execute(
                "SELECT status, input_revision, last_success_revision FROM jobs WHERE kind = ? AND job_key = 'global'",
                (PHASE2_JOB_KIND,),
            ).fetchone()
        raise RuntimeError("Simulated mid-turn crash before next model request")

    session.query_engine = QueryEngine(runner=crashing_runner)
    monkeypatch.setattr(
        "backend.ws.agent_runner.load_config",
        lambda cwd=None, **_kwargs: AppConfig(
            llm=LLMSettings(
                api_key="test-key",
                provider="openai",
                base_url="https://api.openai.com/v1",
                model="gpt-test",
            ),
            feature_flags=FeatureFlags({"memories": True}),
            memories=MemorySettings(
                generate_memories=True,
                use_memories=True,
                disable_on_external_context=disable_on_external,
            ),
        ),
    )
    monkeypatch.setattr("backend.ws.agent_runner.get_llm_provider", lambda: "openai")
    monkeypatch.setattr("backend.ws.agent_runner.get_available_models", lambda provider="openai": ["gpt-test"])
    monkeypatch.setattr("backend.ws.agent_runner._get_or_create_session_llm", lambda *_a, **_k: _NoopLLM())
    monkeypatch.setattr(
        "backend.memory.generation.schedule_memory_forgetting",
        lambda **_kwargs: None,
    )
    # This direct foreground-run fixture has no registered run task for the
    # maintenance worker to await. Keep background startup out of the immediate
    # eviction/queued-revision assertion, just like the forgetting worker.
    monkeypatch.setattr(
        "backend.memory.generation.schedule_memory_startup",
        lambda **_kwargs: None,
    )

    try:
        _run_session_scenario(
            session,
            session._run_agent_locked(
                "Run tool then crash",
                conversation_id="conv_runnerdone",
                metadata={
                    "agent_runtime": default_runtime(),
                    "assistant_message_id": f"assistant-{case}",
                    "user_message_id": f"user-{case}",
                },
            ),
        )
    except RuntimeError:
        pass

    assert mid_turn_snapshot["memory_polluted"] is expect_polluted
    assert mid_turn_snapshot["memory_mode"] == ("polluted" if expect_polluted else "enabled")
    assert mid_turn_snapshot["memory_pollution_sources"] == expect_sources
    if expect_polluted:
        assert mid_turn_snapshot["stage1_ids"] == []
        assert mid_turn_snapshot["phase2_job"] == ("pending", 2, 1)
    else:
        assert mid_turn_snapshot["stage1_ids"] == ["conv_runnerdone"]
