"""Bounded real dispatch/transport tests; controlled markers are not native proofs."""
from __future__ import annotations

import asyncio
import io
import json

import pytest

from backend.app_server.outgoing import CHANNEL_CAPACITY, OutgoingClosed, OutgoingMessageQueue
from backend.app_server.protocol import JsonRpcSession, StdioJsonRpcTransport, WebSocketServerTransport, ZstdStreamDecoder
from backend.app_server.user_verification import GuardedResponse, cancelled_error
from backend.tests.app_server.test_app_server_remote_control_user_verification import (
    QueueTransport, VERIFY, connected, service_factory,
)
from backend.tests.app_server.test_app_server_remote_request_serialization import settled


@pytest.mark.asyncio
async def test_server_request_ids_are_shared_across_connections_and_reject_wrong_reply_types(service_factory):
    service = service_factory()
    async with connected(service, origin="websocket") as first, connected(service, origin="stdio") as second:
        for expected, client in enumerate((first, second, first)):
            query = asyncio.create_task(client.session.send_request("currentTime/read", {"threadId": "thread"}))
            request = await asyncio.wait_for(client.transport.outgoing.get(), 5)
            assert type(request["id"]) is int and request["id"] == expected
            for wrong in (str(expected), bool(expected), float(expected), [], None):
                await client.transport.incoming.put(json.dumps({"id": wrong, "result": "mismatched"}))
            await client.transport.incoming.put(json.dumps({"id": expected, "result": "accepted"}))
            assert await asyncio.wait_for(query, 5) == "accepted"
            assert client.session._pending_outbound == {}


@pytest.mark.asyncio
async def test_pending_desktop_tool_calls_survive_disconnect_and_only_replay_to_the_resuming_thread(service_factory):
    service = service_factory()
    owner = service._outgoing
    tasks, requests = [], []
    try:
        async with connected(service, origin="websocket") as first:
            for tid, call_id in (("other", "shared"), ("live", "shared"), ("live", "second")):
                params = {"threadId": tid, "turnId": "turn", "callId": call_id}
                tasks.append(asyncio.create_task(first.session.send_request("item/tool/call", params, timeout=None)))
                requests.append(await asyncio.wait_for(first.transport.outgoing.get(), 5))
        assert not any(task.done() for task in tasks)
        assert owner.replay_tool_calls(first.session, "unrelated") is None
        async with connected(service, origin="websocket") as second:
            replay = owner.replay_tool_calls(second.session, "live")
            await replay()
            assert [await asyncio.wait_for(second.transport.outgoing.get(), 5) for _ in range(2)] == requests[1:]
            # A connection can only respond to requests actually sent to it.
            for request, result in zip(requests, ("unrelated", "accepted", "finished")):
                await second.transport.incoming.put(json.dumps({"id": request["id"], "result": result}))
            assert await asyncio.wait_for(asyncio.gather(*tasks[1:]), 5) == ["accepted", "finished"]
            assert not tasks[0].done()
            assert owner.replay_tool_calls(second.session, "live") is None
    finally:
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
    assert not owner._tool_calls


@pytest.mark.asyncio
async def test_resolved_desktop_tool_is_not_replayed_after_backpressure(service_factory):
    service = service_factory()
    owner = service._outgoing
    async with connected(service, origin="websocket") as client:
        call = asyncio.create_task(client.session.send_request("item/tool/call", {"threadId": "live"}))
        original = await asyncio.wait_for(client.transport.outgoing.get(), 5)
        permits = [await owner.reserve() for _ in range(CHANNEL_CAPACITY)]
        replay = asyncio.create_task(owner.replay_tool_calls(client.session, "live")())
        try:
            await settled(lambda: bool(owner._waiters))
            await client.transport.incoming.put(json.dumps({"id": original["id"], "result": "accepted"}))
            assert await asyncio.wait_for(call, 5) == "accepted"
        finally:
            for permit in permits:
                permit.release()
        await asyncio.wait_for(replay, 5)
        assert not owner._tool_calls and owner.available_capacity == CHANNEL_CAPACITY
        await client.request("thread/loaded/list", {})
        assert not [e for e in client.notifications if e["method"] == "item/tool/call"]


