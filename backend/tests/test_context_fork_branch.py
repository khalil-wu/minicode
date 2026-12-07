import asyncio
from pathlib import Path
from types import SimpleNamespace

import pytest

from backend.agent.context import ContextBuilder
from backend.agent.message import AgentEvent, UserCommand
from backend.agent.diagnostic_store import DiagnosticPayloadStore
from backend.artifact.store import ArtifactStore
from backend.attachments.store import AttachmentStore
from backend.config import AgentSettings, AppConfig, LLMSettings, PermissionSettings, TokenBudget
from backend.conversations.repository import ConversationRepository
from backend.ws.fork_registry import ForkRegistry
from backend.ws.handlers.conversation import (
    handle_context_fork,
    handle_context_ledger,
    handle_context_side_query,
)


async def _loaded_context(_conversation_id: str) -> None:
    return None


def _ready_session(**values):
    values.setdefault("send_conversation_list", _loaded_context_list)
    session = SimpleNamespace(
        conversation_runtime=SimpleNamespace(wait_for_hydration=_loaded_context),
        **values,
    )
    from backend.ws.session_lifecycle import SessionLifecycle

    session.session_lifecycle = SessionLifecycle(session)
    session.runtime_snapshot = lambda: {"active_conversation_id": session.active_conversation_id}

    async def send_payload(payload, **_kwargs):
        await session.send_event(AgentEvent(type=payload["type"], data={key: value for key, value in payload.items() if key != "type"}))
        return True

    session.send_payload = send_payload
    return session


async def _loaded_context_list() -> None:
    return None


def _resource_stores(tmp_path: Path) -> dict[str, object]:
    return {
        "attachment_store": AttachmentStore(tmp_path / "attachments"),
        "artifact_store": ArtifactStore(storage_dir=tmp_path / "artifacts"),
        "diagnostic_store": DiagnosticPayloadStore(),
    }


class _RecordingWebSocket:
    def __init__(self) -> None:
        self.sent: list[dict] = []

    async def send_json(self, payload: dict) -> None:
        self.sent.append(payload)


def test_context_fork_materializes_independent_branch(tmp_path: Path) -> None:
    async def scenario() -> tuple[dict, SimpleNamespace, ConversationRepository]:
        repo = ConversationRepository(base_dir=tmp_path / "conversations")
        parent = repo.create_conversation(
            conversation_id="conv_parent",
            title="Parent",
            transcript=[
                {"id": "m1", "role": "user", "content": "start"},
                {"id": "m2", "role": "assistant", "content": "answer"},
            ],
            workspace_root="C:/repo",
            worktree_path="C:/repo/.minicode/worktrees/conv_parent",
            git_isolated=True,
        )
        ctx = ContextBuilder(token_budget=TokenBudget(), agent_settings=AgentSettings())
        ctx.append_user("start")
        ctx.append_assistant("answer")
        events: list[AgentEvent] = []

        async def send_event(event: AgentEvent) -> None:
            events.append(event)
        session = _ready_session(
            context_builder=ctx,
            conversation_repo=repo,
            active_conversation_id=parent.id,
            active_conversation=parent,
            fork_registry=ForkRegistry(session_id="session-1", root_dir=tmp_path / "forks"),
            ws_manager=None,
            send_event=send_event,
            **_resource_stores(tmp_path),
        )
        await handle_context_fork(session, {"message_index": 1, "create_branch": True})
        assert events and events[0].type == "context_forked"
        return events[0].data, session, repo

    data, session, repo = asyncio.run(scenario())
    branch_id = str(data["branch_conversation_id"])
    branch = repo.get_conversation(branch_id)
    assert branch is not None
    assert branch.parent_conversation_id == "conv_parent"
    assert branch.branch_kind == "context_fork"
    assert branch.transcript[-1]["content"] == "answer"
    assert branch.context_snapshot["history"]
    assert branch.workspace_root == "C:/repo/.minicode/worktrees/conv_parent"
    assert branch.worktree_path == ""
    assert branch.git_isolated is False


def test_context_fork_resolves_message_id_before_ui_index(tmp_path: Path) -> None:
    async def scenario() -> tuple[dict, ConversationRepository]:
        repo = ConversationRepository(base_dir=tmp_path / "conversations")
        parent = repo.create_conversation(
            conversation_id="conv_parent",
            title="Parent",
            transcript=[
                {"id": "user-1", "role": "user", "content": "start"},
                {"id": "assistant-target", "role": "assistant", "content": "answer"},
            ],
        )
        ctx = ContextBuilder(token_budget=TokenBudget(), agent_settings=AgentSettings())
        ctx.append_user("start")
        ctx.append_assistant("answer")
        events: list[AgentEvent] = []

        async def send_event(event: AgentEvent) -> None:
            events.append(event)

        session = _ready_session(
            context_builder=ctx,
            conversation_repo=repo,
            active_conversation_id=parent.id,
            active_conversation=parent,
            fork_registry=ForkRegistry(session_id="session-1", root_dir=tmp_path / "forks"),
            ws_manager=None,
            send_event=send_event,
            **_resource_stores(tmp_path),
        )
        # The UI index is intentionally malformed. Stable message_id must win
        # without consulting the compatibility fallback at all.
        await handle_context_fork(
            session,
            {
                "message_id": "assistant-target",
                "message_index": True,
                "create_branch": True,
            },
        )
        assert events and events[0].type == "context_forked"
        return events[0].data, repo

    data, repo = asyncio.run(scenario())
    branch = repo.get_conversation(str(data["branch_conversation_id"]))
    assert branch is not None
    assert data["message_id"] == "assistant-target"
    assert data["message_index"] == 1
    assert data["context_history_index"] == 1
    assert branch.parent_message_index == 1
    assert branch.transcript[-1]["id"] == "assistant-target"


