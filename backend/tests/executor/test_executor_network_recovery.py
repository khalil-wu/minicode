"""Original executor decisions survive cleanup handoff and cold reconciliation."""
from __future__ import annotations

import asyncio
import base64
from contextlib import asynccontextmanager
import errno
import json

import pytest

from backend.environments.config import EnvironmentSpec
from backend.environments.errors import ExecutorClosed, ExecutorDisconnected, ExecutorProtocolError, ExecutorRpcError
from backend.environments.manager import Environment
from backend.environments.transport import TransportCloseReceipt
from backend.terminal import task_persistence
from backend.terminal.manager import BackgroundCommandManager
from backend.tests.network.test_network_runner_cleanup_and_error_delivery import owner_fixture


@pytest.mark.asyncio
async def test_original_network_audit_survives_foreground_handoff_and_cold_remote_receipt(tmp_path, monkeypatch):
    monkeypatch.setenv("MINICODE_STATE_ROOT", str(tmp_path))
    owner = owner_fixture(read_failure=True)
    owner.client.session_id = "original-session"
    audit = {"decision": "deny", "reason": "not_allowed", "host": "original.example"}
    owner.handle.network_audit.append(audit)
    with pytest.raises(ExecutorProtocolError, match="original executor reader failed") as caught:
        await owner.runner.run("original", cwd="file:///original", argv=["original"])
    manager = BackgroundCommandManager(session_id="network-recovery")
    command = await manager.retain_foreground_cleanup(runner=owner.runner, command="original",
        cwd="file:///original", conversation_id="original-conversation", task_id="original-task",
        parent_run_id="original-turn", reason=caught.value.cleanup_reason)
    expected = [{"source": "executor", "payload": audit}]
    try:
        assert command.to_dict()["network_policy_decisions"] == expected
        persisted = task_persistence.load_task("network-recovery", command.command_id)
        assert persisted.network_audit == expected
        assert persisted.executor_process_id == "original-process"
        assert persisted.executor_session_id == "original-session"
        monkeypatch.setattr(task_persistence, "process_identity_matches", lambda *_: False)
        recovered, = task_persistence.cleanup_orphaned_tasks("network-recovery")
        assert recovered.cleanup_pending and recovered.network_audit == expected
        assert recovered.environment_id == "original-environment"
        # Releasing the original proxy can append its last real decisions.
        final = {"decision": "deny", "reason": "not_allowed", "host": "final.example"}
        owner.network_lease.aclose.side_effect = lambda: owner.network_lease.network_audit.append(final)
        owner.peer.available = True
        assert await manager.cancel(command.command_id, conversation_id="original-conversation")
        assert not command.cleanup_pending
        assert command.network_audit == [*expected, {"source": "controller", "payload": final}]
        assert task_persistence.load_task("network-recovery", command.command_id) is None
    finally:
        owner.peer.available = True
        await manager.shutdown()


@pytest.mark.parametrize("reconcile", [False, True])
def test_local_executor_reconciliation_keeps_environment_and_original_network_evidence(tmp_path, monkeypatch, reconcile):
    audit = [{"source": "controller", "payload": {"decision": "deny", "host": "original.example"}}]
    task_persistence.save_task(session_id="local-network-recovery", task_id="original-task",
        command="original", description="original", cwd=tmp_path.as_uri(), pid=None,
        started_at=1, timeout_ms=0, base_dir=tmp_path, owner_pid=987654321, owner_start_time=1,
        conversation_id="original-conversation", owner_task_id="original-agent", parent_run_id="original-turn",
        environment_id="selected-local", executor_process_id="original-process", network_audit=audit)
    monkeypatch.setattr(task_persistence, "process_identity_matches", lambda *_: False)
    if reconcile:
        report = task_persistence.reconcile_owned_tasks("local-network-recovery", owner_task_ids={"original-agent"}, base_dir=tmp_path)
        assert report.completed
    else:
        recovered, = task_persistence.cleanup_orphaned_tasks("local-network-recovery", tmp_path)
        assert not recovered.cleanup_pending
    restored = task_persistence.load_task("local-network-recovery", "original-task", tmp_path)
    assert restored.environment_id == "selected-local"
    assert restored.executor_process_id == "original-process"
    assert restored.network_audit == audit


