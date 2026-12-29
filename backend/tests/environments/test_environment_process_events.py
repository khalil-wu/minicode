from __future__ import annotations

from types import SimpleNamespace

import pytest

from backend.environments import ExecutorEventsLagged, ExecutorProtocolError
from backend.environments.process import ExecutorProcess, ProcessRead


@pytest.mark.asyncio
async def test_source_bounded_event_receivers_report_lag_and_reorder_buffer_can_close_its_gap():
    process = ExecutorProcess(SimpleNamespace(), "logical-id", None)
    receiver = process.subscribe_events()
    for seq in range(2, 258):
        process.publish("process/output", {"seq": seq, "stream": "stdout", "chunk": "eA==", "processId": "logical-id"})
    process.publish("process/output", {"seq": 1, "stream": "stdout", "chunk": "eA==", "processId": "logical-id"})
    assert process.last_seq == 257 and len(process.events.history) == 256
    with pytest.raises(ExecutorEventsLagged) as error:
        await receiver.recv()
    assert error.value.lost == 1
    assert (await receiver.recv())["seq"] == 2
    overflow = ExecutorProcess(SimpleNamespace(), "overflow", None)
    with pytest.raises(ExecutorProtocolError, match="reorder buffer"):
        for seq in range(2, 259):
            overflow.publish("process/closed", {"processId": "overflow", "seq": seq})


def test_huge_recovery_gap_and_invalid_bytechunk_are_real_protocol_errors():
    process = ExecutorProcess(SimpleNamespace(), "logical-id", None)
    with pytest.raises(ExecutorProtocolError, match="sequence gap"):
        process._recover_response(ProcessRead((), 2**63, True, 0, True, None))
    with pytest.raises(ExecutorProtocolError, match="base64 chunk"):
        ProcessRead.from_wire({"chunks": [{"seq": 1, "stream": "stdout", "chunk": "not base64"}],
                               "nextSeq": 2, "exited": False, "exitCode": None, "closed": False, "failure": None})
