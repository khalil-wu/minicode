"""The source OpenAI provider gate owns both previous-model compact fallbacks.

Source: core/src/compact_model_fallback.rs::should_retry_with_current_model and
model-provider-info/src/lib.rs::ModelProviderInfo::is_openai. These cases cover
the necessary provider-name gate; shared AuthManager/Cyber ownership is separate.
"""
from __future__ import annotations

import asyncio
import json
from contextlib import asynccontextmanager
from copy import deepcopy

import httpx
import pytest

from backend.agent.context import ContextBuilder
from backend.config import LLMSettings, TokenBudget
from backend.llm.base import LLMMessage, StreamEventType
from backend.llm.native_compaction import native_compaction_windows
from backend.llm.openai_adapter import OpenAIAdapter


@asynccontextmanager
async def compact_receiver(directory):
    """Receive real HTTP requests, with an unavailable previous compact model."""
    requests, errors, writers = [], [], set()

    async def receive(reader, writer):
        writers.add(writer)
        try:
            headers = await reader.readuntil(b"\r\n\r\n")
            length = next(int(line.split(b":", 1)[1]) for line in headers.split(b"\r\n")
                if line.lower().startswith(b"content-length:"))
            body = json.loads(await reader.readexactly(length))
            path = headers.split(b" ", 2)[1].decode()
            index = len(requests)
            requests.append((path, body))
            (directory / f"request-{index}.json").write_text(json.dumps(body), encoding="utf-8")
            if body["model"] == "previous":
                error = {"code": "invalid_request_error", "message": "Previous compact model unavailable"}
                if path.endswith("/compact"):
                    payload = json.dumps({"error": error}).encode()
                    status, content_type = b"400 Bad Request", b"application/json"
                else:
                    frame = {"type": "response.failed", "response": {"error": error}}
                    payload = ("data: " + json.dumps(frame) + "\n\n").encode()
                    status, content_type = b"200 OK", b"text/event-stream"
            elif path.endswith("/compact"):
                payload = json.dumps({"output": [
                    {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "Preserve A17"}]},
                    {"type": "compaction", "encrypted_content": "source-fixture-opaque"},
                ], "usage": {"input_tokens": 30, "output_tokens": 5}}).encode()
                status, content_type = b"200 OK", b"application/json"
            else:
                item = {"type": "message", "id": "summary", "role": "assistant", "status": "completed",
                    "phase": "final_answer", "content": [{"type": "output_text",
                        "text": "Summary: preserve A17 and continue.", "annotations": []}]}
                frames = [{"type": "response.output_item.done", "item": item},
                    {"type": "response.completed", "response": {"id": "source-fixture", "status": "completed",
                        "output": [item], "usage": {"input_tokens": 30, "output_tokens": 5}}}]
                payload = "".join("data: " + json.dumps(frame) + "\n\n" for frame in frames).encode()
                status, content_type = b"200 OK", b"text/event-stream"
            (directory / f"response-{index}.body").write_bytes(payload)
            writer.write(b"HTTP/1.1 " + status + b"\r\nContent-Type: " + content_type
                + b"\r\nConnection: close\r\nContent-Length: " + str(len(payload)).encode()
                + b"\r\n\r\n" + payload)
            await writer.drain()
        except Exception as exc:  # noqa: BLE001 - retain receiver failures for the test assertion
            errors.append(repr(exc))
        finally:
            writer.close()
            await writer.wait_closed()
            writers.discard(writer)

    server = await asyncio.start_server(receive, "127.0.0.1", 0)
    port = server.sockets[0].getsockname()[1]
    try:
        yield f"http://127.0.0.1:{port}/v1", requests, errors
    finally:
        server.close()
        await server.wait_closed()
        for writer in list(writers):
            writer.close()
            await writer.wait_closed()


@pytest.mark.asyncio
@pytest.mark.parametrize("native", [False, True], ids=["local", "native"])
@pytest.mark.parametrize("provider,name,retry", [
    ("custom", None, False),
    ("openai", "Gateway", False),
    ("openai", "openai", False),
    ("openai", "OpenAI ", False),
    ("source-alias", "OpenAI", True),
    ("openai", None, True),
])
async def test_previous_compact_failure_uses_source_provider_name_gate_and_cold_history(
    tmp_path, native, provider, name, retry,
):
    async with compact_receiver(tmp_path) as (base_url, requests, errors), httpx.AsyncClient(trust_env=False) as client:
        previous = OpenAIAdapter(LLMSettings(api_key="fixture", provider="openai", model="previous",
            base_url=base_url, wire_api="responses", native_compaction=native,
            request_max_retries=0, stream_max_retries=0), http_client=client)
        current = OpenAIAdapter(LLMSettings(api_key="fixture", provider=provider, provider_name=name,
            model="current", base_url=base_url, wire_api="responses", native_compaction=native,
            request_max_retries=0, stream_max_retries=0), http_client=client)
        original_budget = TokenBudget(total=100000, response_reserve=1024)
        builder = ContextBuilder(llm=previous, token_budget=original_budget)
        builder._base_instructions = "Source fixture base"
        builder.append_user("Preserve A17 and the original constraints.")
        builder.append_assistant("Previously completed work")
        before = builder.export_snapshot()
        try:
            replacement_budget = TokenBudget(total=20000, response_reserve=1024)
            if retry:
                await builder.compact(replacement_llm=current, replacement_budget=replacement_budget)
                assert [body["model"] for _, body in requests] == ["previous", "current"]
                assert builder._llm is current
                assert builder._budget is replacement_budget
                assert builder.export_snapshot()["compaction_count"] == 1
            else:
                error_type = httpx.HTTPStatusError if native else RuntimeError
                with pytest.raises(error_type):
                    await builder.compact(replacement_llm=current, replacement_budget=replacement_budget)
                assert [body["model"] for _, body in requests] == ["previous"]
                assert builder._llm is previous
                assert builder._budget is original_budget
                assert builder.export_snapshot()["history"] == before["history"]
                assert builder.export_snapshot()["compaction_count"] == 0
            assert all(path == ("/v1/responses/compact" if native else "/v1/responses")
                for path, _ in requests)

            # Durable JSON and the production cold importer retain the exact
            # compacted or rejected history for the next ordinary request.
            snapshot_file = tmp_path / "snapshot.json"
            snapshot = builder.export_snapshot()
            snapshot_file.write_text(json.dumps(snapshot), encoding="utf-8")
            cold = ContextBuilder(llm=current)
            cold.load_snapshot(json.loads(snapshot_file.read_text(encoding="utf-8")))
            assert cold.export_snapshot()["history"] == snapshot["history"]
            windows = [window for message in cold._history for window in native_compaction_windows(message)]
            assert bool(windows) is (retry and native)
            if windows:
                assert windows[0]["output"][-1]["encrypted_content"] == "source-fixture-opaque"
            next_input = [*deepcopy(cold._history), LLMMessage(role="user", content="Continue after cold restore", is_user_input=True)]
            events = [event async for event in current.stream_chat(next_input, [])]
            assert any(event.type == StreamEventType.DONE for event in events)
            assert not any(event.type == StreamEventType.ERROR for event in events)
            assert requests[-1][0] == "/v1/responses"
            assert "A17" in json.dumps(requests[-1][1])
            assert errors == []
        finally:
            await previous.aclose()
            await current.aclose()
