from __future__ import annotations

import asyncio

import pytest

from backend.ws.approval_runtime import SessionApprovalRuntimeMixin
from backend.ws.turn_wait_state import TurnWaitState


class ApprovalHost(SessionApprovalRuntimeMixin):
    def __init__(self):
        self.turn_wait_state = TurnWaitState()
        self.events = []
        self.approval_diff_cache = {}
    async def send_event(self, event):
        self.events.append(event)


@pytest.mark.asyncio
async def test_concurrent_approval_cancel_owners_share_one_request_claim():
    host = ApprovalHost()
    request_id = 'concurrent-approval'
    host.turn_wait_state.pending_approval_payloads[request_id] = {'conversation_id': 'owned',
        'type': 'control_request', 'request': {'subtype': 'can_use_tool', 'tool_name': 'write_file', 'input': {}}}
    waiting = asyncio.create_task(host.approval_handler(request_id))
    await asyncio.sleep(0)
    notifying = host._cancel_pending_approvals(conversation_id='owned', reason='user_interrupted')
    await asyncio.gather(waiting, notifying, return_exceptions=True)
    assert len(host.events) == 1 and host.events[0].type == 'approval.cancelled'
    assert host.events[0].data['request_ids'] == [request_id]
    assert host.turn_wait_state.approval_notification_claims == {}
    assert not hasattr(host, '_settled_approval_notifications')


@pytest.mark.asyncio
async def test_interrupt_during_cached_notification_cleans_up_without_a_waiter():
    host = ApprovalHost()
    sent = asyncio.Event()

    async def blocked_send(event):
        host.events.append(event)
        sent.set()
        await asyncio.Event().wait()

    host.send_event = blocked_send
    payload = {"type": "control_request", "request_id": "cached", "conversation_id": "owned",
        "request": {"subtype": "can_use_tool", "tool_name": "sample", "input": {}}}
    host.turn_wait_state.pending_approval_payloads["cached"] = payload
    host.turn_wait_state.pending_approval_inputs["cached"] = {}
    host._mark_session_approved("sample", {}, payload=payload)
    task = asyncio.create_task(host.approval_handler("cached"))
    try:
        await asyncio.wait_for(sent.wait(), 2)
    finally:
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    assert [event.data["reason"] for event in host.events] == ["session_approved"]
    assert host.turn_wait_state.waiter_ids() == set()
    assert not host.turn_wait_state.pending_approval_inputs
    assert not host.turn_wait_state.approval_notification_claims


@pytest.mark.asyncio
async def test_approval_notification_retention_tracks_live_requests_only():
    host = ApprovalHost()
    for index in range(128):
        request_id = f'approval-{index}'
        future = asyncio.get_running_loop().create_future()
        host.turn_wait_state.register_waiter(request_id, future)
        host.turn_wait_state.pending_approval_payloads[request_id] = {'conversation_id': 'owned'}
        await host.emit_approval_cancelled_once([request_id], reason='timeout', conversation_id='owned')
        await host.emit_approval_cancelled_once([request_id], reason='duplicate', conversation_id='owned')
        future.cancel()
        host.turn_wait_state.remove_waiter(request_id)
        host.turn_wait_state.pending_approval_payloads.pop(request_id)
        assert host.turn_wait_state.approval_notification_claims == {}
    assert len(host.events) == 128
    assert not hasattr(host, '_settled_approval_notifications')