async def fill_real_outgoing(owner, session, transport):
    transport.block_id = "writer-block"
    await session._send_response("writer-block", result={})
    await transport.write_entered.wait()
    # A non-disconnectable writer has 128 queued messages plus one routing wait.
    for _ in range(CHANNEL_CAPACITY + 1):
        await session.notify("controlled/filler", {})
    await settled(lambda: owner._connections[session].queue.qsize() == CHANNEL_CAPACITY and owner._queue.empty())
    for _ in range(CHANNEL_CAPACITY):
        await session.notify("controlled/filler", {})
    assert owner._queue.qsize() == CHANNEL_CAPACITY and owner.available_capacity == 0


@pytest.mark.asyncio
@pytest.mark.parametrize("request_id", [77, "77"])
async def test_backpressure_keeps_context_cancellable_then_checks_after_reserve(service_factory, request_id):
    service = service_factory()
    started, tokens, checked = asyncio.Event(), [], []

    async def worker(_params, session):
        token = session.user_verification_cancellation()
        tokens.append(token)
        started.set()

        def check():
            checked.append(True)
            assert (type(request_id), request_id) not in session._user_verification_requests
            if token.is_set():
                raise cancelled_error()

        return GuardedResponse({"controlledSensitiveMarker": "never-commit-after-cancel"}, check)

    service.handle_user_verification_verify = worker
    transport = QueueTransport()
    async with connected(service, transport=transport) as client:
        await fill_real_outgoing(service._outgoing, client.session, transport)
        await client.send("userVerification/verify", VERIFY, request_id=request_id)
        await started.wait()
        await settled(lambda: bool(service._outgoing._waiters))
        assert checked == [] and (type(request_id), request_id) in client.session._user_verification_requests
        cancel_id = await client.send("userVerification/cancel", {"requestId": request_id})
        await asyncio.wait_for(tokens[0].wait(), 5)
        assert checked == []
        transport.write_release.set()
        response = await client.receive(request_id)
        assert response["error"]["data"] == {"type": "cancelled", "reason": "interrupted"}
        assert "controlledSensitiveMarker" not in json.dumps(response)
        assert (await client.receive(cancel_id))["result"] == {}
        assert checked == [True] and client.session._user_verification_requests == {}


@pytest.mark.asyncio
@pytest.mark.parametrize("stop", ["receiver", "request", "connection"])
async def test_reserve_failure_and_cancellation_clean_context_without_committing_payload(service_factory, stop):
    service = service_factory()
    started, checked = asyncio.Event(), []

    async def worker(_params, _session):
        started.set()
        return GuardedResponse({"controlledSensitiveMarker": "not-sent"}, lambda: checked.append(True))

    service.handle_user_verification_verify = worker
    transport = QueueTransport()
    async with connected(service, transport=transport) as client:
        await fill_real_outgoing(service._outgoing, client.session, transport)
        await client.send("userVerification/verify", VERIFY, request_id="guarded")
        await started.wait()
        await settled(lambda: bool(service._outgoing._waiters))
        if stop == "receiver":
            await service._outgoing.aclose()
        elif stop == "connection":
            await client.session.close()
        else:
            tasks = list(client.session._inbound_tasks)
            assert len(tasks) == 1
            tasks[0].cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
        await settled(lambda: client.session._user_verification_requests == {})
        assert checked == []
        assert all("controlledSensitiveMarker" not in envelope.text for envelope in list(service._outgoing._queue._queue))
        transport.write_release.set()


