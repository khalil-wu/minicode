"""Codex 37103d7f token_usage_replay.rs, thread_lifecycle.rs and thread_processor.rs."""
from __future__ import annotations

import pytest

from backend.tests.support.guardian_http_fixture import http_endpoint, send_sse
from backend.tests.app_server.test_app_server_message_phase import _desktop_socket, _responses, _write_phase_settings
from backend.tests.app_server.test_app_server_prompt_and_shell_lifecycle import _isolate_settings_env


USAGE = "thread/tokenUsage/updated"


async def _turn(client, tid):
    rpc, receive, events = client
    before = len(events)
    turn = (await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": "Measure usage"}]))["turn"]
    while (end := await receive()).get("method") != "turn/completed":
        pass
    assert end["params"]["turn"]["status"] == "completed"
    counts = [e["params"] for e in events[before:] if e.get("method") == USAGE]
    assert len(counts) <= 1
    return turn["id"], counts[0]["tokenUsage"] if counts else None


async def _restore(client, tid, sample=None, *, fork=False, **options):
    rpc, _, events = client
    result = await rpc("thread/fork" if fork else "thread/resume", threadId=tid, **options)
    thread = result["thread"]
    before = len(events)
    await rpc("thread/loaded/list")
    # This connection receives the restored count after the response. A
    # fork broadcasts thread/started next. Rate limits are not replayed.
    observed = [e["method"] for e in events[before:] if e.get("method") in {
        USAGE, "account/rateLimits/updated", "thread/started",
    }]
    expected = []
    if sample is not None:
        expected.append(USAGE)
    if fork and not options.get("attachToSource"):
        expected.append("thread/started")
    assert observed == expected
    if sample is not None:
        turn_id, usage = sample
        [event] = [e for e in events[before:] if e.get("method") == USAGE]
        assert event["params"] == {"threadId": thread["id"], "turnId": turn_id, "tokenUsage": usage}
    return thread["id"]


@pytest.mark.asyncio
async def test_replay_respects_warm_metadata_child_and_initial_page_attribution(tmp_path, monkeypatch):
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace, store = tmp_path / "workspace", tmp_path / "store"
    workspace.mkdir()

    async def respond(request, reader, writer):
        frames = _responses([(f"item-{request.index}", "final_answer", "Done.")])
        frames[-1]["response"]["usage"] = {"input_tokens": 20, "output_tokens": 3, "total_tokens": 23}
        await send_sse(writer, frames)

    async with http_endpoint(respond) as endpoint:
        _write_phase_settings(settings, workspace, endpoint)
        page = {"limit": 1, "sortDirection": "asc", "itemsView": "summary"}
        async with _desktop_socket(workspace, store) as client:
            tid = (await client[0]("thread/start", cwd=str(workspace), modelProvider="phase_fixture"))["thread"]["id"]
            first, second = await _turn(client, tid), await _turn(client, tid)
            assert second[1]["total"]["totalTokens"] == 46
            await _restore(client, tid, second)
            await _restore(client, tid, excludeTurns=True)
            await _restore(client, tid, excludeTurns=True, initialTurnsPage=page)
            child = await _restore(client, tid, second, fork=True)
            await _restore(client, tid, fork=True, excludeTurns=True)
            await _restore(client, tid, fork=True, attachToSource=True)
            await _restore(client, tid, fork=True, beforeTurnId=first[0])
            await _restore(client, tid, first, fork=True, lastTurnId=first[0])
        async with _desktop_socket(workspace, store) as client:
            await _restore(client, tid, second, excludeTurns=True)
            await _restore(client, child)
            await _restore(client, child, second)
        async with _desktop_socket(workspace, store) as client:
            await _restore(client, tid, (first[0], second[1]), excludeTurns=True, initialTurnsPage=page)
            rpc, receive, _ = client
            await rpc("thread/shellCommand", threadId=tid, command="printf usage_fixture")
            while (end := await receive()).get("method") != "turn/completed":
                pass
            assert end["params"]["turn"]["status"] == "completed"
            shell_sample = end["params"]["turn"]["id"], second[1]
            await _restore(client, tid, shell_sample)
            await _restore(client, tid, second, fork=True)
        async with _desktop_socket(workspace, store) as client:
            await _restore(client, tid, second)
            await _restore(client, tid, shell_sample)
        assert len(endpoint.requests) == 2


@pytest.mark.asyncio
@pytest.mark.parametrize("has_usage", [True, False])
async def test_revert_and_fork_remove_discarded_spending_before_next_sample(tmp_path, monkeypatch, has_usage):
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace, store = tmp_path / "workspace", tmp_path / "store"
    workspace.mkdir()

    async def respond(request, reader, writer):
        frames = _responses([(f"item-{request.index}", "final_answer", "Done.")])
        if has_usage or request.index > 1:
            n = request.index
            frames[-1]["response"]["usage"] = {"input_tokens": n * 20, "output_tokens": n * 3, "total_tokens": n * 23}
        await send_sse(writer, frames)

    async with http_endpoint(respond) as endpoint:
        _write_phase_settings(settings, workspace, endpoint)
        async with _desktop_socket(workspace, store) as client:
            tid = (await client[0]("thread/start", cwd=str(workspace), modelProvider="phase_fixture"))["thread"]["id"]
            first = await _turn(client, tid)
            assert bool(first[1]) == has_usage
            second = await _turn(client, tid)
            assert second[1]["total"]["totalTokens"] == (69 if has_usage else 46)
            expected = first if has_usage else None
            await _restore(client, tid, expected, fork=True, beforeTurnId=second[0])
            await client[0]("thread/revert", threadId=tid, beforeTurnId=second[0])
            await _restore(client, tid, expected)
        async with _desktop_socket(workspace, store) as client:
            await _restore(client, tid, expected)
            third = await _turn(client, tid)
            assert third[1]["total"]["totalTokens"] == (92 if has_usage else 69)
            assert third[1]["last"]["totalTokens"] == 69
        assert len(endpoint.requests) == 3