def test_context_fork_rejects_unknown_message_id_without_creating_branch(tmp_path: Path) -> None:
    async def scenario() -> tuple[list[AgentEvent], ConversationRepository]:
        repo = ConversationRepository(base_dir=tmp_path / "conversations")
        parent = repo.create_conversation(
            conversation_id="conv_parent",
            title="Parent",
            transcript=[{"id": "m1", "role": "user", "content": "start"}],
        )
        ctx = ContextBuilder(token_budget=TokenBudget(), agent_settings=AgentSettings())
        ctx.append_user("start")
        events: list[AgentEvent] = []

        async def send_event(event: AgentEvent) -> None:
            events.append(event)

        session = _ready_session(
            context_builder=ctx,
            conversation_repo=repo,
            active_conversation_id=parent.id,
            active_conversation=parent,
            fork_registry=ForkRegistry(session_id="session-1", root_dir=tmp_path / "forks"),
            ws_manager=None,
            send_event=send_event,
            **_resource_stores(tmp_path),
        )
        await handle_context_fork(session, {"message_id": "missing", "create_branch": True})
        return events, repo

    events, repo = asyncio.run(scenario())
    assert events[0].type == "error"
    assert events[0].data["recoverable"] is True
    assert [item.id for item in repo.list_conversations()] == ["conv_parent"]


def test_context_fork_maps_recent_message_after_context_prefix_compaction(tmp_path: Path) -> None:
    async def scenario() -> tuple[dict, ConversationRepository]:
        repo = ConversationRepository(base_dir=tmp_path / "conversations")
        parent = repo.create_conversation(
            conversation_id="conv_parent",
            title="Parent",
            transcript=[
                {"id": "user-old", "role": "user", "content": "old request"},
                {"id": "assistant-old", "role": "assistant", "content": "old answer"},
                {"id": "user-new", "role": "user", "content": "new request"},
                {"id": "assistant-new", "role": "assistant", "content": "new answer"},
            ],
        )
        ctx = ContextBuilder(token_budget=TokenBudget(), agent_settings=AgentSettings())
        # Simulate compaction: the transcript keeps stable ids while the model
        # history replaces the old prefix with a summary.
        ctx.append_user("Compacted summary of the old turn")
        ctx.append_user("new request")
        ctx.append_assistant("new answer")
        events: list[AgentEvent] = []

        async def send_event(event: AgentEvent) -> None:
            events.append(event)

        session = _ready_session(
            context_builder=ctx,
            conversation_repo=repo,
            active_conversation_id=parent.id,
            active_conversation=parent,
            fork_registry=ForkRegistry(session_id="session-1", root_dir=tmp_path / "forks"),
            ws_manager=None,
            send_event=send_event,
            **_resource_stores(tmp_path),
        )
        await handle_context_fork(
            session,
            {"message_id": "assistant-new", "create_branch": True},
        )
        assert events and events[0].type == "context_forked"
        return events[0].data, repo

    data, repo = asyncio.run(scenario())
    branch = repo.get_conversation(str(data["branch_conversation_id"]))
    assert branch is not None
    assert data["message_index"] == 3
    assert data["context_history_index"] == 2
    assert branch.transcript[-1]["id"] == "assistant-new"
    assert len(branch.context_snapshot["history"]) == 3


def test_context_fork_command_reaches_registered_websocket_route(tmp_path: Path) -> None:
    from backend.artifact.store import ArtifactStore
    from backend.permissions.checker import PermissionChecker
    from backend.tools.registry import ToolRegistry
    from backend.ws.handler import WebSocketSession

    async def scenario() -> tuple[list[dict], ConversationRepository, str]:
        websocket = _RecordingWebSocket()
        session = WebSocketSession(
            session_id="session-context-fork-route",
            websocket=websocket,
            llm=object(),
            artifact_store=ArtifactStore(),
            tool_registry=ToolRegistry(),
            permission_checker=PermissionChecker(PermissionSettings()),
            config=AppConfig(llm=LLMSettings(api_key="")),
        )
        try:
            context = ContextBuilder(token_budget=TokenBudget(), agent_settings=AgentSettings())
            context.append_user("start")
            context.append_assistant("answer")
            parent = session.conversation_repo.create_conversation(
                conversation_id="conv_route_parent",
                title="Route parent",
                transcript=[
                    {"id": "user-start", "role": "user", "content": "start"},
                    {"id": "assistant-answer", "role": "assistant", "content": "answer"},
                ],
                context_snapshot=context.export_snapshot(),
            )
            session.active_conversation_id = parent.id
            session.load_active_conversation_snapshot(parent.id, parent.context_snapshot, snapshot_revision=parent.revision)
            await session.command_dispatcher._handle_command(
                UserCommand(
                    type="context.fork",
                    data={
                        "message_id": "assistant-answer",
                        "message_index": 0,
                        "create_branch": True,
                    },
                )
            )
            return websocket.sent, session.conversation_repo, parent.id
        finally:
            await session.session_lifecycle.shutdown(reason="fork_route_fixture")

    sent, repo, parent_id = asyncio.run(scenario())
    forked = next(payload for payload in sent if payload.get("type") == "context_forked")
    assert forked["message_id"] == "assistant-answer"
    assert forked["message_index"] == 1
    assert forked["conversation_id"] == parent_id
    assert forked["branch_created"] is True
    assert forked["branch_activated"] is False
    assert "data" not in forked
    branch = repo.get_conversation(str(forked["branch_conversation_id"]))
    assert branch is not None
    assert branch.parent_conversation_id == parent_id