class RecoveryPeer:
    """A session peer behind the production RpcConnection and ProcessBackend."""

    def __init__(self, operation, drops=0, *, paused=False, terminal=None, rejection=False, notify_output=False):
        self.operation = operation
        self.drops = drops
        self.paused = paused
        self.terminal = terminal
        self.rejection = rejection
        self.notify_output = notify_output
        self.transports = []
        self.open_attempts = 0
        self.wire = []
        self.output = [b"output from the original process\n"]
        self.write_ids = set()
        self.stdin = bytearray()
        self.terminated = False
        self.replay_entered = asyncio.Event()
        self.release_replay = asyncio.Event()
        if not paused:
            self.release_replay.set()

    async def open(self, _spec):
        self.open_attempts += 1
        if self.transports and self.terminal == "unavailable":
            raise ConnectionRefusedError(errno.ECONNREFUSED, "original session unavailable")
        transport = RecoveryTransport(self, len(self.transports) + 1)
        self.transports.append(transport)
        return transport

    def read_result(self, params):
        chunks = [{"seq": seq, "stream": "stdout", "chunk": base64.b64encode(chunk).decode()}
                  for seq, chunk in enumerate(self.output, 1) if seq > (params["afterSeq"] or 0)]
        return {"chunks": chunks,
                "nextSeq": len(self.output) + (3 if self.terminated else 1), "exited": self.terminated,
                "exitCode": 0 if self.terminated else None, "closed": self.terminated,
                "failure": None, "sandboxDenied": False}

    def calls(self, method):
        return [request for request in self.wire if request.get("method") == method]


class RecoveryTransport:
    def __init__(self, peer, generation):
        self.peer = peer
        self.generation = generation
        self.incoming = asyncio.Queue()

    async def send(self, text):
        request = json.loads(text)
        peer = self.peer
        peer.wire.append({"generation": self.generation, **request})
        if "id" not in request:
            return
        method, params = request["method"], request["params"]
        if method == "initialize":
            assert params["resumeSessionId"] == (None if self.generation == 1 else "original-session")
            result = {"sessionId": "another-session" if self.generation > 1 and peer.terminal == "session" else "original-session"}
        elif method == "process/start":
            result = {"processId": params["processId"], "sandboxType": None}
        elif method == "process/read":
            if self.generation > 1 and params["waitMs"] == 0:
                peer.replay_entered.set()
                await peer.release_replay.wait()
                if peer.terminal in ("closed", "conflict", "gap"):
                    peer.terminated = True
            result = peer.read_result(params)
            if self.generation > 1 and peer.terminal == "process":
                result.update(chunks=[], nextSeq=1, exited=True, closed=True, failure="original process failed")
            elif self.generation > 1 and peer.terminal in ("conflict", "gap"):
                result["nextSeq"] = len(peer.output) + (1 if peer.terminal == "conflict" else 4)
        elif method == "process/write":
            if params["writeId"] not in peer.write_ids:
                peer.write_ids.add(params["writeId"])
                peer.stdin.extend(base64.b64decode(params["chunk"]))
            result = {"status": "accepted"}
        elif method == "process/terminate":
            peer.terminated = True
            result = {"running": False}
        else:
            raise AssertionError(method)
        is_operation = method == f"process/{peer.operation}" and not (method == "process/read" and params["waitMs"] == 0)
        if is_operation and peer.rejection:
            await self.incoming.put(json.dumps({"id": request["id"], "error": {
                "code": -32004, "message": "original process rejected the operation", "data": None}}))
        elif is_operation and peer.drops:
            peer.drops -= 1
            if peer.notify_output:
                for seq, chunk in enumerate(peer.output, 1):
                    await self.incoming.put(json.dumps({"method": "process/output", "params": {
                        "processId": "original-process", "seq": seq, "stream": "stdout",
                        "chunk": base64.b64encode(chunk).decode()}}))
            await self.incoming.put(EOFError("original response was lost"))
        else:
            await self.incoming.put(json.dumps({"id": request["id"], "result": result}))

    async def recv(self):
        item = await self.incoming.get()
        if isinstance(item, Exception):
            raise item
        return item

    async def close(self):
        return TransportCloseReceipt("memory-process-recovery")


@asynccontextmanager
async def original_process(monkeypatch, peer):
    monkeypatch.setattr("backend.environments.client.open_transport", peer.open)
    environment = Environment(EnvironmentSpec(id="original", url="ws://127.0.0.1:1"), client_name="process-recovery")
    process = await environment.process.start(["original-command"], "file:///original", sandbox=None,
                                               process_id="original-process", pipe_stdin=True)
    try:
        yield environment.client, process
    finally:
        peer.release_replay.set()
        peer.rejection = False
        await environment.close()


async def process_operation(process, operation, write_id=None):
    if operation == "write":
        return await process.write(b"original stdin\n", write_id=write_id)
    return await process.read(after_seq=0, max_bytes=512, wait_ms=1234)


