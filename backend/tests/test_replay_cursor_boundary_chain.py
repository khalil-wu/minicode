"""Real EventOutbox wire and durable-cursor boundaries used by reconnect."""
from __future__ import annotations

import asyncio
import copy
import json

import pytest

from backend.ws.event_outbox import EventOutbox
from backend.ws.payload_contracts import validate_session_projection_payload


async def produce_replay(root):
    class Socket:
        def __init__(self):
            self.events = []

        async def send_json(self, payload):
            self.events.append(json.loads(json.dumps(payload)))

    socket = Socket()
    outbox = EventOutbox(
        session_id="cursor-boundary", websocket=socket, replay_root=root,
        replay_limit=100, cleanup_tasks=set(), has_active_run=lambda: False,
        requires_conversation_owner=lambda _type, _payload: False,
        workspace_scoped_event_types=(),
    )
    durable = [
        {"type": "thinking_delta", "conversation_id": "conv-recovered", "message_id": "assistant-recovered",
         "content": "Recovered thought", "source": "provider", "visibility": "timeline",
         "provider_reasoning_type": "reasoning_summary_text"},
        {"type": "done", "conversation_id": "conv-recovered", "message_id": "assistant-recovered", "status": "completed",
         "usage": {"input_tokens": 0, "output_tokens": 0, "cache_creation_input_tokens": 0,
                   "cache_read_input_tokens": 0, "input_includes_cache_read": False}},
    ]
    try:
        assert await outbox.send_payload(durable[1], log_context="prior durable event")
        assert await outbox.send_payload({"type": "runtime.capabilities", "workspace_root": "",
                                          "capabilities": {}}, log_context="live-only gap")
        for event in durable:
            assert await outbox.send_payload(event, log_context="durable cursor")
            assert await outbox.send_payload({"type": "runtime.capabilities", "workspace_root": "",
                                              "capabilities": {}}, log_context="live-only tail")
        await outbox.drain_persistence()
        assert [event["seq"] for event in socket.events] == [1, 2, 3, 4, 5, 6]
        assert outbox.current_replay_seq == 5
        assert [event["seq"] for event in outbox._store.load(limit=100)] == [1, 3, 5]
        assert await outbox.replay_missed_events(1) == 2
        replay = socket.events[-1]
        assert replay["type"] == "session.replay"
        assert replay["last_seq"] == 1
        assert replay["current_seq"] == 5
        assert replay["replayed_events"] == 2
        assert [(event["previous_replay_seq"], event["seq"]) for event in replay["events"]] == [(1, 3), (3, 5)]
        validate_session_projection_payload(replay)
        return replay
    finally:
        await outbox.drain_delivery()
        await outbox.drain_persistence()


def test_real_producer_replay_ends_at_durable_cursor_across_live_only_gaps(tmp_path):
    asyncio.run(produce_replay(tmp_path))


@pytest.mark.parametrize("mutation,error", [
    ("wire_tail", "does not reach current_seq"),
    ("truncated", "does not reach current_seq"),
    ("empty_advance", "empty session.replay cannot advance current_seq"),
])
def test_producer_contract_rejects_incomplete_replay(tmp_path, mutation, error):
    replay = copy.deepcopy(asyncio.run(produce_replay(tmp_path)))
    if mutation == "wire_tail":
        replay["current_seq"] = 6
    elif mutation == "truncated":
        replay["events"] = replay["events"][:1]
        replay["replayed_events"] = 1
    else:
        replay["events"] = []
        replay["replayed_events"] = 0
    with pytest.raises(ValueError, match=error):
        validate_session_projection_payload(replay)


def test_producer_contract_accepts_empty_replay_at_same_cursor(tmp_path):
    replay = asyncio.run(produce_replay(tmp_path))
    replay.update(last_seq=5, current_seq=5, replayed_events=0, events=[])
    validate_session_projection_payload(replay)
