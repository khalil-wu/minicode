from __future__ import annotations

import asyncio
from types import SimpleNamespace

import pytest

from backend.agent.message import AgentEvent
from backend.ws.approval_runtime import SessionApprovalRuntimeMixin
from backend.ws.event_outbox import EventOutbox
from backend.ws.payload_contracts import validate_session_projection_payload
from backend.ws.stream_state import apply_stream_event, create_stream_state


@pytest.mark.asyncio
@pytest.mark.parametrize(("tool_count", "block_count"), [(512, 1024), (513, 1025), (1800, 3200)])
async def test_live_restore_pages_preserve_all_tools_and_blocks(tmp_path, tool_count, block_count):
    stream = create_stream_state("owner", "assistant", "turn")
    streams = {"owner": stream}
    for index in range(tool_count):
        data = {"conversation_id": "owner", "message_id": "assistant", "turn_id": "turn",
                "id": f"tool-{index}", "name": "read_file", "args": {"file_path": f"file-{index}"}}
        apply_stream_event(streams, "owner", "tool_call", data)
        apply_stream_event(streams, "owner", "tool_result", {**data, "status": "success", "output": "ok"})
    for index in range(block_count - tool_count):
        apply_stream_event(streams, "owner", "agent.item", {
            "conversation_id": "owner", "message_id": "assistant", "turn_id": "turn",
            "id": f"narration-{index}", "kind": "process_text", "content": f"Step {index}", "status": "completed"})

    class Socket:
        def __init__(self):
            self.sent = []

        async def send_json(self, payload):
            self.sent.append(payload)

    class Owner(SessionApprovalRuntimeMixin):
        async def send_event(self, event):
            assert await self.outbox.send_payload(event.to_ws_message(), log_context="restore-test")

    socket = Socket()
    task = asyncio.create_task(asyncio.Event().wait())
    owner = Owner()
    owner.turn_wait_state = SimpleNamespace(pending_approval_payloads={})
    owner.run_manager = SimpleNamespace(run_tasks={"owner": task})
    owner._conversation_streams = streams
    owner.outbox = EventOutbox(session_id="restore", websocket=socket,
        replay_root=tmp_path / "events", replay_limit=1000, cleanup_tasks=set(), has_active_run=lambda: True,
        requires_conversation_owner=lambda *_args: True, workspace_scoped_event_types=set())
    try:
        await owner.reemit_pending_state()
        for page in socket.sent:
            validate_session_projection_payload(page)
        assert sum(len(page["tool_states"]) for page in socket.sent) == tool_count
        assert sum(len(page["content_blocks"]) for page in socket.sent) == block_count
        assert [tool["id"] for page in socket.sent for tool in page["tool_states"]] == list(stream["tool_calls"])
        if len(socket.sent) > 1:
            assert len({page["snapshot_id"] for page in socket.sent}) == 1
            assert [page["snapshot_part"] for page in socket.sent] == list(range(len(socket.sent)))
            assert [page["snapshot_complete"] for page in socket.sent] == [False] * (len(socket.sent) - 1) + [True]
        else:
            assert "snapshot_id" not in socket.sent[0]
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        await owner.outbox.drain_persistence()


@pytest.mark.asyncio
async def test_live_source_sequence_matches_snapshot_and_resume_does_not_mutate_it():
    from backend.tests.ws.test_ws_event_semantic_projection import _minimal_event_session
    session = _minimal_event_session()
    stream = create_stream_state("conversation-1", "assistant-1", "turn-1")
    session._conversation_streams = {"conversation-1": stream}
    event = AgentEvent.agent_message_delta("first", item_id="item-1")
    event.data.update(conversation_id="conversation-1", message_id="assistant-1", turn_id="turn-1")
    await session.send_event(event)
    assert session.send_payload.await_args.args[0]["source_event_seq"] == stream["event_seq"] == 1
    await session.send_event(AgentEvent.stream_resume("conversation-1", "assistant-1", [], [],
        turn_id="turn-1", event_seq=stream["event_seq"]))
    assert stream["event_seq"] == 1
    assert "source_event_seq" not in session.send_payload.await_args.args[0]
