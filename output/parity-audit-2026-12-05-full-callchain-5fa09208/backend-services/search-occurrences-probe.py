"""Exercise actual REST service and AppServer search handlers in memory.

Repository lookup returns only audit-owned synthetic transcripts. No network,
real thread, database, or product file is read or written by the handlers.
"""
from __future__ import annotations

import asyncio
import hashlib
import json
from pathlib import Path
import sys
from types import SimpleNamespace

AUDIT_DIRECTORY = Path(__file__).resolve().parent
REPOSITORY = AUDIT_DIRECTORY.parents[2]
sys.path.insert(0, str(REPOSITORY))

from backend.app_server.service import AppServerService  # noqa: E402
from backend.services.conversation_search_service import conversation_search_occurrences_page  # noqa: E402


async def main() -> None:
    record = SimpleNamespace(transcript=[])
    repository = SimpleNamespace(get_conversation=lambda identifier: record if identifier == "audit-thread" else None)
    session = SimpleNamespace(conversation_repo=repository)
    service = SimpleNamespace(repository=repository, _active_turn_ids_for=lambda _: ())

    async def query(endpoint: str, term: str, *, limit: int = 50, cursor: str | None = None):
        if endpoint == "REST service":
            return conversation_search_occurrences_page(session, conversation_id="audit-thread",
                query=term, limit=limit, cursor=cursor or "")
        params = {"threadId": "audit-thread", "searchTerm": term, "limit": limit}
        if cursor:
            params["cursor"] = cursor
        return await AppServerService.handle_thread_search_occurrences(service, params, None)

    observations = {}
    for endpoint in ("REST service", "AppServer handler"):
        range_cases = []
        for text, expected in (("😀 target", {"start": 3, "end": 9}), ("İ target", {"start": 2, "end": 8})):
            record.transcript = [{"id": "user-1", "turn_id": "turn-1", "role": "user", "content": text}]
            found = (await query(endpoint, "target"))["data"][0]
            span = found["snippetMatchRange"]
            encoded = found["snippet"].encode("utf-16-le")
            range_cases.append({"input": text, "query": "target", "snippet": found["snippet"],
                "actual_range": span, "expected_utf16_range": expected,
                "text_addressed_by_actual_utf16_range": encoded[2 * span["start"]:2 * span["end"]].decode("utf-16-le", errors="surrogatepass")})

        record.transcript = [{"id": "user-1", "turn_id": "turn-1", "role": "user", "content": "alpha beta alpha beta"}]
        alpha_page = await query(endpoint, "alpha", limit=1)
        reused = await query(endpoint, "beta", limit=1, cursor=alpha_page["nextCursor"])
        fresh = await query(endpoint, "beta", limit=1)
        cursor_case = {"initial_query": "alpha", "reused_for_query": "beta",
            "reused_cursor_accepted": True, "reused_result": reused["data"], "fresh_result": fresh["data"],
            "expected_reference_behavior": "Reject a cursor belonging to another search term"}

        record.transcript = [{"id": "user-1", "turn_id": "turn-1", "role": "user", "content": "Find the reply"},
            {"id": "assistant-1", "turn_id": "turn-1", "role": "assistant", "terminal_status": "completed",
             "content": "Hello **world**. [Link](https://fixture.invalid/hidden-token)."}]
        visible_phrase = await query(endpoint, "Hello world")
        hidden_destination = await query(endpoint, "hidden-token")
        markdown_case = {"visible_phrase_matches": len(visible_phrase["data"]),
            "hidden_link_destination_matches": len(hidden_destination["data"]),
            "hidden_link_result": hidden_destination["data"],
            "expected_reference_counts": {"visible_phrase_matches": 1, "hidden_link_destination_matches": 0}}
        observations[endpoint] = {"unicode_ranges": range_cases, "query_cursor": cursor_case, "visible_markdown": markdown_case}
        assert all(row["actual_range"] != row["expected_utf16_range"] for row in range_cases)
        assert reused["data"][0]["snippetMatchRange"] != fresh["data"][0]["snippetMatchRange"]
        assert len(visible_phrase["data"]) == 0 and len(hidden_destination["data"]) == 1

    evidence = {"scope": "Production REST service and AppServer handler with in-memory repository/transcripts; no HTTP/JSON-RPC transport or reference Rust binary executed",
        "source_sha256": {name: hashlib.sha256((REPOSITORY / name).read_bytes()).hexdigest()
            for name in ("backend/services/conversation_search_service.py", "backend/app_server/service.py")},
        "observations": observations, "external_network_requests": 0, "product_writes": 0}
    (AUDIT_DIRECTORY / "search-occurrences-result.json").write_text(json.dumps(evidence, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps(evidence, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    asyncio.run(main())
