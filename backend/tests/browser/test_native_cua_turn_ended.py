"""Hook stdout and target lifetime through the real MCP bridge and a local fixture desktop."""

import asyncio
import json

import pytest

from backend.tests.browser.test_native_cua_runtime import OWNER, native_companion, text


REQUEST_OWNER = {"session_id": "receiver", "conversation_id": OWNER["session_id"], "turn_id": OWNER["turn_id"]}
CHOICE = {"action": "accept", "content": {"persist": "session"}}


async def end_turn(case, event, *, closed, owner=OWNER):
    result = await case.client.call_tool("turn_ended", {"hook_event_name": event, **owner})
    assert not result.is_error, text(result)
    # Desktop 49173 passes only an empty JSON object to the hook parser.
    assert [(part["type"], part["text"]) for part in result.content] == [("text", "{}")]
    assert result.structured_content == {"ok": True, "closed": closed}


@pytest.mark.asyncio
@pytest.mark.parametrize("event", ["Stop", "SubagentStop", "Interrupt"])
async def test_native_turn_ended_releases_only_the_original_target(tmp_path, monkeypatch, event):
    async with native_companion(tmp_path, monkeypatch, choice=CHOICE) as case:
        selected = await case.client.call_tool("js", {"code": "var app = await cua.getApp({window_id:'11'});"},
                                               request_owner=REQUEST_OWNER)
        assert not selected.is_error, text(selected)
        await end_turn(case, event, closed=False, owner={**OWNER, "session_id": "other-thread"})
        live = await case.client.call_tool("js", {"code": "await app.getState()"}, request_owner=REQUEST_OWNER)
        assert not live.is_error, text(live)
        await end_turn(case, event, closed=True)
        await end_turn(case, event, closed=False)
        stale = await case.client.call_tool("js", {"code": "await app.getState()"}, request_owner=REQUEST_OWNER)
        assert stale.is_error
    assert json.loads(case.log.read_text().splitlines()[-1]) == {"closed": True, "remaining_pins": 0}


@pytest.mark.asyncio
async def test_native_turn_ended_interrupt_reclaims_blocked_helper(tmp_path, monkeypatch):
    async with native_companion(tmp_path, monkeypatch, choice=CHOICE, blocked=True) as case:
        active = asyncio.create_task(case.client.call_tool("js", {
            "code": "var app = await cua.getApp({window_id:'11'}); await app.screenshot();",
            "timeout_ms": 30000,
        }, request_owner=REQUEST_OWNER))
        try:
            async with asyncio.timeout(10):
                while True:
                    rows = [json.loads(line) for line in case.log.read_text().splitlines()] if case.log.exists() else []
                    blocked = next((row for row in rows if row.get("blocked")), None)
                    if blocked:
                        break
                    if active.done():
                        pytest.fail(text(await active))
                    await asyncio.sleep(0.01)
                await end_turn(case, "Interrupt", closed=False, owner={**OWNER, "turn_id": "other-turn"})
                assert not active.done()
                await end_turn(case, "Interrupt", closed=True)
                assert (await active).is_error
        finally:
            if not active.done():
                active.cancel()
            await asyncio.gather(active, return_exceptions=True)
        rows = [json.loads(line) for line in case.log.read_text().splitlines()]
        cleanup = next(row for row in rows if row.get("bootstrap_cleanup"))
        assert cleanup["pid"] != blocked["pid"]
        assert [pin["owner"] for pin in cleanup["bootstrap_cleanup"]] == [blocked["owner"]]
        assert rows[-1] == {"closed": True, "remaining_pins": 0}
