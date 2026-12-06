"""Read-only product audit: real loopback WS + adapter + provider cancel waiter.

The script records current behavior, including known divergence; passing its
assertions confirms the reproduction, not that the product matches Codex.
No model/provider, tool execution, persisted conversation or UI participates.
"""
from __future__ import annotations

import asyncio
import hashlib
import json
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT))

from websockets.asyncio.server import serve
from websockets.exceptions import ConnectionClosed

from backend.agent.first_byte_waiter import wait_for_provider_event
from backend.config import LLMSettings
from backend.llm.base import LLMMessage, StreamEventType
from backend.llm.openai_adapter import OpenAIAdapter


def completed(response_id: str, text: str, input_tokens: int) -> dict:
    return {
        "type": "response.completed",
        "response": {
            "id": response_id,
            "status": "completed",
            "output": [{
                "type": "message", "role": "assistant",
                "id": "msg-" + response_id, "status": "completed",
                "content": [{"type": "output_text", "text": text, "annotations": []}],
            }],
            "usage": {"input_tokens": input_tokens, "output_tokens": 5},
        },
    }


async def run_case(order: str) -> dict:
    requests: list[dict] = []
    connections: list = []
    second_seen = asyncio.Event()
    pending_reads: set = set()
    cancel_event = asyncio.Event()
    cancelled = False

    async def handler(socket):
        connections.append(socket)
        try:
            async for raw in socket:
                request = json.loads(raw)
                requests.append(request)
                if request["type"] == "response.interrupt":
                    ack = {
                        "type": "response.interrupt.accepted",
                        "response_id": "wrong-response" if order == "wrong_ack" else "old-response",
                    }
                    old_done = completed("old-response", "STALE_OLD_ANSWER", 11)
                    sequence = [old_done, ack] if order == "completed_first" else [ack, old_done]
                    if order == "failed":
                        sequence = [{"type": "response.interrupt.failed", "response_id": "old-response"}]
                    for event in sequence:
                        await socket.send(json.dumps(event))
                elif sum(row["type"] == "response.create" for row in requests) == 1:
                    await socket.send(json.dumps({
                        "type": "response.created", "response": {"id": "old-response"},
                    }))
                    await socket.send(json.dumps({
                        "type": "response.output_text.delta", "item_id": "msg-old",
                        "output_index": 0, "content_index": 0, "delta": "partial",
                    }))
                else:
                    second_seen.set()
                    await socket.send(json.dumps({
                        "type": "response.created", "response": {"id": "fresh-response"},
                    }))
                    await socket.send(json.dumps(completed("fresh-response", "FRESH_ANSWER", 22)))
        except ConnectionClosed:
            pass

    async with serve(handler, "127.0.0.1", 0, close_timeout=1) as server:
        port = server.sockets[0].getsockname()[1]
        adapter = OpenAIAdapter(LLMSettings(
            api_key="fixture", provider="openai", model="fixture-model",
            base_url=f"http://127.0.0.1:{port}/v1", wire_api="responses",
            proxy_mode="direct", responses_websocket=True,
        ))
        first = adapter.stream_chat(
            [LLMMessage(role="user", content="old question")],
            metadata={"thread_id": "thread", "turn_id": "turn-1"},
        ).__aiter__()
        try:
            while True:
                event = await wait_for_provider_event(
                    first, timeout_seconds=3, cancel_event=cancel_event, owner=pending_reads,
                )
                if event.type == StreamEventType.TEXT_CHUNK:
                    break
            waiter = asyncio.create_task(wait_for_provider_event(
                first, timeout_seconds=3, cancel_event=cancel_event, owner=pending_reads,
            ))
            await asyncio.sleep(0)
            cancel_event.set()
            try:
                await waiter
            except asyncio.CancelledError:
                cancelled = True
            pending_after_cancel = len(pending_reads)
            # The production waiter owns reads that outlast its 250-ms drain.
            # Observe their bounded settlement before closing the generator;
            # otherwise a slower loopback handshake races __anext__ vs aclose.
            if pending_reads:
                await asyncio.wait_for(
                    asyncio.gather(*tuple(pending_reads), return_exceptions=True), 4,
                )
            await asyncio.sleep(0)
            await first.aclose()
            idle_after_cancel = len(adapter._responses_websocket.idle)
            events = [event async for event in adapter.stream_chat(
                [LLMMessage(role="user", content="NEW QUESTION")],
                metadata={"thread_id": "thread", "turn_id": "turn-2"},
            )]
            await asyncio.wait_for(second_seen.wait(), 3)
            result = {
                "case": order,
                "cancellation_entry": "wait_for_provider_event(cancel_event)",
                "cancelled": cancelled,
                "pending_cleanup_tasks_after_cancel_wait": pending_after_cancel,
                "pending_cleanup_tasks": len(pending_reads),
                "idle_after_cancel": idle_after_cancel,
                "next_answer": "".join(event.content for event in events if event.type == StreamEventType.TEXT_CHUNK),
                "next_usage_input_tokens": [event.usage.input_tokens for event in events if event.type == StreamEventType.USAGE],
                "event_types": [event.type.value for event in events],
                "connections": len(connections),
                "requests": [{key: row[key] for key in ("type", "response_id", "mode", "input") if key in row} for row in requests],
                "transport": events[-1].raw.get("request_summary", {}).get("transport"),
                "reference_expected_next_answer": "FRESH_ANSWER",
                "reference_expected_next_usage_input_tokens": [22],
            }
            assert cancelled and not pending_reads
            assert [row["type"] for row in requests] == ["response.create", "response.interrupt", "response.create"]
            assert requests[2]["input"] == [{"role": "user", "content": "NEW QUESTION"}]
            assert events[-1].type == StreamEventType.DONE
            if order in {"accepted_first", "wrong_ack"}:
                assert result["next_answer"] == "STALE_OLD_ANSWER"
                assert result["next_usage_input_tokens"] == [11]
                assert idle_after_cancel == 1 and len(connections) == 1
            else:
                assert result["next_answer"] == "FRESH_ANSWER"
                assert result["next_usage_input_tokens"] == [22]
                assert idle_after_cancel == 0 and len(connections) == 2
            return result
        finally:
            await adapter.aclose()


