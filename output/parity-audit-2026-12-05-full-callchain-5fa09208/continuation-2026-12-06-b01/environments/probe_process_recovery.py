"""Isolated real-client probe. No network, child process, or user data access.

The only transport seam is open_transport. The fixture implements the peer in
memory; ExecutorClient, RpcConnection, ExecutorProcess and their recovery/close
code are imported unmodified. Run from the repository with .venv/bin/python -B.
"""
from __future__ import annotations

import asyncio
import base64
import json
import sys
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[4]
sys.path.insert(0, str(ROOT))

from backend.environments.client import ExecutorClient
from backend.environments.config import EnvironmentSpec
from backend.environments.process import ExecutorProcess
from backend.environments.transport import TransportCloseReceipt


class Peer:
    def __init__(self, drop_method: str | None):
        self.drop_method = drop_method
        self.transports = []
        self.wire = []
        self.write_ids = set()
        self.applied_stdin = bytearray()
        self.terminated = False

    async def open(self, _spec):
        transport = MemoryTransport(self, len(self.transports) + 1)
        self.transports.append(transport)
        return transport

    def read_result(self):
        return {"chunks": [], "nextSeq": 3 if self.terminated else 1,
                "exited": self.terminated, "exitCode": 0 if self.terminated else None,
                "closed": self.terminated, "failure": None, "sandboxDenied": False}


class MemoryTransport:
    def __init__(self, peer, generation):
        self.peer = peer
        self.generation = generation
        self.incoming = asyncio.Queue()

    async def send(self, text):
        request = json.loads(text)
        self.peer.wire.append({"generation": self.generation, **request})
        method = request.get("method")
        if "id" not in request:
            return
        if method == "initialize":
            expected = None if self.generation == 1 else "audit-session"
            assert request["params"]["resumeSessionId"] == expected
            result = {"sessionId": "audit-session"}
        elif method == "process/read":
            result = self.peer.read_result()
        elif method == "process/write":
            params = request["params"]
            if params["writeId"] not in self.peer.write_ids:
                self.peer.write_ids.add(params["writeId"])
                self.peer.applied_stdin.extend(base64.b64decode(params["chunk"]))
            result = {"status": "accepted"}
        elif method == "process/terminate":
            self.peer.terminated = True
            result = {"running": False}
        else:
            raise AssertionError(method)
        if self.generation == 1 and method == self.peer.drop_method:
            # Peer accepted the request, but its response is lost on disconnect.
            self.peer.drop_method = None
            await self.incoming.put(EOFError("fixture lost connection before reply"))
        else:
            await self.incoming.put(json.dumps({"id": request["id"], "result": result}))

    async def recv(self):
        item = await self.incoming.get()
        if isinstance(item, Exception):
            raise item
        return item

    async def close(self):
        return TransportCloseReceipt("memory-fixture")


async def case(operation, disconnect):
    peer = Peer(f"process/{operation}" if disconnect else None)
    client = ExecutorClient(EnvironmentSpec(id="audit", url="ws://127.0.0.1:1"))
    with patch("backend.environments.client.open_transport", peer.open):
        await client.get_connection()
        process = ExecutorProcess(client, "audit-process", None)
        process.accepted = True
        client.processes[process.process_id] = process
        async def invoke():
            if operation == "write":
                return await process.write(b"hello\n")
            result = await process.read(after_seq=0, max_bytes=65536, wait_ms=1000)
            return {"closed": result.closed, "failure": result.failure}
        try:
            result = {"value": await invoke()}
        except Exception as error:
            result = {"error_type": type(error).__name__, "message": str(error)}
        await client.get_connection()  # Wait for the real automatic recovery.
        before_second_call = list(peer.wire)
        session = client.session_id
        failure = str(process.failure) if process.failure else None
        manual_second = await invoke() if disconnect else None
        close_receipt = await process.aclose()
        await client.close()
    observed = {"operation": operation, "disconnect": disconnect, "first_result": result,
                "recovered_session": session, "process_failure_after_recovery": failure,
                "transport_count": len(peer.transports), "wire_before_manual_second_call": before_second_call,
                "manual_second_call_result": manual_second,
                "applied_stdin": peer.applied_stdin.decode(), "distinct_write_ids": len(peer.write_ids),
                "close_receipt": close_receipt}
    assert session == "audit-session" and failure is None
    assert close_receipt["closed"]
    if disconnect:
        assert result["error_type"] == "ExecutorDisconnected"
        assert len(peer.transports) == 2
        if operation == "write":
            writes = [item for item in before_second_call if item.get("method") == "process/write"]
            assert len(writes) == 1, writes
            assert peer.applied_stdin == b"hello\nhello\n"
        else:
            reads = [item for item in before_second_call if item.get("method") == "process/read"]
            assert len(reads) == 2 and reads[-1]["params"]["waitMs"] == 0
    else:
        assert "value" in result and len(peer.transports) == 1
    return observed


async def main():
    results = []
    for op in ("read", "write"):
        for disconnect in (False, True):
            results.append(await case(op, disconnect))
    return {"kind": "in-memory production-code probe", "network": False,
            "source_commit": "aff74ba2e368f13e2de5823f6d23dd53c7849e0a",
            "reference_execution": False, "all_observation_assertions_passed": True, "cases": results}


if __name__ == "__main__":
    print(json.dumps(asyncio.run(asyncio.wait_for(main(), 10)), ensure_ascii=False, indent=2))
