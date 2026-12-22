"""Completion consumes current-turn input before rejecting an empty answer."""
from __future__ import annotations

import asyncio
from dataclasses import asdict
import json

import pytest

from backend.agent.context import ContextBuilder
from backend.agent.loop_session import AgentLoopSessionContext
from backend.agent.message import UserCommand
from backend.agent.query_engine import AgentSession, QueryEngine, QuerySubmission
from backend.agent.run_context import RunContext
from backend.agent.runtime import AgentRuntime
from backend.agent.state import AgentState
from backend.agent.turn_input import TurnInputQueue
from backend.artifact.store import ArtifactStore
from backend.config import AgentSettings, PermissionSettings, TokenBudget
from backend.llm.base import LLMAdapter, StreamEvent, StreamEventType, ToolCallEvent
from backend.permissions.checker import PermissionChecker
from backend.permissions.context import PermissionContext
from backend.tools.read_file import ReadFileTool
from backend.tools.registry import ToolRegistry


MARKER = "ACTUAL_PENDING_INPUT_FILE_MARKER"
INSTRUCTION = "Use the retained file marker as the final answer."
CONVERSATION = "pending-input-chain"


class CompletedResponseProvider(LLMAdapter):
    def __init__(self, candidate: str):
        self.candidate = candidate
        self.requests = []
        self.ready = asyncio.Event()
        self.release = asyncio.Event()

    async def stream_chat(self, messages, tools=None, metadata=None):
        self.requests.append([asdict(message) for message in messages])
        if len(self.requests) == 1:
            yield StreamEvent(StreamEventType.TOOL_CALL, tool_calls=[ToolCallEvent(
                id="actual-read", name="read_file", arguments={"file_path": "proof.txt"},
            )])
            yield StreamEvent(StreamEventType.DONE, finish_reason="tool_calls")
            return
        if len(self.requests) == 2:
            if self.candidate:
                item = {"type": "message", "id": "retained-candidate", "role": "assistant",
                    "phase": "final_answer", "content": [{"type": "output_text", "text": self.candidate}]}
                yield StreamEvent(StreamEventType.TEXT_CHUNK, content=self.candidate,
                    phase="final_answer", item_id="retained-candidate")
                yield StreamEvent(StreamEventType.TEXT_CHUNK, content="", phase="final_answer",
                    item_id="retained-candidate", lifecycle="item_completed", provider_items=[item])
            self.ready.set()
            await self.release.wait()
            yield StreamEvent(StreamEventType.DONE, finish_reason="completed", end_turn=True)
            return
        yield StreamEvent(StreamEventType.TEXT_CHUNK, content=MARKER,
            phase="final_answer", item_id="follow-up-answer")
        yield StreamEvent(StreamEventType.DONE, finish_reason="completed", end_turn=True)

    async def simple_chat(self, messages, **kwargs):
        raise AssertionError("No auxiliary model request is expected")


