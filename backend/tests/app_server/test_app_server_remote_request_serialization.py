"""Real service/session scheduling with controlled handlers, not native/cloud owners."""
from __future__ import annotations

import asyncio

import pytest

from backend.app_server.protocol import JsonRpcError, current_request_id
from backend.app_server.request_serialization import RequestSerializationClosed, RequestSerializationQueues
from backend.tests.app_server.test_app_server_remote_control_user_verification import (
    ABSENT, QueueTransport, connected, service_factory,
)


async def settled(predicate):
    async def wait():
        while not predicate():
            await asyncio.sleep(0)
    await asyncio.wait_for(wait(), 5)


def controlled(service, handlers):
    for name, handler in handlers.items():
        setattr(service, "handle_remote_control_" + name, handler)


@pytest.mark.asyncio
async def test_service_global_exclusive_fifo_releases_at_commit_before_network_write(service_factory):
    started = []
    first_started, release = asyncio.Event(), asyncio.Event()

    async def operation(_params, _session):
        name = current_request_id()
        started.append(name)
        if name == "first":
            first_started.set()
            await release.wait()
        return {"controlled": name}

    service = service_factory()
    controlled(service, {"enable": operation, "disable": operation})
    transport = QueueTransport()
    async with connected(service, transport=transport) as first, connected(service) as second:
        assert first.session._request_serialization_queues is second.session._request_serialization_queues
        assert first.session._outgoing is second.session._outgoing is service._outgoing
        transport.block_id = "first"
        await first.send("remoteControl/enable", {}, request_id="first")
        await first_started.wait()
        await second.send("remoteControl/disable", {}, request_id="second")
        await settled(lambda: bool(service._request_serialization_queues._queues["remote-control"].waiting))
        assert started == ["first"]
        release.set()
        await transport.write_entered.wait()
        assert (await second.receive("second"))["result"] == {"controlled": "second"}
        assert started == ["first", "second"]
        assert not transport.write_release.is_set()
        transport.write_release.set()
        assert "result" in await first.receive("first")


@pytest.mark.asyncio
@pytest.mark.parametrize("read_name,read_method,read_params,write_name,write_method,write_params,key", [
    ("status_read", "remoteControl/status/read", ABSENT, "enable", "remoteControl/enable", {}, "remote-control"),
    ("pairing_status", "remoteControl/pairing/status", {"pairingCode": "code"}, "pairing_start", "remoteControl/pairing/start", {}, "remote-control-pairing"),
    ("client_list", "remoteControl/client/list", {"environmentId": "env"}, "client_revoke", "remoteControl/client/revoke", {"environmentId": "other", "clientId": "device"}, "remote-control-clients"),
])
async def test_global_reads_join_active_group_and_cannot_overtake_waiting_writer(service_factory, read_name, read_method, read_params, write_name, write_method, write_params, key):
    service = service_factory()
    started = []
    release = {name: asyncio.Event() for name in ("a", "b", "write", "late")}

    async def operation(_params, _session):
        name = current_request_id()
        started.append(name)
        await release[name].wait()
        return {"controlled": name}

    controlled(service, {read_name: operation, write_name: operation})
    async with connected(service) as first, connected(service) as second:
        await first.send(read_method, read_params, request_id="a")
        await settled(lambda: "a" in started)
        await second.send(read_method, read_params, request_id="b")
        await settled(lambda: "b" in started)
        assert service._request_serialization_queues._queues[key].readers == 2
        await first.send(write_method, write_params, request_id="write")
        await settled(lambda: len(service._request_serialization_queues._queues[key].waiting) == 1)
        await second.send(read_method, read_params, request_id="late")
        await settled(lambda: len(service._request_serialization_queues._queues[key].waiting) == 2)
        release["a"].set()
        await first.receive("a")
        assert started == ["a", "b"]
        release["b"].set()
        await second.receive("b")
        await settled(lambda: "write" in started)
        assert "late" not in started
        release["write"].set()
        await first.receive("write")
        await settled(lambda: "late" in started)
        release["late"].set()
        await second.receive("late")
        assert started == ["a", "b", "write", "late"]


@pytest.mark.asyncio
async def test_scopes_and_service_instances_are_independent(service_factory):
    services = [service_factory(), service_factory()]
    started, release = [], asyncio.Event()

    async def operation(_params, _session):
        started.append(current_request_id())
        await release.wait()
        return {}

    for service in services:
        controlled(service, {"enable": operation, "pairing_start": operation, "client_revoke": operation})
    async with connected(services[0]) as first, connected(services[0]) as second, connected(services[1]) as other:
        await first.send("remoteControl/enable", {}, request_id="remote")
        await second.send("remoteControl/pairing/start", {}, request_id="pairing")
        await second.send("remoteControl/client/revoke", {"environmentId": "env", "clientId": "c"}, request_id="clients")
        await other.send("remoteControl/enable", {}, request_id="other-service")
        await settled(lambda: len(started) == 4)
        release.set()
        for client, name in ((first, "remote"), (second, "pairing"), (second, "clients"), (other, "other-service")):
            assert "result" in await client.receive(name)


