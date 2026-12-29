from __future__ import annotations

import asyncio
import json
from typing import Any

import pytest
from websockets.asyncio.server import serve
from websockets.exceptions import ConnectionClosed

from backend.agent.first_byte_waiter import wait_for_provider_event
from backend.config import LLMSettings
from backend.llm.base import LLMMessage, StreamEventType
from backend.llm.openai_adapter import OpenAIAdapter
from backend.tests.support.responses_events import completed_response_event


async def _collect_events(
    adapter: OpenAIAdapter,
    messages: list[LLMMessage],
    *,
    metadata: dict[str, Any],
) -> list[Any]:
    return [event async for event in adapter.stream_chat(messages, metadata=metadata)]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("order", "expected_idle", "expected_connections"),
    [
        ("accepted_first", 1, 1),
        ("completed_first", 1, 1),
        ("wrong_ack", 0, 2),
        ("missing_ack_id", 0, 2),
        ("failed", 0, 2),
        ("completed_then_failed", 0, 2),
    ],
)
async def test_llm01_real_loopback_ws_cancel_drain_and_response_id_validation(
    order: str,
    expected_idle: int,
    expected_connections: int,
) -> None:
    requests: list[dict[str, Any]] = []
    connections: list[Any] = []
    second_seen = asyncio.Event()
    pending_reads: set[asyncio.Task[Any]] = set()
    cancel_event = asyncio.Event()
    cancelled = False

    async def handler(socket: Any) -> None:
        connections.append(socket)
        try:
            async for raw in socket:
                request = json.loads(raw)
                requests.append(request)
                if request["type"] == "response.interrupt":
                    old_done = completed_response_event("old-response", "STALE_OLD_ANSWER", 11)
                    if order == "accepted_first":
                        sequence = [
                            {"type": "response.interrupt.accepted", "response_id": "old-response"},
                            old_done,
                        ]
                    elif order == "completed_first":
                        sequence = [
                            old_done,
                            {"type": "response.interrupt.accepted", "response_id": "old-response"},
                        ]
                    elif order == "wrong_ack":
                        sequence = [
                            {"type": "response.interrupt.accepted", "response_id": "wrong-response"},
                            old_done,
                        ]
                    elif order == "missing_ack_id":
                        sequence = [
                            {"type": "response.interrupt.accepted"},
                            old_done,
                        ]
                    elif order == "failed":
                        sequence = [
                            {"type": "response.interrupt.failed", "response_id": "old-response"},
                        ]
                    else:  # completed_then_failed
                        sequence = [
                            old_done,
                            {"type": "response.interrupt.failed", "response_id": "old-response"},
                        ]
                    for event in sequence:
                        await socket.send(json.dumps(event))
                elif sum(row["type"] == "response.create" for row in requests) == 1:
                    await socket.send(
                        json.dumps({"type": "response.created", "response": {"id": "old-response"}})
                    )
                    await socket.send(
                        json.dumps(
                            {
                                "type": "response.output_text.delta",
                                "item_id": "msg-old",
                                "output_index": 0,
                                "content_index": 0,
                                "delta": "partial",
                            }
                        )
                    )
                else:
                    second_seen.set()
                    await socket.send(
                        json.dumps({"type": "response.created", "response": {"id": "fresh-response"}})
                    )
                    await socket.send(json.dumps(completed_response_event("fresh-response", "FRESH_ANSWER", 22)))
        except ConnectionClosed:
            pass

    async with serve(handler, "127.0.0.1", 0, close_timeout=1) as server:
        port = server.sockets[0].getsockname()[1]
        adapter = OpenAIAdapter(
            LLMSettings(
                api_key="fixture",
                provider="openai",
                model="fixture-model",
                base_url=f"http://127.0.0.1:{port}/v1",
                wire_api="responses",
                proxy_mode="direct",
                responses_websocket=True,
            )
        )
        first = adapter.stream_chat(
            [LLMMessage(role="user", content="old question")],
            metadata={"thread_id": "thread", "turn_id": "turn-1"},
        ).__aiter__()
        try:
            while True:
                event = await wait_for_provider_event(
                    first, timeout_seconds=3, cancel_event=cancel_event, owner=pending_reads
                )
                if event.type == StreamEventType.TEXT_CHUNK:
                    break
            waiter = asyncio.create_task(
                wait_for_provider_event(
                    first, timeout_seconds=3, cancel_event=cancel_event, owner=pending_reads
                )
            )
            await asyncio.sleep(0)
            cancel_event.set()
            try:
                await waiter
            except asyncio.CancelledError:
                cancelled = True
            if pending_reads:
                await asyncio.wait_for(
                    asyncio.gather(*tuple(pending_reads), return_exceptions=True),
                    4,
                )
            await asyncio.sleep(0)
            await first.aclose()
            assert cancelled and not pending_reads
            assert len(adapter._responses_websocket.idle) == expected_idle

            events = [
                event
                async for event in adapter.stream_chat(
                    [LLMMessage(role="user", content="NEW QUESTION")],
                    metadata={"thread_id": "thread", "turn_id": "turn-2"},
                )
            ]
            await asyncio.wait_for(second_seen.wait(), 3)
            next_answer = "".join(
                event.content for event in events if event.type == StreamEventType.TEXT_CHUNK
            )
            next_usage = [
                event.usage.input_tokens
                for event in events
                if event.type == StreamEventType.USAGE and event.usage is not None
            ]
            assert events[-1].type == StreamEventType.DONE
            assert [row["type"] for row in requests] == [
                "response.create",
                "response.interrupt",
                "response.create",
            ]
            assert requests[2]["input"] == [{"type": "message", "role": "user",
                "content": [{"type": "input_text", "text": "NEW QUESTION"}]}]
            assert next_answer == "FRESH_ANSWER"
            assert next_usage == [22]
            assert len(connections) == expected_connections
        finally:
            await adapter.aclose()


