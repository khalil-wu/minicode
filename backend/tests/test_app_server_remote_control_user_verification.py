from __future__ import annotations

import asyncio
import base64
import errno
import io
import json
from contextlib import asynccontextmanager

import pytest
import pytest_asyncio

from backend.app_server.protocol import (
    FastAPIWebSocketTransport,
    JsonRpcSession,
    StdioJsonRpcTransport,
    WebSocketServerTransport,
    current_request_id,
)
from backend.app_server.service import AppServerService
from backend.app_server.remote_control import RemoteControlEnableError


ABSENT = object()
VERIFY = {"challenge": "YQ", "title": "Approve", "description": ""}
UNAVAILABLE = {
    "code": -32603,
    "message": "User verification is not available in this build or account.",
    "data": {"type": "unavailable", "reason": "providerUnavailable"},
}
INVALID_CONTENT = {
    "code": -32602,
    "message": "Invalid verification challenge or display text.",
    "data": {"type": "invalidRequest", "reason": "invalidParams"},
}
CANONICAL_CALLS = [
    ("remoteControl/enable", {}),
    ("remoteControl/disable", {}),
    ("remoteControl/status/read", ABSENT),
    ("remoteControl/pairing/start", {}),
    ("remoteControl/pairing/status", {"pairingCode": "code"}),
    ("remoteControl/client/list", {"environmentId": "env"}),
    ("remoteControl/client/revoke", {"environmentId": "env", "clientId": "client"}),
    ("userVerification/status", {}),
    ("userVerification/enroll", {}),
    ("userVerification/delete", {}),
    ("userVerification/verify", VERIFY),
    ("userVerification/cancel", {"requestId": "unknown"}),
]


class QueueTransport:
    def __init__(self):
        self.incoming = asyncio.Queue()
        self.outgoing = asyncio.Queue()
        self.block_id = ABSENT
        self.write_entered = asyncio.Event()
        self.write_release = asyncio.Event()

    async def read_message(self):
        return await self.incoming.get()

    async def write_message(self, raw):
        message = json.loads(raw)
        if type(message.get("id")) is type(self.block_id) and message.get("id") == self.block_id:
            self.write_entered.set()
            await self.write_release.wait()
        await self.outgoing.put(message)

    async def close(self):
        pass


class RpcClient:
    def __init__(self, transport, session):
        self.transport = transport
        self.session = session
        self.counter = 0
        self.buffered = []
        self.notifications = []

    async def send(self, method, params=ABSENT, request_id=ABSENT):
        self.counter += 1
        request_id = self.counter if request_id is ABSENT else request_id
        message = {"jsonrpc": "2.0", "id": request_id, "method": method}
        if params is not ABSENT:
            message["params"] = params
        await self.transport.incoming.put(json.dumps(message))
        return request_id

    async def receive(self, request_id):
        def matches(message):
            return "id" in message and type(message["id"]) is type(request_id) and message["id"] == request_id

        while True:
            for index, message in enumerate(self.buffered):
                if matches(message):
                    return self.buffered.pop(index)
            message = await asyncio.wait_for(self.transport.outgoing.get(), 5)
            if "method" in message:
                self.notifications.append(message)
            elif matches(message):
                return message
            else:
                self.buffered.append(message)

    async def request(self, method, params=ABSENT, request_id=ABSENT):
        return await self.receive(await self.send(method, params, request_id))


@pytest_asyncio.fixture
async def service_factory(tmp_path):
    services = []

    def make(**kwargs):
        service = AppServerService(default_workspace=tmp_path, **kwargs)
        services.append(service)
        return service

    yield make
    for service in services:
        await service.shutdown()