@pytest.mark.asyncio
@pytest.mark.parametrize(("pending_kind", "candidate"), [
    ("steer", ""), ("mailbox", ""), ("completion", ""),
    ("steer", "Completed candidate before the new input."),
    ("response_item", ""), ("response_item", "Completed candidate before shell output."),
    ("mixed", ""),
])
async def test_completed_response_consumes_pending_input_in_same_run(tmp_path, pending_kind, candidate):
    (tmp_path / "proof.txt").write_text(MARKER + "\n", encoding="utf-8")
    artifacts = ArtifactStore(storage_dir=tmp_path / "artifacts")
    registry = ToolRegistry()
    registry.register(ReadFileTool(artifacts))
    runtime = AgentRuntime(metrics_file=tmp_path / "metrics.jsonl",
        swarm_store_dir=tmp_path / "swarm", enable_lease_heartbeat=False)
    queue = TurnInputQueue()
    persisted, acknowledged, events = [], [], []
    provider = CompletedResponseProvider(candidate)
    context = ContextBuilder(conversation_id=CONVERSATION, workspace_root=tmp_path)
    state = AgentState(user_message="Read proof.txt, then provide its exact marker.",
        conversation_id=CONVERSATION)
    session = AgentSession(llm=provider, tool_registry=registry, artifact_store=artifacts,
        permission_checker=PermissionChecker(PermissionSettings(), tmp_path),
        agent_settings=AgentSettings(max_iterations=4, code_mode_only=False),
        token_budget=TokenBudget(), context_builder=context, owns_artifact_store=True)
    run_context = RunContext(agent_runtime=runtime, turn_input_queue=queue,
        multi_agent_version="v2", persist_consumed_turn_input=persisted.append,
        acknowledge_consumed_turn_input=acknowledged.append)
    submission = QuerySubmission(user_message=state.user_message, state=state, session=session,
        runtime=AgentLoopSessionContext(workspace_root=tmp_path,
            permission_context=PermissionContext(mode="bypass"),
            run_context=run_context, metadata={"conversation_id": CONVERSATION}))

    async def collect():
        async for event in QueryEngine().submit(submission):
            events.append(event)

    task = asyncio.create_task(collect())
    try:
        async with asyncio.timeout(8):
            await provider.ready.wait()
        run_id = next(event.data["run_id"] for event in events if event.type == "agent.run.started")
        assert MARKER in json.dumps(provider.requests[1])
        if pending_kind in {"response_item", "mixed"}:
            assert queue.inject_response_item({"role": "user", "content_kind": "shell.user_command",
                "content": INSTRUCTION if pending_kind == "response_item" else "first shell result"}, expected_turn_id=run_id)
        if pending_kind in {"steer", "mixed"}:
            command = UserCommand("user_message", {"content": INSTRUCTION,
                "conversation_id": CONVERSATION, "user_message_id": "original-steer-user",
                "assistant_message_id": "original-steer-answer", "expected_turn_id": run_id})
            assert queue.enqueue_command(command, target_message_id="initial-answer") is not None
            if pending_kind == "mixed":
                assert queue.inject_response_item({"role": "user", "content_kind": "shell.user_command",
                    "content": "second shell result"}, expected_turn_id=run_id)
        elif pending_kind != "response_item":
            child = runtime.start_subagent(subagent_id="worker", parent_run_id=run_id,
                agent_type="default", background=True, resume_config={"source_spawn_version": "v2"})
            if pending_kind == "mailbox":
                runtime.send_swarm_message(sender_id="worker", recipient_id="parent", content=INSTRUCTION,
                    author_agent_path="root.worker", recipient_agent_path="root", conversation_id=CONVERSATION,
                    sender_mailbox_epoch=child.mailbox_epoch, delivery_mode="queue_only", notify_parent=False)
            else:
                assert runtime.store_subagent_result("worker", status="completed", content=INSTRUCTION,
                    agent_path=child.agent_path, mailbox_epoch=child.mailbox_epoch) is not None
            assert runtime.complete_subagent("worker", agent_path=child.agent_path,
                mailbox_epoch=child.mailbox_epoch) is not None
        provider.release.set()
        async with asyncio.timeout(8):
            await task

        assert state.reply == MARKER
        assert len(provider.requests) == 3
        final_input = json.dumps(provider.requests[-1])
        assert MARKER in final_input and INSTRUCTION in final_input
        assert not [event for event in events if event.type == "error"]
        starts = [event for event in events if event.type == "agent.run.started"]
        completed = [event for event in events if event.type == "agent.run.completed"]
        assert len(starts) == len(completed) == 1
        assert completed[0].data["run_id"] == run_id
        assert completed[0].data["status"] == "completed"
        assert [(run["run_id"], run["status"]) for run in runtime.list_runs(
            conversation_id=CONVERSATION, include_swarm=False)["runs"]] == [(run_id, "completed")]
        assert sum(event.type == "tool_result" for event in events) == 1
        if pending_kind in {"steer", "mixed"}:
            assert len(persisted) == 1 and persisted == acknowledged
            assert persisted[0].original_command is command
            assert queue.pending_count() == 0
        elif pending_kind == "response_item":
            assert not persisted and not acknowledged and queue.pending_count() == 0
        else:
            assert not runtime.has_pending_agent_input(agent_id=run_id, conversation_id=CONVERSATION)
        history = context.export_snapshot()["history"]
        answers = [message for message in history if message.get("role") == "assistant" and message.get("content")
            and message.get("content") in {candidate, MARKER}]
        assert [message["content"] for message in answers] == ([candidate, MARKER] if candidate else [MARKER])
        if candidate:
            assert candidate in final_input
        if pending_kind in {"response_item", "mixed"}:
            expected = [INSTRUCTION] if pending_kind == "response_item" else [
                "first shell result", INSTRUCTION, "second shell result",
            ]
            for snapshot in (history, provider.requests[-1]):
                # Steers can carry the project's system reminders before the prompt.
                relevant = [m["content"] if m.get("content_kind") == "shell.user_command" else INSTRUCTION
                    for m in snapshot if m.get("role") == "user" and (
                        m.get("content_kind") == "shell.user_command" or str(m.get("content")).endswith(INSTRUCTION)
                    )]
                assert relevant == expected
                assert sum(m.get("content_kind") == "shell.user_command" for m in snapshot) == (
                    2 if pending_kind == "mixed" else 1
                )
    finally:
        provider.release.set()
        if not task.done():
            task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        await session.aclose()
        await runtime.aclose(release_lease=True)