@pytest.mark.asyncio
async def test_llm01_delayed_old_completion_does_not_block_replacement_request() -> None:
    """When old completion is gated behind accepted, replacement opens a second socket immediately."""
    requests: list[dict[str, Any]] = []
    connections: list[Any] = []
    interrupt_received = asyncio.Event()
    release_old_completion = asyncio.Event()
    pending_reads: set[asyncio.Task[Any]] = set()
    cancel_event = asyncio.Event()

    async def handler(socket: Any) -> None:
        connections.append(socket)
        try:
            async for raw in socket:
                request = json.loads(raw)
                requests.append(request)
                if request["type"] == "response.interrupt":
                    await socket.send(
                        json.dumps(
                            {"type": "response.interrupt.accepted", "response_id": "old-response"}
                        )
                    )
                    interrupt_received.set()
                    await release_old_completion.wait()
                    await socket.send(
                        json.dumps(completed_response_event("old-response", "STALE_OLD_ANSWER", 11))
                    )
                elif request.get("input") == [{"type": "message", "role": "user",
                    "content": [{"type": "input_text", "text": "old question"}]}]:
                    await socket.send(
                        json.dumps({"type": "response.created", "response": {"id": "old-response"}})
                    )
                    await socket.send(
                        json.dumps(
                            {
                                "type": "response.output_text.delta",
                                "item_id": "msg-old",
                                "output_index": 0,
                                "content_index": 0,
                                "delta": "partial",
                            }
                        )
                    )
                else:
                    await socket.send(
                        json.dumps({"type": "response.created", "response": {"id": "fresh-response"}})
                    )
                    await socket.send(json.dumps(completed_response_event("fresh-response", "FRESH_ANSWER", 22)))
        except ConnectionClosed:
            pass

    async with serve(handler, "127.0.0.1", 0, close_timeout=1) as server:
        port = server.sockets[0].getsockname()[1]
        adapter = OpenAIAdapter(
            LLMSettings(
                api_key="fixture",
                provider="openai",
                model="fixture-model",
                base_url=f"http://127.0.0.1:{port}/v1",
                wire_api="responses",
                proxy_mode="direct",
                responses_websocket=True,
            )
        )
        first = adapter.stream_chat(
            [LLMMessage(role="user", content="old question")],
            metadata={"thread_id": "thread", "turn_id": "turn-1"},
        ).__aiter__()
        try:
            while True:
                event = await wait_for_provider_event(
                    first, timeout_seconds=3, cancel_event=cancel_event, owner=pending_reads
                )
                if event.type == StreamEventType.TEXT_CHUNK:
                    break
            waiter = asyncio.create_task(
                wait_for_provider_event(
                    first, timeout_seconds=3, cancel_event=cancel_event, owner=pending_reads
                )
            )
            await asyncio.sleep(0)
            cancel_event.set()
            with pytest.raises(asyncio.CancelledError):
                await waiter
            await asyncio.wait_for(interrupt_received.wait(), 2)

            # While old completion is still gated (never released yet), the replacement
            # request must complete immediately on a fresh second WebSocket connection.
            events = await asyncio.wait_for(
                _collect_events(
                    adapter,
                    [LLMMessage(role="user", content="NEW QUESTION")],
                    metadata={"thread_id": "thread", "turn_id": "turn-2"},
                ),
                timeout=2.0,
            )
            next_answer = "".join(
                event.content for event in events if event.type == StreamEventType.TEXT_CHUNK
            )
            next_usage = [
                event.usage.input_tokens
                for event in events
                if event.type == StreamEventType.USAGE and event.usage is not None
            ]
            assert events[-1].type == StreamEventType.DONE
            assert next_answer == "FRESH_ANSWER"
            assert next_usage == [22]
            assert len(connections) == 2

            release_old_completion.set()
            if pending_reads:
                await asyncio.wait_for(
                    asyncio.gather(*tuple(pending_reads), return_exceptions=True),
                    3.0,
                )
            await first.aclose()
        finally:
            release_old_completion.set()
            await adapter.aclose()


