from __future__ import annotations

import asyncio
import base64
import errno
import json

import pytest
from websockets.asyncio.server import serve

from backend.environments import EnvironmentManager, ExecutorClosed, ExecutorDisconnected, ExecutorProtocolError, ExecutorRpcError
from backend.environments.client import _retryable
from backend.tests.support.environment_peer import configure


@pytest.mark.parametrize("error,expected", [
    (FileNotFoundError("missing launcher"), False), (PermissionError("denied launcher"), False),
    (ConnectionRefusedError(errno.ECONNREFUSED, "refused peer"), True),
    (TimeoutError("connection timed out"), True), (ExecutorProtocolError("malformed initialize"), False),
    (ExecutorRpcError(-32010, "session already attached"), True), (ExecutorRpcError(-32000, "rejected"), False),
])
def test_recovery_uses_source_error_types_instead_of_retrying_any_os_error(error, expected):
    assert _retryable(error) is expected


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["process", "file"])
async def test_websocket_multiplex_owner_replacement_and_cancelled_resource_cleanup(tmp_path, kind):
    requests = []
    start_seen, release_start, terminated = asyncio.Event(), asyncio.Event(), asyncio.Event()
    release_cleanup = asyncio.Event()
    connections = []

    async def peer(socket):
        connections.append(socket)
        tasks = []

        async def answer(message):
            requests.append(message)
            method, params = message["method"], message.get("params")
            if method == "initialize":
                result = {"sessionId": "ws-original-session", "environmentInfo": {"capabilities": {}}}
            elif method == "initialized":
                return
            elif method == "environment/info":
                result = {"providerId": "ws-peer"}
            elif method == "environment/status":
                result = {"status": "ready"}
            elif method in {"process/start", "fs/open"}:
                start_seen.set()
                await release_start.wait()
                result = {"processId": params["processId"], "sandboxType": "none"} if kind == "process" else {"handleId": params["handleId"]}
            elif method in {"process/terminate", "fs/close"}:
                terminated.set()
                await release_cleanup.wait()
                result = {"running": True} if kind == "process" else {}
            elif method == "process/read":
                result = {"chunks": [], "nextSeq": 3, "exited": True, "exitCode": -1, "closed": True, "failure": None}
            else:
                await socket.send(json.dumps({"id": message["id"], "error": {"code": -32004, "message": "missing"}}))
                return
            await socket.send(json.dumps({"id": message["id"], "result": result}))

        async for raw in socket:
            tasks.append(asyncio.create_task(answer(json.loads(raw))))
        await asyncio.gather(*tasks)

    async with serve(peer, "127.0.0.1", 0) as server:
        url = f"ws://127.0.0.1:{server.sockets[0].getsockname()[1]}"
        configure(tmp_path, [{"id": "test", "url": url, "auth_bearer_token": "owned-fixture-token"}])
        manager = EnvironmentManager(tmp_path)
        environment = manager.get_environment("test")
        await environment.info()
        assert (await environment.status())["status"] == "ready"
        start = asyncio.create_task(environment.process.start(["ignored"], "file:///remote/path", sandbox=None)
            if kind == "process" else environment.filesystem.open("file:///remote/path", sandbox=None))
        await asyncio.wait_for(start_seen.wait(), 5)
        assert (await environment.info())["providerId"] == "ws-peer"  # start reply remains pending
        start.cancel()
        with pytest.raises(asyncio.CancelledError):
            await start
        replacement = manager.upsert({"id": "test", "url": url})
        await replacement.info()
        assert environment is not replacement and environment.client is not replacement.client
        release_start.set()
        await asyncio.wait_for(terminated.wait(), 5)
        close = asyncio.create_task(manager.close())
        async with asyncio.timeout(5):
            while not environment.client.closed:
                await asyncio.sleep(0)
        release_cleanup.set()
        await asyncio.wait_for(close, 5)
        assert not environment.client.processes and not environment.client.files
        assert all("jsonrpc" not in message for message in requests)
        assert len([request for request in requests if request["method"] == ("process/start" if kind == "process" else "fs/open")]) == 1
        assert await manager.close() == close.result()