async def main() -> None:
    cases = []
    for order in ("accepted_first", "completed_first", "wrong_ack", "failed"):
        cases.append(await asyncio.wait_for(run_case(order), 10))
    paths = [
        "backend/llm/responses_websocket.py", "backend/llm/openai_adapter.py",
        "backend/agent/first_byte_waiter.py", "backend/agent/provider_stream_wait.py",
        ".tmp/codex-src/codex-rs/codex-api/src/endpoint/responses_websocket.rs",
        ".tmp/codex-src/codex-rs/core/tests/suite/pending_input.rs",
        ".tmp/codex-src/codex-rs/ext/guardian-v2/src/async_scorer/sampler/connection_pool_cancellation_tests.rs",
    ]
    evidence = {
        "issue_id": "AUDIT261204-LLM-01",
        "subitem": "WebSocket cancellation lease reuse before completed stream drain",
        "scope": "Production cancel waiter, real loopback WebSocket, production OpenAIAdapter parser and connection pool; no real provider/model, complete Agent, tool, UI or persistence.",
        "assertions": "4 reproduction/control cases passed; this does not mean parity passed.",
        "source_sha256": {path: hashlib.sha256((ROOT / path).read_bytes()).hexdigest() for path in paths},
        "cases": cases,
    }
    target = Path(__file__).with_suffix(".json")
    target.write_text(json.dumps(evidence, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps({"cases": len(cases), "output": str(target)}, ensure_ascii=False))


if __name__ == "__main__":
    asyncio.run(main())