@pytest.mark.asyncio
async def test_llm01_mismatched_terminal_response_id_is_rejected_before_usage_or_text() -> None:
    """Defense-in-depth: terminal response.completed with wrong response_id must not leak usage or text."""
    async def handler(socket: Any) -> None:
        try:
            async for raw in socket:
                req = json.loads(raw)
                if req["type"] == "response.create":
                    await socket.send(
                        json.dumps({"type": "response.created", "response": {"id": "expected-resp"}})
                    )
                    await socket.send(
                        json.dumps(completed_response_event("stale-other-resp", "WRONG_ANSWER", 99))
                    )
        except ConnectionClosed:
            pass

    async with serve(handler, "127.0.0.1", 0, close_timeout=1) as server:
        port = server.sockets[0].getsockname()[1]
        adapter = OpenAIAdapter(
            LLMSettings(
                api_key="fixture",
                provider="openai",
                model="fixture-model",
                base_url=f"http://127.0.0.1:{port}/v1",
                wire_api="responses",
                proxy_mode="direct",
                responses_websocket=True,
            )
        )
        try:
            events = await _collect_events(
                adapter,
                [LLMMessage(role="user", content="hello")],
                metadata={"thread_id": "thread", "turn_id": "turn-1"},
            )
            assert any(e.type == StreamEventType.ERROR for e in events)
            assert not any(e.type == StreamEventType.DONE for e in events)
            assert not any(e.type == StreamEventType.USAGE for e in events)
            assert "WRONG_ANSWER" not in "".join(
                e.content for e in events if e.type == StreamEventType.TEXT_CHUNK
            )
            assert len(adapter._responses_websocket.idle) == 0
        finally:
            await adapter.aclose()


@pytest.mark.asyncio
async def test_llm01_interrupt_on_cancel_disabled_retires_socket_without_sending_interrupt() -> None:
    requests: list[dict[str, Any]] = []
    connections: list[Any] = []
    pending_reads: set[asyncio.Task[Any]] = set()
    cancel_event = asyncio.Event()

    async def handler(socket: Any) -> None:
        connections.append(socket)
        try:
            async for raw in socket:
                request = json.loads(raw)
                requests.append(request)
                if sum(row["type"] == "response.create" for row in requests) == 1:
                    await socket.send(
                        json.dumps({"type": "response.created", "response": {"id": "old-response"}})
                    )
                    await socket.send(
                        json.dumps(
                            {
                                "type": "response.output_text.delta",
                                "item_id": "msg-old",
                                "output_index": 0,
                                "content_index": 0,
                                "delta": "partial",
                            }
                        )
                    )
                else:
                    await socket.send(
                        json.dumps({"type": "response.created", "response": {"id": "fresh-response"}})
                    )
                    await socket.send(json.dumps(completed_response_event("fresh-response", "FRESH_ANSWER", 22)))
        except ConnectionClosed:
            pass

    async with serve(handler, "127.0.0.1", 0, close_timeout=1) as server:
        port = server.sockets[0].getsockname()[1]
        adapter = OpenAIAdapter(
            LLMSettings(
                api_key="fixture",
                provider="openai",
                model="fixture-model",
                base_url=f"http://127.0.0.1:{port}/v1",
                wire_api="responses",
                proxy_mode="direct",
                responses_websocket=True,
            )
        )
        adapter.configure_interrupt_on_cancel(False)
        first = adapter.stream_chat(
            [LLMMessage(role="user", content="old question")],
            metadata={"thread_id": "thread", "turn_id": "turn-1"},
        ).__aiter__()
        try:
            while True:
                event = await wait_for_provider_event(
                    first, timeout_seconds=3, cancel_event=cancel_event, owner=pending_reads
                )
                if event.type == StreamEventType.TEXT_CHUNK:
                    break
            waiter = asyncio.create_task(
                wait_for_provider_event(
                    first, timeout_seconds=3, cancel_event=cancel_event, owner=pending_reads
                )
            )
            await asyncio.sleep(0)
            cancel_event.set()
            with pytest.raises(asyncio.CancelledError):
                await waiter
            if pending_reads:
                await asyncio.wait_for(
                    asyncio.gather(*tuple(pending_reads), return_exceptions=True),
                    3,
                )
            await first.aclose()
            assert len(adapter._responses_websocket.idle) == 0

            events = await _collect_events(
                adapter,
                [LLMMessage(role="user", content="NEW QUESTION")],
                metadata={"thread_id": "thread", "turn_id": "turn-2"},
            )
            assert [row["type"] for row in requests] == ["response.create", "response.create"]
            assert len(connections) == 2
            assert "".join(e.content for e in events if e.type == StreamEventType.TEXT_CHUNK) == "FRESH_ANSWER"
            assert [e.usage.input_tokens for e in events if e.type == StreamEventType.USAGE] == [22]
        finally:
            await adapter.aclose()