@pytest.mark.asyncio
async def test_ws_resumes_same_session_recovers_ordered_events_and_never_replays_mutations(tmp_path):
    requests, headers = [], []
    process_id = None
    connected = 0

    async def peer(socket):
        nonlocal process_id, connected
        connected += 1
        number = connected
        headers.append(socket.request.headers.get("Authorization"))
        async for raw in socket:
            message = json.loads(raw)
            requests.append(message)
            method, params = message["method"], message.get("params")
            if method == "initialized":
                continue
            if method == "initialize":
                assert params["resumeSessionId"] == (None if number == 1 else "same-session")
                result = {"sessionId": "same-session", "environmentInfo": {"capabilities": {}}}
            elif method == "environment/info":
                result = {"providerId": "recovery-peer"}
            elif method == "process/start":
                process_id = params["processId"]
                result = {"processId": process_id, "sandboxType": "none"}
            elif method == "fs/writeFile":
                assert params["path"] == "file:///remote/unchanged%20path.txt" and params["sandbox"] == {"policy": "original"}
                await socket.close()
                continue
            elif method == "process/read":
                result = {"chunks": [{"seq": 1, "stream": "stdout", "chunk": base64.b64encode(b"a").decode()},
                                     {"seq": 2, "stream": "stderr", "chunk": base64.b64encode(b"b").decode()},
                                     {"seq": 4, "stream": "stdout", "chunk": base64.b64encode(b"tail").decode()}],
                          "nextSeq": 6, "exited": True, "exitCode": 0, "closed": True, "failure": None}
            else:
                result = {"status": "ready"}
            await socket.send(json.dumps({"id": message["id"], "result": result}))
            if method == "process/start":
                for seq, stream, chunk in ((2, "stderr", b"b"), (1, "stdout", b"a")):
                    await socket.send(json.dumps({"method": "process/output", "params": {
                        "processId": process_id, "seq": seq, "stream": stream, "chunk": base64.b64encode(chunk).decode()}}))

    async with serve(peer, "127.0.0.1", 0) as server:
        url = f"ws://127.0.0.1:{server.sockets[0].getsockname()[1]}"
        configure(tmp_path, [{"id": "test", "url": url, "auth_bearer_token": "same-fixture-token"}])
        manager = EnvironmentManager(tmp_path)
        environment = manager.get_environment("test")
        process = await environment.process.start(["peer-process"], "file:///remote", sandbox=None)
        with pytest.raises(ExecutorDisconnected):
            await environment.filesystem.write_file("file:///remote/unchanged%20path.txt", b"once", sandbox={"policy": "original"})
        await asyncio.wait_for(environment.info(), 5)
        events = []
        async with asyncio.timeout(5):
            while True:
                event = await process.next_event()
                events.append(event)
                if event["method"] == "process/closed":
                    break
        assert [event["seq"] for event in events] == [1, 2, 3, 4, 5]
        assert events[2]["method"] == "process/exited" and events[3]["chunk"] == b"tail"
        assert headers == ["Bearer same-fixture-token", "Bearer same-fixture-token"]
        assert sum(request["method"] == "process/start" for request in requests) == 1
        assert sum(request["method"] == "fs/writeFile" for request in requests) == 1
        await manager.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["process", "file"])
async def test_host_close_releases_unconfirmed_start_or_open_on_original_connection(tmp_path, kind):
    admitted, cleaned = asyncio.Event(), asyncio.Event()
    starts, cleanups, reads = [], [], []

    async def peer(socket):
        async for raw in socket:
            message = json.loads(raw)
            method, params = message["method"], message.get("params")
            if method == "initialized":
                continue
            if method == "initialize":
                result = {"sessionId": "closing-session", "environmentInfo": {"capabilities": {}}}
            elif method in {"process/start", "fs/open"}:
                starts.append(params)
                admitted.set()
                continue  # the ordinary response is deliberately never sent
            elif method in {"process/terminate", "fs/close"}:
                cleanups.append(params)
                cleaned.set()
                result = {"running": False} if kind == "process" else {}
            elif method == "process/read":
                reads.append(params)
                result = {"chunks": [], "nextSeq": 3, "exited": True, "exitCode": -1, "closed": True, "failure": None}
            else:
                result = {"providerId": "closing-peer"}
            await socket.send(json.dumps({"id": message["id"], "result": result}))

    async with serve(peer, "127.0.0.1", 0) as server:
        url = f"ws://127.0.0.1:{server.sockets[0].getsockname()[1]}"
        configure(tmp_path, [{"id": "test", "url": url}])
        manager = EnvironmentManager(tmp_path)
        environment = manager.get_environment("test")
        operation = asyncio.create_task(environment.process.start(["peer"], "file:///remote", sandbox=None)
            if kind == "process" else environment.filesystem.open("file:///remote/file", sandbox=None))
        await asyncio.wait_for(admitted.wait(), 5)
        await asyncio.wait_for(manager.close(), 5)
        with pytest.raises(ExecutorClosed):
            await operation
        assert cleaned.is_set()
        key = "processId" if kind == "process" else "handleId"
        assert len(starts) == 1 and cleanups == [{key: starts[0][key]}]
        if kind == "process":
            assert reads and all(read["processId"] == starts[0]["processId"] for read in reads)
        assert not environment.client.connection.pending
