"""Manual compaction belongs to the agent that owns the native history."""
from __future__ import annotations

import asyncio
from contextlib import suppress

from .acp_runtime import NativeCompactionUnavailable, run_acp
from .codex_pool import acquire_codex_session
from .codex_runtime import codex_thread_params
from .transport import AgentProtocolError


_COMPACTION_TIMEOUT_SECONDS = 300


async def compact_official_session(spec, *, session_id, model, on_started=None):
    if not isinstance(session_id, str) or not session_id.strip():
        raise NativeCompactionUnavailable("No native session to compact")
    provider = spec.get("provider")
    protocol = spec.get("protocol", "codex" if provider == "codex" else "acp")
    if provider == "codex" and protocol == "codex":
        async with asyncio.timeout(_COMPACTION_TIMEOUT_SECONDS):
            return await _compact_codex(spec, session_id, model, on_started)
    if provider != "antigravity" or protocol != "acp":
        raise NativeCompactionUnavailable("This provider has no native compaction command")

    async def ignore_event(_event):
        # Command output is not a new conversation turn or a reusable summary.
        pass

    async def reject_operation(*_args):
        raise AgentProtocolError("Compaction cannot create a session or authorize a tool")

    async with asyncio.timeout(_COMPACTION_TIMEOUT_SECONDS):
        return await run_acp(spec, prompt="", model=model, session_id=session_id,
                             emit=ignore_event, approve=reject_operation, save_session=reject_operation,
                             compact=True, on_compaction_started=on_started)


async def _interrupt_compaction(lease, session_id, turn_id):
    # A cancelled request may already have a turn/started queued before its
    # acknowledgement. Never interrupt an uncorrelated turn on a shared daemon.
    while not turn_id and not lease.notifications.empty():
        message = lease.notifications.get_nowait()
        data = message.get("params") or {}
        if message.get("method") == "turn/started" and data.get("threadId") == session_id:
            turn_id = (data.get("turn") or {}).get("id")
    if turn_id:
        with suppress(Exception, asyncio.CancelledError):
            async with asyncio.timeout(3):
                await lease.client.request("turn/interrupt", {
                    "threadId": session_id, "turnId": turn_id}, timeout=3)
            return
    # The pool drops only this lease if another subscriber is active.
    with suppress(Exception, asyncio.CancelledError):
        await lease.invalidate(force=False)


async def _compact_codex(spec, session_id, model, on_started):
    # Desktop 49173 app-server-host-816-2264cb0fd84206d7.js only submits
    # threadId to the connection that already owns the history subscription.
    async with acquire_codex_session(spec) as lease:
        client = lease.client
        resumed = await client.request("thread/resume", {
            **codex_thread_params(spec, model), "threadId": session_id})
        if (resumed.get("thread") or {}).get("id") != session_id:
            raise AgentProtocolError("Codex resumed a different thread")
        # Discard turn notifications predating this command. A pooled lease
        # receives the daemon's events for other subscribers too.
        while not lease.notifications.empty():
            previous = lease.notifications.get_nowait()
            if previous.get("method") == "_transport/closed":
                await lease.invalidate(force=True)
                raise AgentProtocolError("Codex exited before compaction")
        turn_id = None
        compacted = False
        if on_started is not None:
            await on_started()
        try:
            # The empty acknowledgement is not a completion signal.
            await client.request("thread/compact/start", {"threadId": session_id})
            while True:
                message = await lease.notifications.get()
                method, data = message.get("method"), message.get("params") or {}
                if method == "_transport/closed":
                    await lease.invalidate(force=True)
                    raise AgentProtocolError("Codex exited during compaction")
                if "id" in message:
                    # Unbound subscribers can receive another thread's request
                    # while turn/start is in flight. Leave its reply to its owner.
                    if data.get("threadId", session_id) != session_id or data.get("turnId", turn_id) != turn_id:
                        continue
                    if lease.pooled and not data.get("threadId") and not data.get("turnId") and lease.active_turn_count() > 1:
                        continue
                    await client.respond(message["id"], error={"code": -32601, "message": "Unsupported client request"})
                    continue
                if data.get("threadId") != session_id:
                    continue
                turn = data.get("turn") or {}
                if method == "turn/started" and not turn_id and turn.get("id"):
                    turn_id = turn["id"]
                    lease.bind_turn(session_id, turn_id)
                    continue
                if not turn_id or (data.get("turnId") or turn.get("id")) != turn_id:
                    continue
                if method == "item/completed" and (data.get("item") or {}).get("type") == "contextCompaction":
                    compacted = True
                elif method == "error" and not data.get("willRetry"):
                    raise AgentProtocolError("Codex could not compact the thread")
                elif method == "turn/completed":
                    if turn.get("status") != "completed" or not compacted:
                        raise AgentProtocolError("Codex did not complete context compaction")
                    return {"status": "completed", "usage": {}}
        except (asyncio.CancelledError, TimeoutError):
            await _interrupt_compaction(lease, session_id, turn_id)
            raise