@pytest.mark.asyncio
@pytest.mark.parametrize("operation,write_id", [("read", None), ("write", None), ("write", "caller-write")])
@pytest.mark.parametrize("drops", [0, 1, 2])
async def test_original_process_io_continues_after_same_session_recovery(monkeypatch, operation, write_id, drops):
    peer = RecoveryPeer(operation, drops)
    async with original_process(monkeypatch, peer) as (client, process):
        result = await asyncio.wait_for(process_operation(process, operation, write_id), 2)
        assert client.session_id == "original-session" and process.failure is None
        assert len(peer.transports) == drops + 1
        assert len(peer.calls("process/start")) == 1
        if operation == "read":
            assert b"".join(chunk.chunk for chunk in result.chunks) == b"output from the original process\n"
            reads = [request for request in peer.calls("process/read") if request["params"]["waitMs"] != 0]
            assert len(reads) == drops + 1
            assert all(request["params"] == {"processId": "original-process", "afterSeq": 0,
                       "maxBytes": 512, "waitMs": 1234} for request in reads)
        else:
            assert result == "accepted"
            writes = peer.calls("process/write")
            assert len(writes) == drops + 1
            assert len({request["params"]["writeId"] for request in writes}) == 1
            assert all(request["params"] == writes[0]["params"] for request in writes)
            if write_id is not None:
                assert writes[0]["params"]["writeId"] == write_id
            assert peer.stdin == b"original stdin\n"


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["read", "write"])
@pytest.mark.parametrize("stop", ["cancel", "close"])
async def test_process_io_stops_when_cancelled_or_owner_closed_during_recovery(monkeypatch, operation, stop):
    peer = RecoveryPeer(operation, 1, paused=True)
    async with original_process(monkeypatch, peer) as (client, process):
        pending = asyncio.create_task(process_operation(process, operation))
        await asyncio.wait_for(peer.replay_entered.wait(), 2)
        recovery = client.recovery_task
        if stop == "cancel":
            pending.cancel("original process operation cancelled")
            with pytest.raises(asyncio.CancelledError):
                await pending
            assert not recovery.cancelled()
            peer.release_replay.set()
            await asyncio.wait_for(client.get_connection(), 2)
        else:
            await asyncio.wait_for(client.close(), 2)
            with pytest.raises((asyncio.CancelledError, ExecutorClosed)):
                await pending
        calls = [request for request in peer.calls(f"process/{operation}")
                 if operation != "read" or request["params"]["waitMs"] == 1234]
        assert len(calls) == 1
        assert len(peer.calls("process/start")) == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["read", "write"])
@pytest.mark.parametrize("terminal", ["session", "process", "closed"])
async def test_process_io_keeps_original_terminal_receipt_and_never_uses_another_session(monkeypatch, operation, terminal):
    peer = RecoveryPeer(operation, 1, terminal=terminal)
    async with original_process(monkeypatch, peer) as (client, process):
        if operation == "read":
            result = await asyncio.wait_for(process_operation(process, operation), 2)
            assert result.closed
            if terminal == "closed":
                assert result.exited and result.exit_code == 0 and result.failure is None
                assert b"".join(chunk.chunk for chunk in result.chunks) == b"output from the original process\n"
            else:
                expected_failure = "original process failed" if terminal == "process" else "unexpected session"
                assert expected_failure in result.failure
        else:
            with pytest.raises(ExecutorClosed if terminal == "closed" else ExecutorProtocolError):
                await asyncio.wait_for(process_operation(process, operation), 2)
        assert len(peer.transports) == 2
        assert client.session_id == "original-session"
        calls = [request for request in peer.calls(f"process/{operation}")
                 if operation != "read" or request["params"]["waitMs"] == 1234]
        assert len(calls) == 1
        assert len(peer.calls("process/start")) == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("notify_output", [False, True])
@pytest.mark.parametrize("after_seq,max_bytes,expected,next_seq", [
    (0, None, b"firstsecond", 5), (0, 5, b"first", 2), (1, 5, b"second", 3), (2, 5, b"", 5),
])
async def test_recovered_terminal_read_preserves_original_cursor_and_output_page(monkeypatch, after_seq, max_bytes, expected, next_seq, notify_output):
    peer = RecoveryPeer("read", 1, terminal="closed", notify_output=notify_output)
    peer.output = [b"first", b"second"]
    async with original_process(monkeypatch, peer) as (_client, process):
        result = await process.read(after_seq=after_seq, max_bytes=max_bytes, wait_ms=1234)
        assert result.closed and result.exited and result.exit_code == 0 and result.failure is None
        assert b"".join(chunk.chunk for chunk in result.chunks) == expected
        assert result.next_seq == next_seq
        reads = peer.calls("process/read")
        assert len(reads) == 2 + int(notify_output and after_seq > 0)
        assert all(request["generation"] == 2 for request in reads[1:])
        if len(reads) == 3:
            assert reads[-1]["params"] == {"processId": "original-process", "afterSeq": 0,
                                           "maxBytes": None, "waitMs": 0}
        assert peer.calls("process/read")[0]["params"] == {"processId": "original-process",
            "afterSeq": after_seq, "maxBytes": max_bytes, "waitMs": 1234}