def test_context_fork_owner_tracks_whether_the_new_branch_was_activated(tmp_path: Path) -> None:
    async def run_one(*, activate: bool, suffix: str) -> tuple[dict, SimpleNamespace]:
        repo = ConversationRepository(base_dir=tmp_path / f"conversations-{suffix}")
        parent = repo.create_conversation(
            conversation_id=f"conv_parent_{suffix}",
            title="Parent",
            transcript=[
                {"id": "m1", "role": "user", "content": "start"},
                {"id": "m2", "role": "assistant", "content": "answer"},
            ],
        )
        ctx = ContextBuilder(token_budget=TokenBudget(), agent_settings=AgentSettings())
        ctx.append_user("start")
        ctx.append_assistant("answer")
        events: list[AgentEvent] = []

        async def send_event(event: AgentEvent) -> None:
            events.append(event)

        async def switch_workspace(_conversation: object, *, announce: bool) -> None:
            assert announce is False

        async def send_conversation_list() -> None:
            return None

        session = _ready_session(
            context_builder=ctx,
            conversation_repo=repo,
            active_conversation_id=parent.id,
            active_conversation=parent,
            fork_registry=ForkRegistry(session_id=f"session-{suffix}", root_dir=tmp_path / f"forks-{suffix}"),
            ws_manager=None,
            send_event=send_event,
            switch_workspace_for_conversation=switch_workspace,
            load_active_conversation_snapshot=lambda *_args, **_kwargs: None,
            sync_permission_mode_with_active_conversation=lambda **_kwargs: None,
            send_conversation_list=send_conversation_list,
            **_resource_stores(tmp_path / suffix),
        )
        await handle_context_fork(
            session,
            {"message_id": "m2", "create_branch": True, "activate": activate},
        )
        forked = next(event for event in events if event.type == "context_forked")
        assert events[-1].type == "command.result"
        assert events[-1].data["level"] == "success"
        assert events[-1].data["data"]["conversation_id"] == parent.id
        return forked.data, session

    inactive_data, inactive_session = asyncio.run(run_one(activate=False, suffix="inactive"))
    active_data, active_session = asyncio.run(run_one(activate=True, suffix="active"))

    assert inactive_data["conversation_id"] == "conv_parent_inactive"
    assert inactive_data["branch_created"] is True
    assert inactive_data["branch_activated"] is False
    assert inactive_session.active_conversation_id == "conv_parent_inactive"

    assert active_data["conversation_id"] == active_data["branch_conversation_id"]
    assert active_data["branch_created"] is True
    assert active_data["branch_activated"] is True
    assert active_session.active_conversation_id == active_data["branch_conversation_id"]


def test_context_fork_legacy_index_maps_to_compacted_model_history(tmp_path: Path) -> None:
    async def scenario() -> AgentEvent:
        repo = ConversationRepository(base_dir=tmp_path / "conversations")
        parent = repo.create_conversation(
            conversation_id="conv_parent",
            transcript=[
                {"id": "user-old", "role": "user", "content": "old request"},
                {"id": "assistant-old", "role": "assistant", "content": "old answer"},
                {"id": "user-new", "role": "user", "content": "new request"},
                {"id": "assistant-new", "role": "assistant", "content": "new answer"},
            ],
        )
        ctx = ContextBuilder(token_budget=TokenBudget(), agent_settings=AgentSettings())
        ctx.append_user("Compacted summary of the old turn")
        ctx.append_user("new request")
        ctx.append_assistant("new answer")
        events: list[AgentEvent] = []

        async def send_event(event: AgentEvent) -> None:
            events.append(event)

        session = _ready_session(
            context_builder=ctx,
            conversation_repo=repo,
            active_conversation_id=parent.id,
            active_conversation=parent,
            fork_registry=ForkRegistry(session_id="session-index", root_dir=tmp_path / "forks"),
            ws_manager=None,
            send_event=send_event,
            **_resource_stores(tmp_path),
        )
        await handle_context_fork(
            session,
            {"message_index": 3, "create_branch": False},
        )
        assert events[-1].type == "command.result"
        assert events[-1].data["level"] == "success"
        return next(event for event in events if event.type == "context_forked")

    event = asyncio.run(scenario())
    assert event.type == "context_forked"
    assert event.data["message_index"] == 3
    assert event.data["context_history_index"] == 2
    assert event.data["branch_created"] is False
    assert "branch_conversation_id" not in event.data