@asynccontextmanager
async def connected(service, *, experimental=True, origin="inProcess", transport=None, initialize=True):
    transport = transport or QueueTransport()
    session = JsonRpcSession(transport, connection_origin=origin)
    service.bind(session)
    serving = asyncio.create_task(session.serve_forever())
    client = RpcClient(transport, session)
    try:
        if initialize:
            response = await client.request("initialize", {
                "clientInfo": {"name": "parity-test", "version": "1"},
                "capabilities": {"experimentalApi": experimental},
            })
            assert "result" in response, response
            assert (await client.request("initialized", {}))["result"] == {}
        yield client
    finally:
        transport.write_release.set()
        await transport.incoming.put(None)
        await asyncio.wait_for(serving, 5)


@pytest.mark.asyncio
async def test_canonical_methods_require_initialize_and_experimental_capability(service_factory):
    service = service_factory()
    async with connected(service, initialize=False) as client:
        for method, params in CANONICAL_CALLS:
            assert (await client.request(method, params))["error"] == {"code": -32600, "message": "Not initialized"}
    async with connected(service, experimental=False) as client:
        for method, params in CANONICAL_CALLS:
            assert (await client.request(method, params))["error"] == {
                "code": -32600, "message": f"{method} requires experimentalApi capability",
            }


@pytest.mark.asyncio
async def test_absent_owners_never_fabricate_connection_or_verification(service_factory):
    async with connected(service_factory()) as client:
        for method, params in CANONICAL_CALLS[:7]:
            assert (await client.request(method, params))["error"] == {
                "code": -32603, "message": "remote control is unavailable for this app-server",
            }
        assert (await client.request("userVerification/status", {}))["result"] == {
            "credentialId": None, "unavailableReason": "providerUnavailable",
            "unavailableMessage": UNAVAILABLE["message"],
        }
        for method in ("userVerification/enroll", "userVerification/delete", "userVerification/verify"):
            assert (await client.request(method, VERIFY if method.endswith("verify") else {}))["error"] == UNAVAILABLE
        assert (await client.request("userVerification/cancel", {"requestId": "unknown"}))["result"] == {}
        for alias in ("remoteControl/status", "remoteControl/enroll", "remoteControl/unenroll", "remoteControl/rotateCredentials", "remoteControl/listDevices", "userVerification/revoke", "userVerification/preferences/set"):
            assert (await client.request(alias, {}))["error"]["code"] == -32601
        assert client.notifications == []


@pytest.mark.asyncio
async def test_required_struct_shapes_and_closed_verification_objects(service_factory):
    async with connected(service_factory()) as client:
        for method, _ in CANONICAL_CALLS[3:]:
            for params in (ABSENT, None, [], False, "x"):
                assert (await client.request(method, params))["error"]["code"] == -32600
        for method in ("userVerification/status", "userVerification/enroll", "userVerification/delete"):
            assert (await client.request(method, {"extra": True}))["error"]["code"] == -32600
        for params in ({}, {**VERIFY, "extra": True}, {**VERIFY, "challenge": 1}, {"challenge": "YQ", "title": "x"}):
            error = (await client.request("userVerification/verify", params))["error"]
            assert error["code"] == -32600
            assert "data" not in error
        for params in ({}, [], {"extra": True}):
            assert (await client.request("remoteControl/status/read", params))["error"]["code"] == -32600
        for method in ("remoteControl/enable", "remoteControl/disable"):
            assert (await client.request(method, None))["error"]["code"] == -32603
            assert (await client.request(method, {"ephemeral": None}))["error"]["code"] == -32600


@pytest.mark.asyncio
async def test_verification_content_limits_and_canonical_base64url(service_factory):
    encoded = lambda data: base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")
    invalid = [
        {"challenge": value} for value in ("", "!", "YQ=", "YQ==", "YR", "A", "Y+", "Y/", encoded(b"a" * 4097))
    ] + [{"title": ""}, {"title": "汉" * 86}, {"description": "汉" * 1366}]
    valid = [
        {}, {"challenge": encoded(b"a" * 4096)}, {"title": "汉" * 85 + "a"}, {"description": "汉" * 1365 + "a"},
    ]
    async with connected(service_factory(), origin="stdio") as client:
        for changes in invalid:
            assert (await client.request("userVerification/verify", {**VERIFY, **changes}))["error"] == INVALID_CONTENT
        for changes in valid:
            assert (await client.request("userVerification/verify", {**VERIFY, **changes}))["error"] == UNAVAILABLE