@pytest.mark.asyncio
async def test_capacity_reservation_close_and_cancel_after_grant_release_exactly_once():
    owner = OutgoingMessageQueue()
    permits = [await owner.reserve() for _ in range(CHANNEL_CAPACITY)]
    waiter = asyncio.create_task(owner.reserve())
    await asyncio.sleep(0)
    assert not waiter.done() and owner.available_capacity == 0
    permits.pop().release()
    waiter.cancel()
    with pytest.raises(asyncio.CancelledError):
        await waiter
    assert owner.available_capacity == 1
    extra = await owner.reserve()
    closed_waiter = asyncio.create_task(owner.reserve())
    await asyncio.sleep(0)
    await owner.aclose()
    with pytest.raises(OutgoingClosed):
        await closed_waiter
    with pytest.raises(OutgoingClosed):
        extra.send(object(), "{}")
    for permit in permits:
        permit.release()
        permit.release()
    assert owner.available_capacity == CHANNEL_CAPACITY and owner._queue.empty()


@pytest.mark.asyncio
async def test_guard_and_commit_have_no_suspension_and_later_cancel_does_not_retract(service_factory):
    service = service_factory()
    tokens = []

    async def worker(_params, session):
        token = session.user_verification_cancellation()
        tokens.append(token)

        def check():
            assert not token.is_set()
            asyncio.get_running_loop().call_soon(token.set)

        return GuardedResponse({"controlledSensitiveMarker": "committed-before-later-cancel"}, check)

    service.handle_user_verification_verify = worker
    transport = QueueTransport()
    async with connected(service, transport=transport) as client:
        transport.block_id = "guarded"
        await client.send("userVerification/verify", VERIFY, request_id="guarded")
        await transport.write_entered.wait()
        assert tokens[0].is_set() and client.session._user_verification_requests == {}
        transport.write_release.set()
        assert (await client.receive("guarded"))["result"]["controlledSensitiveMarker"] == "committed-before-later-cancel"
        assert (await client.request("userVerification/cancel", {"requestId": "guarded"}))["result"] == {}


@pytest.mark.asyncio
async def test_async_guard_is_rejected_without_payload_or_capacity_leak(service_factory):
    service = service_factory()

    async def invalid_check():
        raise AssertionError("An async guard must never execute")

    async def worker(_params, _session):
        return GuardedResponse({"controlledSensitiveMarker": "not-sent"}, invalid_check)

    service.handle_user_verification_verify = worker
    async with connected(service) as client:
        response = await client.request("userVerification/verify", VERIFY)
        assert response["error"]["code"] == -32603
        assert "synchronous and nonblocking" in response["error"]["message"]
        assert "controlledSensitiveMarker" not in json.dumps(response)
        assert client.session._user_verification_requests == {}
        await settled(lambda: service._outgoing.available_capacity == CHANNEL_CAPACITY)


@pytest.mark.asyncio
async def test_last_connection_drains_outgoing_tasks_and_same_service_can_rebind(service_factory):
    service = service_factory()
    async with connected(service) as client:
        assert (await client.request("userVerification/status", {}))["result"]["credentialId"] is None
    assert service._outgoing._router is None
    assert service._outgoing._router_tasks == set() and service._outgoing._writer_tasks == set()
    assert not service._outgoing.closed and service._outgoing.available_capacity == CHANNEL_CAPACITY
    async with connected(service) as rebound:
        assert (await rebound.request("userVerification/status", {}))["result"]["credentialId"] is None


@pytest.mark.asyncio
@pytest.mark.parametrize("failure", ["guard", "sender"])
async def test_failed_guard_or_admission_does_not_launch_after_response_hook(service_factory, failure):
    service = service_factory()
    callback, started = asyncio.Event(), asyncio.Event()

    async def worker(_params, session):
        session.after_response(callback.set)
        started.set()
        if failure == "sender":
            service._outgoing.close()

        def check():
            raise cancelled_error()

        return GuardedResponse({"controlledSensitiveMarker": "not-sent"}, check)

    service.handle_user_verification_verify = worker
    async with connected(service) as client:
        request_id = await client.send("userVerification/verify", VERIFY)
        await started.wait()
        if failure == "guard":
            assert (await client.receive(request_id))["error"]["data"]["type"] == "cancelled"
        await settled(lambda: not client.session._inbound_tasks)
        assert not callback.is_set() and client.session._user_verification_requests == {}