def test_context_fork_rejects_invalid_unstable_indices_and_empty_transcript(tmp_path: Path) -> None:
    async def run_one(raw_index: object, *, empty: bool = False) -> list[AgentEvent]:
        suffix = str(len(list(tmp_path.iterdir())))
        repo = ConversationRepository(base_dir=tmp_path / f"conversations-{suffix}")
        transcript = [] if empty else [{"id": "m1", "role": "user", "content": "start"}]
        parent = repo.create_conversation(
            conversation_id=f"conv-{suffix}",
            transcript=transcript,
        )
        ctx = ContextBuilder(token_budget=TokenBudget(), agent_settings=AgentSettings())
        if not empty:
            ctx.append_user("start")
        events: list[AgentEvent] = []

        async def send_event(event: AgentEvent) -> None:
            events.append(event)

        session = _ready_session(
            context_builder=ctx,
            conversation_repo=repo,
            active_conversation_id=parent.id,
            active_conversation=parent,
            fork_registry=ForkRegistry(session_id=f"session-{suffix}", root_dir=tmp_path / f"forks-{suffix}"),
            ws_manager=None,
            send_event=send_event,
            **_resource_stores(tmp_path / f"stores-{suffix}"),
        )
        await handle_context_fork(
            session,
            {"message_index": raw_index, "create_branch": True},
        )
        return events

    for raw_index in (True, 0.5, "not-an-index", 99):
        events = asyncio.run(run_one(raw_index))
        assert [event.type for event in events] == ["error", "command.result"]
        assert events[-1].data["level"] == "error"
        assert events[0].data["conversation_id"]
        # The renderer's inbound contract requires `recoverable`; without it the
        # rejection was dropped by the validator and the user saw nothing.
        assert events[0].data["recoverable"] is True
        assert events[-1].data["data"]["recoverable"] is True

    empty_events = asyncio.run(run_one(-1, empty=True))
    assert [event.type for event in empty_events] == ["error", "command.result"]
    assert empty_events[-1].data["level"] == "error"
    assert "visible message" in empty_events[-1].data["message"]
    assert empty_events[0].data["recoverable"] is True


def test_context_side_query_keeps_owner_captured_before_async_wait() -> None:
    async def scenario() -> tuple[list[AgentEvent], str]:
        started = asyncio.Event()
        release = asyncio.Event()
        events: list[AgentEvent] = []
        session = _ready_session(active_conversation_id="conv-source", agent_state=None)
        session.session_lifecycle.workspace_root_for_conversation = lambda: None

        class Context:
            _workspace_root = None

            async def side_query(self, query: str, *, focus: str, state: object) -> str:
                assert query == "What remains?"
                assert focus == "verification"
                assert state.conversation_id == "conv-source"
                started.set()
                await release.wait()
                return "Browser verification remains."

        async def send_event(event: AgentEvent) -> None:
            events.append(event)

        session.context_builder = Context()
        session.send_event = send_event
        task = asyncio.create_task(handle_context_side_query(
            session,
            {"query": "  What remains?  ", "focus": " verification "},
        ))
        await started.wait()
        session.active_conversation_id = "conv-opened-later"
        release.set()
        await task
        return events, session.active_conversation_id

    events, current_owner = asyncio.run(scenario())
    assert current_owner == "conv-opened-later"
    assert [event.type for event in events] == ["context_side_query_result"]
    assert events[0].data == {
        "query": "What remains?",
        "result": "Browser verification remains.",
        "focus": "verification",
        "conversation_id": "conv-source",
    }


@pytest.mark.parametrize("matching", [True, False])
def test_side_query_uses_only_its_own_copied_agent_state(matching, tmp_path) -> None:
    from backend.agent.state import AgentState

    async def scenario() -> None:
        events = []
        owner = "conv-source"
        original = AgentState(user_message="original", conversation_id=owner if matching else "other", workspace_root=tmp_path)
        original.prompt_context["private_fixture"] = "owner state"
        original.retrieved_chunks.append("original chunk")
        session = _ready_session(active_conversation_id=owner, last_agent_state=original)
        current_root = tmp_path / "current"
        session.session_lifecycle.workspace_root_for_conversation = lambda: current_root
        session.session_lifecycle.workspace_context_for_conversation = lambda: None

        class Context:
            _workspace_root = tmp_path

            async def side_query(self, query, *, focus, state):
                assert state is not original and state.conversation_id == owner
                assert state.workspace_root == current_root
                assert ("private_fixture" in state.prompt_context) is matching
                state.prompt_context["private_fixture"] = "changed"
                state.retrieved_chunks.append("changed")
                return "answer"

        async def send_event(event):
            events.append(event)

        session.context_builder = Context()
        session.send_event = send_event
        await handle_context_side_query(session, {"query": "ask"})
        assert events[0].data["result"] == "answer"
        assert original.prompt_context == {"private_fixture": "owner state"}
        assert original.retrieved_chunks == ["original chunk"]

    asyncio.run(scenario())


def test_empty_side_query_returns_a_real_rejection() -> None:
    async def scenario():
        events = []
        session = _ready_session(active_conversation_id="conv-source")

        async def send_event(event):
            events.append(event)

        session.send_event = send_event
        await handle_context_side_query(session, {"query": " "})
        return events

    events = asyncio.run(scenario())
    assert [event.type for event in events] == ["error", "command.result"]
    assert events[-1].data["command"] == "context.side_query" and events[-1].data["level"] == "error"