@pytest.mark.asyncio
async def test_invalid_schema_and_gates_never_wait_for_global_scope(service_factory):
    service = service_factory()
    started, release = asyncio.Event(), asyncio.Event()

    async def operation(_params, _session):
        started.set()
        await release.wait()
        return {}

    controlled(service, {"client_revoke": operation})
    async with connected(service) as active, connected(service) as valid, connected(service, experimental=False) as disabled, connected(service, initialize=False) as fresh:
        await active.send("remoteControl/client/revoke", {"environmentId": "env", "clientId": "c"}, request_id="active")
        await started.wait()
        for client, params in ((valid, {"environmentId": None}), (disabled, {"environmentId": "env"}), (fresh, {"environmentId": "env"})):
            assert (await client.request("remoteControl/client/list", params))["error"]["code"] == -32600
        assert not service._request_serialization_queues._queues["remote-control-clients"].waiting
        release.set()
        await active.receive("active")


@pytest.mark.asyncio
@pytest.mark.parametrize("error", [JsonRpcError(-32600, "controlled typed error"), ValueError("controlled validation error"), RuntimeError("controlled owner error")])
async def test_handler_errors_release_global_scope(service_factory, error):
    service = service_factory()

    async def operation(_params, _session):
        if current_request_id() == "error":
            raise error
        return {}

    controlled(service, {"enable": operation, "disable": operation})
    async with connected(service) as first, connected(service) as second:
        await first.send("remoteControl/enable", {}, request_id="error")
        await second.send("remoteControl/disable", {}, request_id="next")
        assert "error" in await first.receive("error")
        assert (await second.receive("next"))["result"] == {}
        assert service._request_serialization_queues._queues == {}


@pytest.mark.asyncio
async def test_disconnect_drops_only_its_waiter_and_started_handler_drains(service_factory):
    service = service_factory()
    started, finished, release = [], asyncio.Event(), asyncio.Event()

    async def operation(_params, _session):
        name = current_request_id()
        started.append(name)
        if name == "active":
            await release.wait()
            finished.set()
        return {}

    controlled(service, {"enable": operation, "disable": operation})
    async with connected(service) as first, connected(service) as removed, connected(service) as third:
        await first.send("remoteControl/enable", {}, request_id="active")
        await settled(lambda: started == ["active"])
        await removed.send("remoteControl/disable", {}, request_id="removed")
        await third.send("remoteControl/disable", {}, request_id="third")
        await settled(lambda: len(service._request_serialization_queues._queues["remote-control"].waiting) == 2)
        await removed.session.close()
        closing = asyncio.create_task(first.session.close())
        await settled(lambda: first.session._closed)
        assert not finished.is_set() and started == ["active"]
        release.set()
        await asyncio.wait_for(closing, 5)
        assert finished.is_set()
        assert (await third.receive("third"))["result"] == {}
        assert started == ["active", "third"]


@pytest.mark.asyncio
async def test_cancel_waiter_does_not_cancel_prior_lease_or_leak_granted_lease():
    class Connection:
        pass
    owner = RequestSerializationQueues()
    connection = Connection()
    first = await owner.acquire(connection, "remote-control", False)
    waiting = asyncio.create_task(owner.acquire(connection, "remote-control", False))
    await asyncio.sleep(0)
    first.release()
    waiting.cancel()  # Also exercise cancellation after grant but before resumption.
    with pytest.raises(asyncio.CancelledError):
        await waiting
    next_lease = await asyncio.wait_for(owner.acquire(connection, "remote-control", False), 5)
    next_lease.release()
    assert owner._queues == {}
    owner.close()


@pytest.mark.asyncio
async def test_closing_coordinator_rejects_waiters_without_releasing_active_lease():
    class Connection:
        pass
    owner = RequestSerializationQueues()
    connection = Connection()
    active = await owner.acquire(connection, "remote-control", False)
    waiting = asyncio.create_task(owner.acquire(connection, "remote-control", True))
    await asyncio.sleep(0)
    owner.close()
    with pytest.raises(RequestSerializationClosed):
        await waiting
    assert owner._queues["remote-control"].writer
    with pytest.raises(RequestSerializationClosed):
        await owner.acquire(connection, "remote-control", True)
    active.release()
    assert owner._queues == {}
