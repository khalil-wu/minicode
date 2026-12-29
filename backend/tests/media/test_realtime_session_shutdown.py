from __future__ import annotations

import asyncio

import pytest

from backend.realtime.protocol import Start
from backend.realtime.runtime import Delegation, RealtimeRuntime
from backend.realtime.transport import RealtimeConfig


def _make_runtime(*, version: str = "v2", delegate, active_changed):
    start = Start(
        threadId="thread-batch3",
        outputModality="audio",
        version=version,
        includeStartupContext=False,
        prompt="test",
    )
    config = RealtimeConfig("http://127.0.0.1:1/v1", {}, version=version)
    tracked: list[asyncio.Task] = []
    runtime = RealtimeRuntime(
        config,
        start,
        emit=lambda *_a, **_kw: asyncio.sleep(0),
        commit=lambda *_a, **_kw: asyncio.sleep(0),
        delegate=delegate,
        record_tail=lambda *_a, **_kw: None,
        track_admission=tracked.append,
        startup_context="",
        active_changed=active_changed,
    )
    return runtime, tracked


@pytest.mark.asyncio
async def test_realtime_aclose_cancels_inflight_and_skips_queued_delegate():
    entered = asyncio.Event()
    cancelled = asyncio.Event()
    delegate_calls: list[str] = []
    active_changes = 0

    async def delegate(prompt: str, delegation: Delegation):
        delegate_calls.append(prompt)
        if prompt == "first":
            entered.set()
            try:
                await asyncio.sleep(30)
            except asyncio.CancelledError:
                cancelled.set()
                raise
        return False

    def active_changed():
        nonlocal active_changes
        active_changes += 1

    runtime, tracked = _make_runtime(delegate=delegate, active_changed=active_changed)
    runtime.active = True
    runtime.task = asyncio.create_task(asyncio.sleep(30))
    first = Delegation("h1", "a1", "u1")
    second = Delegation("h2", "a2", "u2")
    runtime.delegations.extend([first, second])
    runtime._admit("first", first)
    await asyncio.wait_for(entered.wait(), timeout=5)
    runtime._admit("second", second)
    await asyncio.sleep(0)

    await runtime.aclose()

    assert cancelled.is_set()
    assert delegate_calls == ["first"]
    assert runtime.closing is True
    assert runtime.active is False
    assert active_changes == 1
    assert runtime.task.done() and runtime.task.cancelled()
    assert all(task.done() for task in tracked)
    assert not runtime.admissions


@pytest.mark.asyncio
async def test_realtime_admit_skips_acknowledge_steer_after_closing_during_delegate():
    entered = asyncio.Event()
    release = asyncio.Event()
    acks: list[str] = []

    async def delegate(prompt: str, delegation: Delegation):
        entered.set()
        await release.wait()
        return True

    async def ack(identity: str):
        acks.append(identity)

    runtime, tracked = _make_runtime(version="v2", delegate=delegate, active_changed=lambda: None)
    runtime.active = True
    runtime.connection.acknowledge_steer = ack
    existing = Delegation("h1", "a1", "u1", turn_id="t1")
    incoming = Delegation("h2", "a2", "u2", turn_id="t1")
    runtime.delegations.extend([existing, incoming])
    runtime.active_handoff_id = existing.identity

    runtime._admit("steer", incoming)
    await asyncio.wait_for(entered.wait(), timeout=5)
    runtime.closing = True
    release.set()
    await asyncio.gather(*tracked, return_exceptions=True)

    assert acks == []
    assert incoming.steered is False
    assert incoming.final_sent is False


@pytest.mark.asyncio
async def test_realtime_admit_skips_acknowledge_steer_after_closing_while_waiting_on_write_lock():
    entered = asyncio.Event()
    release = asyncio.Event()
    acks: list[str] = []

    async def delegate(prompt: str, delegation: Delegation):
        entered.set()
        return True

    async def ack(identity: str):
        acks.append(identity)

    runtime, tracked = _make_runtime(version="v2", delegate=delegate, active_changed=lambda: None)
    runtime.active = True
    runtime.connection.acknowledge_steer = ack
    existing = Delegation("h1", "a1", "u1", turn_id="t1")
    incoming = Delegation("h2", "a2", "u2", turn_id="t1")
    runtime.delegations.extend([existing, incoming])
    runtime.active_handoff_id = existing.identity

    await runtime.write_lock.acquire()
    try:
        runtime._admit("steer", incoming)
        await asyncio.wait_for(entered.wait(), timeout=5)
        await asyncio.sleep(0.01)
        runtime.closing = True
    finally:
        runtime.write_lock.release()
    await asyncio.gather(*tracked, return_exceptions=True)

    assert acks == []
    assert incoming.steered is False
    assert incoming.final_sent is False