def test_context_ledger_keeps_original_owner_when_builder_mutates_session() -> None:
    events: list[AgentEvent] = []
    session = _ready_session(active_conversation_id="conv-source")
    ledger = {
        "schema_version": 1,
        "estimated_tokens": 100,
        "actual_tokens": 110,
        "compaction_count": 0,
        "native_attachment_tokens": 0,
        "native_attachment_count": 0,
        "entries": [],
    }

    class Context:
        def context_ledger(self) -> dict:
            session.active_conversation_id = "conv-opened-later"
            return ledger

    async def send_event(event: AgentEvent) -> None:
        events.append(event)

    session.context_builder = Context()
    session.send_event = send_event
    asyncio.run(handle_context_ledger(session, {}))

    assert [event.type for event in events] == ["context_ledger"]
    assert events[0].data == {**ledger, "conversation_id": "conv-source"}


def test_context_fork_preserves_nested_execution_cwd_and_verified_projectless_metadata(tmp_path: Path) -> None:
    proj_a = tmp_path / "project-a"
    nested = proj_a / "nested"
    nested.mkdir(parents=True)
    (proj_a / "evidence.txt").write_text("OUTER", encoding="utf-8")
    (nested / "evidence.txt").write_text("NESTED", encoding="utf-8")

    async def scenario() -> None:
        repo = ConversationRepository(base_dir=tmp_path / "conversations")
        source = repo.create_conversation(
            conversation_id="conv_nested_src",
            title="Nested",
            workspace_root=str(proj_a),
            execution_cwd=str(nested),
            transcript=[{"id": "m1", "role": "assistant", "content": "ok"}],
        )
        ctx = ContextBuilder(token_budget=TokenBudget(), agent_settings=AgentSettings())
        ctx.append_assistant("ok")
        events: list[AgentEvent] = []

        async def send_event(event: AgentEvent) -> None:
            events.append(event)

        session = _ready_session(
            context_builder=ctx,
            conversation_repo=repo,
            active_conversation=source,
            active_conversation_id=source.id,
            fork_registry=ForkRegistry(session_id="fork-nested", root_dir=tmp_path / "forks"),
            ws_manager=None,
            send_event=send_event,
            **_resource_stores(tmp_path),
        )
        await handle_context_fork(session, {"message_id": "m1", "create_branch": True, "activate": False})
        branch_id = next(e for e in events if e.type == "context_forked").data["branch_conversation_id"]
        reloaded = ConversationRepository(base_dir=tmp_path / "conversations").get_conversation(branch_id)
        assert reloaded is not None
        assert reloaded.workspace_root == str(proj_a)
        assert reloaded.execution_cwd == str(nested.resolve())
        assert session.session_lifecycle.workspace_root_for_conversation(reloaded) == nested.resolve()

        # Projectless conversation fork keeps verified outputs/browser_root without creating a new task folder.
        tasks_root = tmp_path / "tasks"
        proj_less = repo.create_conversation(
            conversation_id="conv_projless_src",
            title="Projectless",
            projectless_base=str(tasks_root),
            initial_prompt="fork metadata",
            transcript=[{"id": "p1", "role": "assistant", "content": "done"}],
        )
        before_task_dirs = sorted(p.name for p in Path(proj_less.projectless_browser_root).iterdir())
        ctx_pl = ContextBuilder(token_budget=TokenBudget(), agent_settings=AgentSettings())
        ctx_pl.append_assistant("done")
        session.context_builder = ctx_pl
        session.active_conversation = proj_less
        session.active_conversation_id = proj_less.id
        events.clear()
        await handle_context_fork(session, {"message_id": "p1", "create_branch": True, "activate": False})
        assert any(e.type == "context_forked" for e in events), [(e.type, e.data) for e in events]
        pl_branch_id = next(e for e in events if e.type == "context_forked").data["branch_conversation_id"]
        pl_reloaded = ConversationRepository(base_dir=tmp_path / "conversations").get_conversation(pl_branch_id)
        assert pl_reloaded is not None
        assert pl_reloaded.workspace_root == ""
        assert pl_reloaded.execution_cwd == proj_less.execution_cwd
        assert pl_reloaded.projectless_output_dir == proj_less.projectless_output_dir
        assert pl_reloaded.projectless_browser_root == proj_less.projectless_browser_root
        assert sorted(p.name for p in Path(proj_less.projectless_browser_root).iterdir()) == before_task_dirs

        # Forged / symlinked / non-projectless metadata is stripped by the repository boundary.
        fake_root = tmp_path / "other-tasks"
        fake_root.mkdir()
        forged_out = tmp_path / "outside-outputs"
        forged_out.mkdir()
        forged = repo.create_conversation(
            workspace_root="",
            execution_cwd=proj_less.execution_cwd,
            projectless_output_dir=str(forged_out),
            projectless_browser_root=str(tasks_root),
        )
        assert forged.projectless_output_dir == "" and forged.projectless_browser_root == ""

        sym_link_out = tmp_path / "sym-outputs"
        sym_link_out.symlink_to(proj_less.projectless_output_dir)
        sym_forged = repo.create_conversation(
            workspace_root="",
            execution_cwd=proj_less.execution_cwd,
            projectless_output_dir=str(sym_link_out),
            projectless_browser_root=str(tasks_root),
        )
        assert sym_forged.projectless_output_dir == "" and sym_forged.projectless_browser_root == ""

    asyncio.run(scenario())