@pytest.mark.asyncio
@pytest.mark.parametrize("origin", ["websocket", "remoteControl"])
async def test_network_origin_rejected_before_challenge_content_and_cannot_be_spoofed(service_factory, origin):
    async with connected(service_factory(), origin=origin) as client:
        assert (await client.request("userVerification/verify", {**VERIFY, "challenge": "!"}))["error"] == UNAVAILABLE
        assert (await client.request("userVerification/verify", {**VERIFY, "origin": "stdio"}))["error"]["code"] == -32600
        assert client.session.connection_origin == origin


def test_connection_origin_uses_real_transport_class():
    assert JsonRpcSession(StdioJsonRpcTransport(stdin=io.BytesIO(), stdout=io.BytesIO())).connection_origin == "stdio"
    assert JsonRpcSession(FastAPIWebSocketTransport(object())).connection_origin == "websocket"
    assert JsonRpcSession(WebSocketServerTransport(object())).connection_origin == "websocket"
    assert JsonRpcSession(QueueTransport()).connection_origin == "inProcess"
    with pytest.raises(ValueError):
        JsonRpcSession(QueueTransport(), connection_origin="caller-param")


@pytest.mark.asyncio
async def test_cancel_accepts_only_closed_typed_i64_or_string_ids(service_factory):
    async with connected(service_factory()) as client:
        for value in (None, True, False, 1.0, [], {}, 1 << 63, -(1 << 63) - 1):
            assert (await client.request("userVerification/cancel", {"requestId": value}))["error"]["code"] == -32600
        for params in ({}, {"requestId": "x", "extra": True}):
            assert (await client.request("userVerification/cancel", params))["error"]["code"] == -32600
        for value in ("", "unknown", 0, -(1 << 63), (1 << 63) - 1):
            assert (await client.request("userVerification/cancel", {"requestId": value}))["result"] == {}


@pytest.mark.asyncio
async def test_cancel_scopes_to_same_session_and_exact_id_type(service_factory):
    service = service_factory()
    started = {}
    tokens = {}

    async def worker(_params, session):
        key = (id(session), type(current_request_id()), current_request_id())
        token = session.user_verification_cancellation()
        assert token is not None
        tokens[key] = token
        started.setdefault(key, asyncio.Event()).set()
        await token.wait()
        return {"testWorker": "finished"}

    service.handle_user_verification_verify = worker
    async with connected(service) as first, connected(service) as second:
        await first.send("userVerification/verify", VERIFY, request_id=20)
        await first.send("userVerification/verify", VERIFY, request_id="20")
        keys = [(id(first.session), kind, value) for kind, value in ((int, 20), (str, "20"))]
        for key in keys:
            await asyncio.wait_for(started.setdefault(key, asyncio.Event()).wait(), 5)
        assert (await second.request("userVerification/cancel", {"requestId": 20}))["result"] == {}
        assert not any(tokens[key].is_set() for key in keys)
        assert (await first.request("userVerification/cancel", {"requestId": 20}))["result"] == {}
        assert tokens[keys[0]].is_set() and not tokens[keys[1]].is_set()
        response = await first.receive(20)
        assert response["error"] == {"code": -32603, "message": "User verification was cancelled.", "data": {"type": "cancelled", "reason": "interrupted"}}
        assert (int, 20) not in first.session._user_verification_requests
        assert (await first.request("userVerification/cancel", {"requestId": "20"}))["result"] == {}
        assert (await first.receive("20"))["error"]["data"] == {"type": "cancelled", "reason": "interrupted"}
        assert (await first.request("userVerification/cancel", {"requestId": 20}))["result"] == {}
        assert first.session._user_verification_requests == {}