@pytest.mark.asyncio
@pytest.mark.parametrize("after_seq,expected", [(0, b"firstsecond"), (1, b"second")])
async def test_read_joining_started_recovery_keeps_earlier_original_output(monkeypatch, after_seq, expected):
    peer = RecoveryPeer("write", 1, paused=True, terminal="closed", notify_output=True)
    peer.output = [b"first", b"second"]
    async with original_process(monkeypatch, peer) as (_client, process):
        write = asyncio.create_task(process.write(b"original stdin\n"))
        await asyncio.wait_for(peer.replay_entered.wait(), 2)
        read = asyncio.create_task(process.read(after_seq=after_seq, max_bytes=None, wait_ms=1234))
        peer.release_replay.set()
        with pytest.raises(ExecutorClosed):
            await write
        result = await read
        assert result.closed and result.failure is None
        assert b"".join(chunk.chunk for chunk in result.chunks) == expected
        replay_reads = peer.calls("process/read")
        assert [request["params"]["afterSeq"] for request in replay_reads] == [2, 0]
        assert all(request["generation"] == 2 for request in replay_reads)
        later = await process.read(after_seq=0)
        assert b"".join(chunk.chunk for chunk in later.chunks) == b"firstsecond"
        assert len(peer.calls("process/read")) == 2


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["read", "write"])
@pytest.mark.parametrize("terminal,error", [("conflict", "process close sequence conflicts"),
                                           ("gap", "process event recovery has a sequence gap")])
async def test_process_io_does_not_accept_an_invalid_recovered_terminal_receipt(monkeypatch, operation, terminal, error):
    peer = RecoveryPeer(operation, 1, terminal=terminal)
    async with original_process(monkeypatch, peer) as (_client, process):
        if operation == "read":
            result = await process_operation(process, operation)
            assert result.closed and error in result.failure
        else:
            with pytest.raises(ExecutorProtocolError, match=error):
                await process_operation(process, operation)
        assert isinstance(process.failure, ExecutorProtocolError)
        calls = [request for request in peer.calls(f"process/{operation}")
                 if operation != "read" or request["params"]["waitMs"] == 1234]
        assert len(calls) == 1
        assert len(peer.calls("process/start")) == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["read", "write"])
async def test_process_io_stops_at_original_session_recovery_deadline_without_fresh_initialize(monkeypatch, operation):
    monkeypatch.setattr("backend.environments.client.SESSION_RECOVERY_TIMEOUT", 0.1)
    monkeypatch.setattr("backend.environments.client.SESSION_RECOVERY_RETRY_INTERVAL", 0.005)
    peer = RecoveryPeer(operation, 1, terminal="unavailable")
    async with original_process(monkeypatch, peer) as (client, process):
        if operation == "read":
            result = await asyncio.wait_for(process_operation(process, operation), 2)
            assert result.closed and "session recovery timed out" in result.failure
        else:
            with pytest.raises(TimeoutError, match="session recovery timed out"):
                await asyncio.wait_for(process_operation(process, operation), 2)
        assert process.failure is client.failure
        assert peer.open_attempts > 1
        assert len(peer.transports) == 1 and len(peer.calls("initialize")) == 1
        assert client.session_id == "original-session"
        assert len(peer.calls(f"process/{operation}")) == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["read", "write"])
async def test_process_io_does_not_retry_explicit_rpc_rejection(monkeypatch, operation):
    peer = RecoveryPeer(operation, rejection=True)
    async with original_process(monkeypatch, peer) as (_client, process):
        with pytest.raises(ExecutorRpcError, match="original process rejected"):
            await process_operation(process, operation)
        assert len(peer.transports) == 1
        assert len(peer.calls(f"process/{operation}")) == 1


@pytest.mark.asyncio
async def test_process_start_lost_reply_is_not_replayed_during_original_session_cleanup(monkeypatch):
    peer = RecoveryPeer("start", 1)
    monkeypatch.setattr("backend.environments.client.open_transport", peer.open)
    environment = Environment(EnvironmentSpec(id="original", url="ws://127.0.0.1:1"), client_name="process-recovery")
    try:
        with pytest.raises(ExecutorDisconnected, match="original response was lost"):
            await environment.process.start(["original-command"], "file:///original", sandbox=None,
                                               process_id="original-process")
        await asyncio.wait_for(environment.client.get_connection(), 2)
        while environment.client.cleanup_tasks:
            await asyncio.gather(*tuple(environment.client.cleanup_tasks))
        assert len(peer.calls("process/start")) == 1
        assert peer.calls("process/terminate")[-1]["generation"] == 2
        assert peer.calls("process/terminate")[-1]["params"] == {"processId": "original-process"}
    finally:
        await environment.close()