@pytest.mark.asyncio
async def test_llm01_completed_without_matching_ack_retires_socket() -> None:
    """Old response.completed without a matching interrupt ACK must retire the socket."""
    requests: list[dict[str, Any]] = []
    connections: list[Any] = []
    pending_reads: set[asyncio.Task[Any]] = set()
    cancel_event = asyncio.Event()

    async def handler(socket: Any) -> None:
        connections.append(socket)
        try:
            async for raw in socket:
                request = json.loads(raw)
                requests.append(request)
                if request["type"] == "response.interrupt":
                    # Only send old completion; never send response.interrupt.accepted.
                    await socket.send(
                        json.dumps(completed_response_event("old-response", "STALE_OLD_ANSWER", 11))
                    )
                elif sum(row["type"] == "response.create" for row in requests) == 1:
                    await socket.send(
                        json.dumps({"type": "response.created", "response": {"id": "old-response"}})
                    )
                    await socket.send(
                        json.dumps(
                            {
                                "type": "response.output_text.delta",
                                "item_id": "msg-old",
                                "output_index": 0,
                                "content_index": 0,
                                "delta": "partial",
                            }
                        )
                    )
                else:
                    await socket.send(
                        json.dumps({"type": "response.created", "response": {"id": "fresh-response"}})
                    )
                    await socket.send(json.dumps(completed_response_event("fresh-response", "FRESH_ANSWER", 22)))
        except ConnectionClosed:
            pass

    async with serve(handler, "127.0.0.1", 0, close_timeout=1) as server:
        port = server.sockets[0].getsockname()[1]
        adapter = OpenAIAdapter(
            LLMSettings(
                api_key="fixture",
                provider="openai",
                model="fixture-model",
                base_url=f"http://127.0.0.1:{port}/v1",
                wire_api="responses",
                proxy_mode="direct",
                responses_websocket=True,
            )
        )
        first = adapter.stream_chat(
            [LLMMessage(role="user", content="old question")],
            metadata={"thread_id": "thread", "turn_id": "turn-1"},
        ).__aiter__()
        try:
            while True:
                event = await wait_for_provider_event(
                    first, timeout_seconds=3, cancel_event=cancel_event, owner=pending_reads
                )
                if event.type == StreamEventType.TEXT_CHUNK:
                    break
            waiter = asyncio.create_task(
                wait_for_provider_event(
                    first, timeout_seconds=3, cancel_event=cancel_event, owner=pending_reads
                )
            )
            await asyncio.sleep(0)
            cancel_event.set()
            with pytest.raises(asyncio.CancelledError):
                await waiter
            if pending_reads:
                await asyncio.wait_for(
                    asyncio.gather(*tuple(pending_reads), return_exceptions=True),
                    3,
                )
            await first.aclose()
            assert len(adapter._responses_websocket.idle) == 0

            events = await _collect_events(
                adapter,
                [LLMMessage(role="user", content="NEW QUESTION")],
                metadata={"thread_id": "thread", "turn_id": "turn-2"},
            )
            assert len(connections) == 2
            assert "".join(e.content for e in events if e.type == StreamEventType.TEXT_CHUNK) == "FRESH_ANSWER"
            assert [e.usage.input_tokens for e in events if e.type == StreamEventType.USAGE] == [22]
        finally:
            await adapter.aclose()