@pytest.mark.asyncio
async def test_cancel_does_not_signal_turn_elicitation_or_cancel_operations(service_factory):
    service = service_factory()
    release = asyncio.Event()
    started = asyncio.Event()
    contexts = []

    async def unrelated_worker(_params, session):
        contexts.append(session.user_verification_cancellation())
        started.set()
        await release.wait()
        return {}

    service.handle_turn_interrupt = unrelated_worker
    async with connected(service) as client:
        client.session.register_request("test/elicitation", unrelated_worker)
        await client.send("turn/interrupt", {"threadId": "t", "turnId": "u"}, request_id="turn")
        await asyncio.wait_for(started.wait(), 5)
        started.clear()
        await client.send("test/elicitation", {}, request_id="elicitation")
        await asyncio.wait_for(started.wait(), 5)
        for value in ("turn", "elicitation", "cancel-self"):
            assert (await client.request("userVerification/cancel", {"requestId": value}, request_id="cancel-self"))["result"] == {}
        assert contexts == [None, None]
        assert client.session._user_verification_requests == {}
        release.set()
        assert (await client.receive("turn"))["result"] == {}
        assert (await client.receive("elicitation"))["result"] == {}


@pytest.mark.asyncio
async def test_cancel_context_ends_at_guarded_commit_before_response_write(service_factory):
    from backend.app_server.user_verification import unavailable_response

    service = service_factory()
    observed = []

    async def status(params, session):
        observed.append(session.user_verification_cancellation())
        return unavailable_response("userVerification/status", params, session.connection_origin)

    service.handle_user_verification_status = status
    transport = QueueTransport()
    async with connected(service, transport=transport) as client:
        handled = asyncio.Event()
        original_cancel = client.session._request_handlers["userVerification/cancel"]

        async def cancel(params, session):
            result = original_cancel(params, session)
            if asyncio.iscoroutine(result):
                result = await result
            handled.set()
            return result

        client.session.register_request("userVerification/cancel", cancel)
        transport.block_id = "status"
        await client.send("userVerification/status", {}, request_id="status")
        await asyncio.wait_for(transport.write_entered.wait(), 5)
        assert client.session._user_verification_requests == {}
        token = observed[0]
        cancel_id = await client.send("userVerification/cancel", {"requestId": "status"})
        await asyncio.wait_for(handled.wait(), 5)
        assert not token.is_set()  # Cancellation after central commit is a completed/unknown no-op.
        transport.write_release.set()
        assert (await client.receive("status"))["result"]["credentialId"] is None
        assert (await client.receive(cancel_id))["result"] == {}
        assert client.session._user_verification_requests == {}


@pytest.mark.asyncio
async def test_disconnect_signals_native_operation_tokens_and_clears_registry(service_factory):
    service = service_factory()
    started = asyncio.Event()
    observed = []

    async def worker(_params, session):
        token = session.user_verification_cancellation()
        observed.append(token)
        started.set()
        await asyncio.Event().wait()

    service.handle_user_verification_enroll = worker
    async with connected(service) as client:
        await client.send("userVerification/enroll", {}, request_id="native")
        await asyncio.wait_for(started.wait(), 5)
    assert observed[0].is_set()
    assert client.session._user_verification_requests == {}


