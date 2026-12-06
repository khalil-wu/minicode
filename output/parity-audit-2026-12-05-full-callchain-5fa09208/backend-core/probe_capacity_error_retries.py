"""Actual Responses SSE adapter and retry owner with local protocol fixtures.

No real provider requests or waits. The existing failure-ladder test fixture
supplies in-memory turn/terminal sinks and records, then skips, requested waits.
The adapter, classifier, policy and handle_provider_error_event are production.
"""
import asyncio
import json
import sys
from dataclasses import asdict
from pathlib import Path

import httpx

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))

from backend.agent.policies.stream_retry import StreamRetryState
from backend.agent.provider_stream_error_event import provider_error_details
from backend.tests.test_provider_failure_ladder import _drive, _first_error, _openai


async def main():
    rows = []
    fixtures = [
        ("policy_capacity_unavailable", "Policy capacity unavailable.", {}),
        ("server_is_overloaded", "Server overloaded.", {}),
        ("server_is_overloaded", "Server overloaded. Try again in 123s.", {}),
        ("server_is_overloaded", "Server overloaded.", {"Retry-After": "2"}),
        ("rate_limit_exceeded", "Try again in 123s.", {}),
    ]
    for code, message, headers in fixtures:
        error = {"code": code, "message": message, **({"headers": headers} if headers else {})}
        request_count = 0

        def fixture(request):
            nonlocal request_count
            request_count += 1
            wire = {"type": "response.failed", "response": {
                "id": "fixture-retry", "status": "failed", "error": error}}
            return httpx.Response(200, headers={"content-type": "text/event-stream"},
                content=("data: " + json.dumps(wire) + "\n\ndata: [DONE]\n\n").encode())

        adapter, client = _openai("responses", fixture)
        try:
            async with client:
                event = await _first_error(adapter)
            waits = []
            result = await _drive(event, retry_state=StreamRetryState(), attempt=0, waits=waits)
            rows.append({"wire_error": error, "mock_http_requests": request_count,
                "classification": asdict(provider_error_details(event)[1]),
                "projected_retry_after_seconds": event.raw.get("retry_after_seconds"),
                "action": result.action, "waits_requested": waits})
        finally:
            await adapter.aclose()
    assert [row["action"] for row in rows] == ["retry", "finish", "retry", "retry", "retry"]
    assert rows[0]["classification"]["provider_error_type"] == "network"
    assert rows[0]["projected_retry_after_seconds"] is None
    assert rows[1]["waits_requested"] == []
    assert [rows[index]["waits_requested"] for index in (2, 3, 4)] == [[123.0], [2.0], [123.0]]
    print(json.dumps({"cases": rows, "external_network_requests": 0,
        "actual_wait_seconds": 0, "scope": "Real SSE stream_chat, classifier, policy and handle_provider_error_event; existing _drive supplies memory lifecycle/terminal sinks and records but skips delays; no full Agent turn or database"}, indent=2))


asyncio.run(main())