def test_context_side_query_owner_config_memory_and_provider_isolation(tmp_path: Path, monkeypatch) -> None:
    import json
    from backend import config_helpers
    from backend.llm.base import LLMAdapter, LLMMessage, StreamEvent, StreamEventType
    from backend.memory.file_memory import FileMemory
    from backend.memory.manager import MemoryManager
    from backend.memory.settings import MemoryVersion

    home = tmp_path / "host-config"
    home.mkdir()
    settings_path = home / "settings.json"
    managed = tmp_path / "managed"
    managed.mkdir()
    monkeypatch.setattr(config_helpers, "STATE_ROOT", home)
    monkeypatch.setattr(config_helpers, "SETTINGS_FILE", settings_path)
    monkeypatch.setenv("MINICODE_SYSTEM_CONFIG_FILE", str(tmp_path / "absent-system.toml"))
    monkeypatch.setenv("MINICODE_MANAGED_SETTINGS_DIR", str(managed))
    monkeypatch.setenv("MINICODE_REQUIREMENTS_FILE", str(tmp_path / "absent-requirements.toml"))
    monkeypatch.delenv("MINICODE_PROFILE", raising=False)
    monkeypatch.delenv("MINICODE_FEATURE_MEMORIES", raising=False)
    monkeypatch.setattr("backend.memory.file_memory.DATA_ROOT", tmp_path / "state")
    monkeypatch.setattr("backend.memory.file_memory.MEMORY_DIR", tmp_path / "state" / "memory")
    monkeypatch.setattr("backend.workspace.trust.is_workspace_trusted", lambda path: str(tmp_path) in str(path))

    ws_a = tmp_path / "ws-a"
    ws_b = tmp_path / "ws-b"
    for root, dev, agents in (
        (ws_a, "DEV_A_OLD", "AGENTS_A_UNIQUE"),
        (ws_b, "DEV_B_SECRET", "AGENTS_B_SECRET"),
    ):
        (root / ".minicode").mkdir(parents=True)
        (root / ".minicode" / "config.toml").write_text(f'developer_instructions = "{dev}"\n', encoding="utf-8")
        (root / "AGENTS.md").write_text(f"{agents}\n", encoding="utf-8")

    def write_settings(*, feat_memories: bool, use_memories: bool) -> None:
        settings_path.write_text(json.dumps({
            "developer_instructions": "GLOBAL_STALE_DEV",
            "agent": {"compaction_keep_recent_tokens": 1},
            "features": {"memories": feat_memories},
            "memories": {"version": "v1", "dual_write": False, "use_memories": use_memories},
            "llm": {
                "provider": "custom",
                "custom": {
                    "base_url": "http://origin-a.invalid/v1",
                    "model": "model-a",
                    "available_models": ["model-a"],
                    "api_key": "test-a",
                },
                "openai": {
                    "base_url": "http://origin-b.invalid/v1",
                    "model": "model-b",
                    "available_models": ["model-b"],
                    "api_key": "test-b",
                },
            },
        }), encoding="utf-8")

    write_settings(feat_memories=False, use_memories=False)
    FileMemory(version=MemoryVersion.V1).memory_dir.joinpath("memory_summary.md").write_text(
        "v1\nGLOBAL_MEMORY_LEAK_SENTINEL\n", encoding="utf-8",
    )
    FileMemory.for_workspace(ws_a, version=MemoryVersion.V1).memory_dir.joinpath("memory_summary.md").write_text(
        "v1\nPROJECT_A_MEM_OK\n", encoding="utf-8",
    )

    calls: list[dict] = []

    class RecordingAdapter(LLMAdapter):
        def __init__(self, provider: str, model: str) -> None:
            self._settings = LLMSettings(provider=provider, model=model, api_key="test")
            self.closed = False

        async def simple_chat(self, messages, **_kwargs):
            return "unused"

        async def compact_context(self, messages, **_kwargs):
            raise AssertionError("Local compaction uses the selected model's normal stream")

        async def side_query(self, messages, *, options, turn_context):
            calls.append({"op": getattr(options, "operation", "side_query"), "provider": self._settings.provider, "model": self._settings.model, "messages": list(messages), "adapter": self})
            return f"reply:{self._settings.provider}:{self._settings.model}"

        async def stream_chat(self, messages, tools=None, metadata=None):
            assert metadata["query_source"] == "compact" and tools == []
            calls.append({"op": "compact", "provider": self._settings.provider, "model": self._settings.model, "messages": list(messages), "adapter": self})
            item = {"type": "message", "role": "assistant", "status": "completed",
                "content": [{"type": "output_text", "text": "COMPACTED_SUMMARY", "annotations": []}]}
            yield StreamEvent(type=StreamEventType.TEXT_CHUNK, lifecycle="item_completed", provider_items=[item])
            yield StreamEvent(type=StreamEventType.DONE, finish_reason="stop")

        async def aclose(self) -> None:
            self.closed = True

    monkeypatch.setattr(
        "backend.llm.model_registry.create_session_llm",
        lambda config, model_override=None, provider_override=None, model_runtime=None: RecordingAdapter(
            provider_override or config.llm.provider,
            model_override or config.llm.model,
        ),
    )

    repo = ConversationRepository(base_dir=tmp_path / "conversations")
    ctx_a = ContextBuilder(token_budget=TokenBudget(), agent_settings=AgentSettings(compaction_keep_recent_tokens=1))
    ctx_a.append_user("History in A only turn one with enough content for compaction threshold")
    ctx_a.append_assistant("Answer in A only turn one explaining workspace details cleanly")
    ctx_a.append_user("History in A second turn requesting verification of isolated owners")
    ctx_a.append_assistant("Answer in A second turn summarizing verified state in workspace A")
    conv_a = repo.create_conversation(
        conversation_id="conv_side_a",
        workspace_root=str(ws_a),
        model_selection={"provider": "openai", "model": "model-b"},
        context_snapshot=ctx_a.export_snapshot(),
    )
    ctx_b = ContextBuilder(token_budget=TokenBudget(), agent_settings=AgentSettings())
    ctx_b.append_user("History in B secret")
    conv_b = repo.create_conversation(
        conversation_id="conv_side_b",
        workspace_root=str(ws_b),
        model_selection={"provider": "custom", "model": "model-a"},
        context_snapshot=ctx_b.export_snapshot(),
    )

    # Window is parked on B, with window builder polluted by B's adapter and global memory/dev instructions.
    stale_window_builder = ContextBuilder(
        token_budget=TokenBudget(),
        agent_settings=AgentSettings(),
        llm=RecordingAdapter("custom", "model-a"),
        memory_manager=MemoryManager.for_workspace(None, version=MemoryVersion.V1),
        developer_instructions="GLOBAL_STALE_DEV",
    )
    stale_window_builder._history = [LLMMessage("user", "History in B secret")]

    events: list[AgentEvent] = []

    async def send_event(event: AgentEvent) -> None:
        events.append(event)

    session = _ready_session(
        context_builder=stale_window_builder,
        conversation_repo=repo,
        active_conversation=conv_b,
        active_conversation_id=conv_b.id,
        send_event=send_event,
        provider="custom",
        selected_model="model-a",
        _provider_override_active=True,
        _model_override_active=True,
    )

    async def scenario() -> None:
        # 1. Explicit conversation_id=A while window is on B uses A's history, AGENTS, dev, and openai/model-b.
        await handle_context_side_query(session, {"conversation_id": conv_a.id, "query": "Check A"})
        assert events[-1].type == "context_side_query_result"
        assert events[-1].data["conversation_id"] == conv_a.id
        assert events[-1].data["result"] == "reply:openai:model-b"
        body = "\n".join(str(m.content) for m in calls[-1]["messages"])
        assert "History in A only" in body and "DEV_A_OLD" in body and "AGENTS_A_UNIQUE" in body
        assert "History in B secret" not in body and "DEV_B_SECRET" not in body and "AGENTS_B_SECRET" not in body
        assert "GLOBAL_STALE_DEV" not in body and "GLOBAL_MEMORY_LEAK_SENTINEL" not in body
        assert calls[-1]["adapter"].closed is True

        # 2. Unknown conversation and mismatched workspace_root fail before any model call.
        before_count = len(calls)
        await handle_context_side_query(session, {"conversation_id": "conv-missing", "query": "Nope"})
        assert events[-1].type == "command.result" and events[-1].data["level"] == "error"
        assert len(calls) == before_count

        await handle_context_side_query(session, {
            "conversation_id": conv_a.id,
            "workspace_root": str(ws_b),
            "query": "Wrong workspace",
        })
        assert events[-1].type == "command.result" and events[-1].data["level"] == "error"
        assert events[-1].data.get("data", {}).get("reason") == "stale_workspace"
        assert len(calls) == before_count

        # 3. Switching back to A while stale_window_builder still holds B's custom/model-a + updated config + focus.
        session.active_conversation = conv_a
        session.active_conversation_id = conv_a.id
        (ws_a / ".minicode" / "config.toml").write_text('developer_instructions = "DEV_A_NEW"\n', encoding="utf-8")
        await handle_context_side_query(session, {"query": "After return", "focus": "keep A focus"})
        assert calls[-2]["op"] == "compact" and calls[-2]["provider"] == "openai" and calls[-2]["model"] == "model-b"
        assert calls[-1]["op"] == "context_side_query" and calls[-1]["provider"] == "openai" and calls[-1]["model"] == "model-b"
        body_new = "\n".join(str(m.content) for m in calls[-1]["messages"])
        assert "DEV_A_NEW" in body_new and "DEV_A_OLD" not in body_new and "GLOBAL_STALE_DEV" not in body_new
        assert "GLOBAL_MEMORY_LEAK_SENTINEL" not in body_new

        # 4. use_memories=false omits all memories; enabled=true + use_memories=true injects workspace-A only.
        write_settings(feat_memories=True, use_memories=False)
        await handle_context_side_query(session, {"query": "Memory off check"})
        body_mem_off = "\n".join(str(m.content) for m in calls[-1]["messages"])
        assert "PROJECT_A_MEM_OK" not in body_mem_off and "GLOBAL_MEMORY_LEAK_SENTINEL" not in body_mem_off

        write_settings(feat_memories=True, use_memories=True)
        await handle_context_side_query(session, {"query": "Memory on check"})
        body_mem_on = "\n".join(str(m.content) for m in calls[-1]["messages"])
        assert "PROJECT_A_MEM_OK" in body_mem_on and "GLOBAL_MEMORY_LEAK_SENTINEL" not in body_mem_on

        # Source records stay untouched by side queries.
        assert repo.get_conversation(conv_a.id).to_dict() == conv_a.to_dict()
        assert repo.get_conversation(conv_b.id).to_dict() == conv_b.to_dict()

    asyncio.run(scenario())