class RecordingRemoteHandle:
    def __init__(self):
        self.calls = []
        self.allowed_error = None
        self.operation_error = None
        self.current = {"status": "disabled", "serverName": "owner", "installationId": "install", "environmentId": "env", "extra": "ignored"}

    def ensure_remote_control_allowed(self):
        self.calls.append(("allowed",))
        if self.allowed_error:
            raise self.allowed_error

    def status(self):
        self.calls.append(("status",))
        if self.operation_error:
            raise self.operation_error
        return self.current

    async def enable(self, client_name):
        self.calls.append(("enable", client_name))
        if self.operation_error:
            raise self.operation_error
        self.current = {**self.current, "status": "connecting"}
        return self.current

    def enable_ephemeral(self):
        self.calls.append(("enable_ephemeral",))
        if self.operation_error:
            raise self.operation_error
        self.current = {**self.current, "status": "connecting"}
        return self.current

    async def disable(self, client_name):
        self.calls.append(("disable", client_name))
        if self.operation_error:
            raise self.operation_error
        self.current = {**self.current, "status": "disabled"}
        return self.current

    async def disable_ephemeral(self):
        self.calls.append(("disable_ephemeral",))
        return self.current

    async def start_pairing(self, params, client_name):
        self.calls.append(("start_pairing", params, client_name))
        if self.operation_error:
            raise self.operation_error
        return {"pairingCode": "opaque", "manualPairingCode": "123456", "environmentId": "env", "expiresAt": 100, "extra": "ignored"}

    async def pairing_status(self, params):
        self.calls.append(("pairing_status", params))
        if self.operation_error:
            raise self.operation_error
        return {"claimed": True, "extra": "ignored"}

    async def list_clients(self, params):
        self.calls.append(("list_clients", params))
        if self.operation_error:
            raise self.operation_error
        return {"data": [{"clientId": "device", "displayName": "Phone", "lastSeenAt": 42, "extra": "ignored"}], "nextCursor": "next"}

    async def revoke_client(self, params):
        self.calls.append(("revoke_client", params))
        if self.operation_error:
            raise self.operation_error
        return {"extra": "ignored"}


@pytest.mark.asyncio
async def test_remote_handle_delegation_identity_ephemeral_paging_and_notifications(service_factory):
    handle = RecordingRemoteHandle()
    async with connected(service_factory(remote_control_handle=handle)) as client:
        assert (await client.request("remoteControl/status/read"))["result"] == {key: value for key, value in handle.current.items() if key != "extra"}
        assert (await client.request("remoteControl/enable", {"extra": "ignored"}))["result"]["status"] == "connecting"
        assert (await client.request("remoteControl/disable", {}))["result"]["status"] == "disabled"
        await client.request("remoteControl/enable", {"ephemeral": True})
        await client.request("remoteControl/disable", {"ephemeral": True})
        assert (await client.request("remoteControl/pairing/start", {"manualCode": True, "extra": "ignored"}))["result"] == {"pairingCode": "opaque", "manualPairingCode": "123456", "environmentId": "env", "expiresAt": 100}
        assert (await client.request("remoteControl/pairing/status", {"manualPairingCode": "123456"}))["result"] == {"claimed": True}
        result = (await client.request("remoteControl/client/list", {"environmentId": "env", "cursor": "page", "limit": 25, "order": "desc"}))["result"]
        assert result == {"data": [{"clientId": "device", "displayName": "Phone", "deviceType": None, "platform": None, "osVersion": None, "deviceModel": None, "appVersion": None, "lastSeenAt": 42}], "nextCursor": "next"}
        assert (await client.request("remoteControl/client/revoke", {"environmentId": "env", "clientId": "device"}))["result"] == {}
        calls = [call for call in handle.calls if call[0] != "allowed"]
        assert calls == [
            ("status",), ("enable", "parity-test"), ("disable", "parity-test"), ("enable_ephemeral",), ("disable_ephemeral",),
            ("start_pairing", {"manualCode": True}, "parity-test"),
            ("pairing_status", {"pairingCode": None, "manualPairingCode": "123456"}),
            ("list_clients", {"environmentId": "env", "cursor": "page", "limit": 25, "order": "desc"}),
            ("revoke_client", {"environmentId": "env", "clientId": "device"}),
        ]
        assert len(client.notifications) == 4
        assert all(item["method"] == "remoteControl/status/changed" and set(item["params"]) == {"status", "serverName", "installationId", "environmentId"} for item in client.notifications)


