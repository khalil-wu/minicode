"""Production session tier setter with memory-only repository/runtime boundaries."""
from __future__ import annotations

import asyncio
import hashlib
import json
from pathlib import Path
import sys
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parents[4]
sys.path.insert(0, str(ROOT))
from backend.ws.command_handlers import SessionCommandHandlersMixin


async def main():
    writes = []
    conversations = {"chat-a": {"service_tier": ""}, "chat-b": {"service_tier": ""}}

    def update(owner, **values):
        writes.append({"owner": owner, **values})
        conversations[owner].update(values)

    repo = SimpleNamespace(get_conversation_summary=lambda key: conversations.get(key), update_model_selection=update)

    class Session(SessionCommandHandlersMixin):
        def __init__(self, active):
            self.active_conversation_id = active
            self.conversation_repo = repo
            self.run_manager = SimpleNamespace(context_for=lambda _: None)

    session = Session("chat-a")
    applied = await session.set_service_tier("fast", conversation_id="chat-a")
    assert applied == "fast" and conversations["chat-a"]["service_tier"] == "fast"
    assert conversations["chat-b"]["service_tier"] == ""
    fresh = Session(None)
    assert not hasattr(fresh, "_service_tier_override")
    blank = Session(None)
    before = len(writes)
    await blank.set_service_tier("flex")
    assert blank._service_tier_override == "flex" and len(writes) == before
    result = {
        "observations": [
            {"name": "existing owner", "writes": writes, "conversations": conversations},
            {"name": "new session", "session_override_present": hasattr(fresh, "_service_tier_override")},
            {"name": "blank owner", "session_override": blank._service_tier_override, "repository_writes": len(writes) - before},
        ],
        "boundary": "Real set_service_tier and _apply_persisted_service_tier; in-memory repository and no-running-turn owner. No WS, disk, real application restart, or model. This demonstrates setter ownership, not full startup behavior.",
        "source_sha256": hashlib.sha256((ROOT / "backend/ws/command_handlers.py").read_bytes()).hexdigest(),
    }
    Path(__file__).with_suffix(".json").write_text(json.dumps(result, indent=2) + "\n")
    print(json.dumps(result))


asyncio.run(main())