def test_context_side_query_preserves_target_plan_permission_across_last_agent_state_switch(tmp_path: Path, monkeypatch) -> None:
    import json
    from types import SimpleNamespace
    from backend import config_helpers
    from backend.agent.state import AgentState
    from backend.llm.base import LLMAdapter

    home = tmp_path / "host-config"
    home.mkdir()
    settings_path = home / "settings.json"
    managed = tmp_path / "managed"
    managed.mkdir()
    monkeypatch.setattr(config_helpers, "STATE_ROOT", home)
    monkeypatch.setattr(config_helpers, "SETTINGS_FILE", settings_path)
    monkeypatch.setenv("MINICODE_SYSTEM_CONFIG_FILE", str(tmp_path / "absent-system.toml"))
    monkeypatch.setenv("MINICODE_MANAGED_SETTINGS_DIR", str(managed))
    monkeypatch.setenv("MINICODE_REQUIREMENTS_FILE", str(tmp_path / "absent-requirements.toml"))
    monkeypatch.delenv("MINICODE_PROFILE", raising=False)
    monkeypatch.setattr("backend.workspace.trust.is_workspace_trusted", lambda path: str(tmp_path) in str(path))

    settings_path.write_text(json.dumps({
        "llm": {
            "provider": "openai",
            "openai": {
                "base_url": "http://origin-plan.invalid/v1",
                "model": "model-plan",
                "available_models": ["model-plan"],
                "api_key": "test-plan",
            },
        },
    }), encoding="utf-8")

    ws_a = tmp_path / "ws-plan"
    ws_a.mkdir()

    calls: list[dict] = []

    class RecordingAdapter(LLMAdapter):
        def __init__(self, provider: str, model: str) -> None:
            self._settings = LLMSettings(provider=provider, model=model, api_key="test")

        async def simple_chat(self, messages, **_kwargs):
            return "unused"

        async def compact_context(self, messages, **_kwargs):
            return "unused"

        async def side_query(self, messages, *, options, turn_context):
            calls.append({
                "messages": list(messages),
                "tools": list(getattr(options, "tools", []) or []),
                "turn_context": turn_context,
            })
            return "plan-side-ok"

        async def stream_chat(self, *_args, **_kwargs):
            if False:
                yield None

        async def aclose(self) -> None:
            return None

    monkeypatch.setattr(
        "backend.llm.model_registry.create_session_llm",
        lambda config, model_override=None, provider_override=None, model_runtime=None: RecordingAdapter(
            provider_override or config.llm.provider,
            model_override or config.llm.model,
        ),
    )

    repo = ConversationRepository(base_dir=tmp_path / "conversations")
    ctx_a = ContextBuilder(token_budget=TokenBudget(), agent_settings=AgentSettings())
    ctx_a.append_user("Initial plan chat")
    conv_a = repo.create_conversation(
        conversation_id="conv_plan_a",
        workspace_root=str(ws_a),
        permission_mode="plan",
        model_selection={"provider": "openai", "model": "model-plan"},
        context_snapshot=ctx_a.export_snapshot(),
    )
    conv_b = repo.create_conversation(
        conversation_id="conv_confirm_b",
        workspace_root=str(ws_a),
        permission_mode="confirm",
        model_selection={"provider": "openai", "model": "model-plan"},
        context_snapshot=ContextBuilder(token_budget=TokenBudget(), agent_settings=AgentSettings()).export_snapshot(),
    )

    events: list[AgentEvent] = []

    async def send_event(event: AgentEvent) -> None:
        events.append(event)

    session = _ready_session(
        context_builder=ctx_a,
        conversation_repo=repo,
        active_conversation=conv_a,
        active_conversation_id=conv_a.id,
        send_event=send_event,
        permission_context_for_conversation=lambda target, source="runtime": SimpleNamespace(
            mode=getattr(target, "permission_mode", "confirm"),
            source=source,
            workspace_scope="project",
        ),
        permission_context=SimpleNamespace(conversation_id=conv_b.id, source="conversation.switch"),
    )

    # Simulate window having last_agent_state left over from conversation B (confirm/workspace) before returning to A (plan/read_only).
    b_state = AgentState(user_message="B turn", conversation_id=conv_b.id, workspace_root=ws_a)
    b_state.prompt_context["environment"] = {
        "permission": {"mode": "confirm", "source": "user_message", "workspace_scope": "project", "file_system_type": "workspace"},
    }
    session.last_agent_state = b_state

    async def scenario() -> None:
        await handle_context_side_query(session, {"query": "Check A permission after B"})
        assert events[-1].type == "context_side_query_result"
        prompt_text = "\n".join(str(m.content) for m in calls[-1]["messages"])
        assert '<permission_profile type="plan"' in prompt_text
        assert '<file_system type="read_only"' in prompt_text
        assert '<permission_profile type="confirm"' not in prompt_text
        assert calls[-1]["tools"] == []

        # Cold session with last_agent_state=None also emits A's authoritative plan/read_only environment.
        session.last_agent_state = None
        await handle_context_side_query(session, {"conversation_id": conv_a.id, "query": "Check cold A"})
        cold_prompt = "\n".join(str(m.content) for m in calls[-1]["messages"])
        assert '<permission_profile type="plan"' in cold_prompt
        assert '<file_system type="read_only"' in cold_prompt

        # Original conversations remain untouched.
        assert repo.get_conversation(conv_a.id).to_dict() == conv_a.to_dict()
        assert repo.get_conversation(conv_b.id).to_dict() == conv_b.to_dict()

    asyncio.run(scenario())