@pytest.mark.asyncio
async def test_remote_schema_value_and_managed_error_order(service_factory):
    absent = service_factory()
    async with connected(absent) as client:
        for params, message in (({}, "requires pairingCode or manualPairingCode"), ({"pairingCode": "a", "manualPairingCode": "b"}, "accepts either pairingCode or manualPairingCode, not both")):
            error = (await client.request("remoteControl/pairing/status", params))["error"]
            assert error == {"code": -32600, "message": "remoteControl/pairing/status " + message}
        assert (await client.request("remoteControl/client/list", {"environmentId": "", "limit": 0}))["error"]["code"] == -32603
        for changes in ({"limit": True}, {"limit": -1}, {"limit": 1 << 32}, {"order": "newest"}, {"environmentId": None}):
            assert (await client.request("remoteControl/client/list", {"environmentId": "env", **changes}))["error"]["code"] == -32600
    handle = RecordingRemoteHandle()
    async with connected(service_factory(remote_control_handle=handle)) as client:
        for params in ({"environmentId": ""}, {"environmentId": "env", "limit": 0}, {"environmentId": "env", "limit": 101}):
            assert (await client.request("remoteControl/client/list", params))["error"]["code"] == -32600
        assert (await client.request("remoteControl/client/revoke", {"environmentId": "env", "clientId": ""}))["error"]["code"] == -32600
        handle.allowed_error = PermissionError(errno.EACCES, "disabled by requirements")
        for method, params in CANONICAL_CALLS[:7]:
            assert (await client.request(method, params))["error"]["code"] == -32600
        assert all(call[0] == "allowed" for call in handle.calls)


@pytest.mark.asyncio
@pytest.mark.parametrize("method, params, error_number, expected", [
    ("remoteControl/enable", {}, errno.ENOENT, -32600),
    ("remoteControl/status/read", ABSENT, errno.EIO, -32603),
    ("remoteControl/pairing/start", {}, errno.EINVAL, -32600),
    ("remoteControl/pairing/start", {}, errno.EACCES, -32603),
    ("remoteControl/client/list", {"environmentId": "env"}, errno.EAGAIN, -32600),
    ("remoteControl/client/list", {"environmentId": "env"}, errno.EIO, -32603),
    ("remoteControl/client/revoke", {"environmentId": "env", "clientId": "client"}, errno.ENOENT, -32600),
])
async def test_remote_operation_specific_io_mapping(service_factory, method, params, error_number, expected):
    handle = RecordingRemoteHandle()
    handle.operation_error = OSError(error_number, "owner failed")
    async with connected(service_factory(remote_control_handle=handle)) as client:
        assert (await client.request(method, params))["error"]["code"] == expected


@pytest.mark.asyncio
@pytest.mark.parametrize("reason, expected", [("unavailable", -32600), ("disabledByRequirements", -32600), ("authenticationChanged", -32603)])
async def test_ephemeral_enable_uses_typed_transport_error(service_factory, reason, expected):
    handle = RecordingRemoteHandle()
    handle.operation_error = RemoteControlEnableError(reason, "transport enable failed")
    async with connected(service_factory(remote_control_handle=handle)) as client:
        assert (await client.request("remoteControl/enable", {"ephemeral": True}))["error"]["code"] == expected


@pytest.mark.asyncio
@pytest.mark.parametrize("method", ["userVerification/status", "userVerification/enroll", "userVerification/delete", "userVerification/verify"])
async def test_all_native_operations_register_cancellable_tokens(service_factory, method):
    service = service_factory()
    started = asyncio.Event()

    async def worker(_params, session):
        token = session.user_verification_cancellation()
        assert token is not None
        started.set()
        await token.wait()
        return {}

    name = "handle_user_verification_" + method.rsplit("/", 1)[1]
    setattr(service, name, worker)
    async with connected(service) as client:
        await client.send(method, VERIFY if method.endswith("verify") else {}, request_id="native")
        await asyncio.wait_for(started.wait(), 5)
        assert (await client.request("userVerification/cancel", {"requestId": "native"}))["result"] == {}
        assert (await client.receive("native"))["error"]["data"] == {"type": "cancelled", "reason": "interrupted"}
        assert client.session._user_verification_requests == {}