class MemoryConnection:
    def __init__(self, *, fail=False):
        self.outgoing = asyncio.Queue()
        self.fail = fail
        self.closed = False

    async def send(self, raw):
        if self.fail:
            raise OSError("controlled write failure")
        await self.outgoing.put(raw)

    async def close(self):
        self.closed = True


@pytest.mark.asyncio
async def test_disconnecting_slow_websocket_keeps_other_connection_and_router_running(service_factory):
    service = service_factory()
    connection = MemoryConnection()
    transport = WebSocketServerTransport(connection)
    session = JsonRpcSession(transport)
    service.bind(session)
    async with connected(service) as other:
        await transport._write_lock.acquire()
        try:
            await session.notify("controlled/blocked", {})
            await settled(lambda: service._outgoing._connections[session].queue.empty() and service._outgoing._queue.empty())
            for _ in range(CHANNEL_CAPACITY + 1):
                await session.notify("controlled/filler", {})
            await settled(lambda: session._closed)
            assert (await other.request("userVerification/status", {}))["result"]["unavailableReason"] == "providerUnavailable"
            assert not service._outgoing.closed and other.session in service._outgoing._connections
        finally:
            if transport._write_lock.locked():
                transport._write_lock.release()
            await session.close()


@pytest.mark.asyncio
async def test_zstd_single_writer_preserves_response_notification_request_order_and_failure_poisoning(service_factory):
    service = service_factory()
    connection = MemoryConnection()
    transport = WebSocketServerTransport(connection, compression="zstd")
    session = JsonRpcSession(transport)
    service.bind(session)
    try:
        await session._send_response("reply", result={})
        await session.notify("controlled/note", {})
        request = asyncio.create_task(session.send_request("controlled/request", {}, request_id="outbound"))
        decoder = ZstdStreamDecoder()
        messages = []
        for _ in range(3):
            raw = await asyncio.wait_for(connection.outgoing.get(), 5)
            messages.append(json.loads(decoder.decode(raw)))
        assert messages[0]["id"] == "reply" and messages[1]["method"] == "controlled/note" and messages[2]["id"] == "outbound"
        session._resolve_outbound_response({"id": "outbound", "result": {"ok": True}})
        assert await request == {"ok": True}
        connection.fail = True
        await session.notify("controlled/fail", {})
        await settled(lambda: session._closed)
        assert transport.write_failed and connection.closed
    finally:
        await session.close()


@pytest.mark.asyncio
async def test_stdio_keeps_ndjson_and_after_response_waits_for_physical_ack(service_factory):
    service = service_factory()
    stdout = io.BytesIO()
    stdio = JsonRpcSession(StdioJsonRpcTransport(stdin=io.BytesIO(), stdout=stdout))
    service.bind(stdio)
    try:
        complete = await stdio._send_response("stdio", result={"ok": True}, wait_for_write=True)
        await complete
        assert stdout.getvalue() == b'{"jsonrpc": "2.0", "id": "stdio", "result": {"ok": true}}\n'
    finally:
        await stdio.close()
    transport = QueueTransport()
    async with connected(service, transport=transport) as client:
        callback = asyncio.Event()

        async def handler(_params, session):
            session.after_response(callback.set)
            return {}

        client.session.register_request("controlled/hooks", handler)
        transport.block_id = "hooked"
        await client.send("controlled/hooks", {}, request_id="hooked")
        await transport.write_entered.wait()
        assert not callback.is_set()
        transport.write_release.set()
        await client.receive("hooked")
        await asyncio.wait_for(callback.wait(), 5)
