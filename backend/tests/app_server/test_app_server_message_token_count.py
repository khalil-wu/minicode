"""Codex 37103d7f content-token telemetry belongs to the live completion only."""
from copy import deepcopy
import json

import pytest

from backend.conversations.repository import ConversationRepository
from backend.llm.openai_adapter import _responses_provider_items_from_response
from backend.llm.responses_input import pop_content_token_count, prepare_content_item_kinds
from backend.tests.support.guardian_http_fixture import http_endpoint, send_sse
from backend.tests.app_server.test_app_server_message_phase import (
    _desktop_socket, _isolate_settings_env, _responses, _write_phase_settings,
)


METADATA = "internal_chat_message_metadata_passthrough"


def test_message_continuation_preserves_other_metadata_without_mutating_the_response():
    raw = {"type": "message", "role": "assistant", "id": "answer", "content": [],
           METADATA: {"turn_id": "example", "content_token_count": 23, "content_item_kinds": ["unknown"]}}
    original = deepcopy(raw)
    [kept] = _responses_provider_items_from_response({"output": [raw]}, include_messages=True)
    assert kept == {**raw, METADATA: {"turn_id": "example", "content_item_kinds": ["unknown"]}}
    assert raw == original


@pytest.mark.parametrize("enabled", [False, True])
def test_legacy_history_filters_telemetry_with_and_without_item_kinds(enabled):
    raw = {"type": "message", "role": "assistant", "content": [],
           METADATA: {"content_token_count": 0, "turn_id": "old", "content_item_kinds": ["unknown"]}}
    original = deepcopy(raw)
    [out] = prepare_content_item_kinds([raw], enabled=enabled)
    assert out[METADATA] == ({"turn_id": "old", "content_item_kinds": ["unknown"]} if enabled else {"turn_id": "old"})
    assert raw == original


def test_only_assistant_messages_receive_a_count_up_to_u64_max():
    for role in ("assistant", "user", "developer"):
        raw = {"role": role, METADATA: {"content_token_count": (1 << 64) - 1}}
        assert pop_content_token_count(raw) == ((1 << 64) - 1 if role == "assistant" else None)
        assert "content_token_count" not in raw[METADATA]


@pytest.mark.asyncio
async def test_client_injection_does_not_create_producer_telemetry(tmp_path, monkeypatch):
    _isolate_settings_env(monkeypatch, tmp_path)
    workspace, store = tmp_path / "workspace", tmp_path / "store"
    workspace.mkdir()
    async with _desktop_socket(workspace, store) as (rpc, _, events):
        tid = (await rpc("thread/start", cwd=str(workspace)))["thread"]["id"]
        await rpc("thread/inject_items", threadId=tid, items=[{
            "type": "message", "role": "assistant", "id": "injected",
            "content": [{"type": "output_text", "text": "From the client"}],
            METADATA: {"content_token_count": 23},
        }])
        [closed] = [e["params"] for e in events if e.get("method") == "item/completed"]
        assert closed["item"]["id"] == "injected" and closed["contentTokenCount"] is None
    snapshot = ConversationRepository(store).get_conversation(tid).context_snapshot
    assert "content_token_count" not in json.dumps(snapshot)


@pytest.mark.asyncio
async def test_plan_card_does_not_receive_its_assistant_messages_count(tmp_path, monkeypatch):
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace = tmp_path / "workspace"
    workspace.mkdir()

    async def respond(request, _, writer):
        frames = _responses([("reply", "final_answer", "Ready.\n<proposed_plan>\n# Steps\n</proposed_plan>\n")])
        frames[-1]["response"]["output"][0][METADATA] = {"content_token_count": 17}
        await send_sse(writer, frames)

    async with http_endpoint(respond) as endpoint:
        _write_phase_settings(settings, workspace, endpoint)
        async with _desktop_socket(workspace, tmp_path / "store") as (rpc, receive, events):
            tid = (await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture"))["thread"]["id"]
            await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": "Plan."}],
                      collaborationMode={"mode": "plan", "settings": {"model": "gpt-5.4"}})
            while (end := await receive()).get("method") != "turn/completed":
                pass
            assert end["params"]["turn"]["status"] == "completed"
            closed = [e["params"] for e in events if e.get("method") == "item/completed"]
            assert [(e["item"]["type"], e["contentTokenCount"]) for e in closed] == [
                ("userMessage", None), ("plan", None), ("agentMessage", 17),
            ]


@pytest.mark.asyncio
@pytest.mark.parametrize("retry", [False, True])
async def test_completion_count_stays_with_closed_item_across_retry_and_resume(tmp_path, monkeypatch, retry):
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace, store = tmp_path / "workspace", tmp_path / "store"
    workspace.mkdir()
    cases = [("commentary", "Working.", 0), ("commentary", "", 8), ("partial_answer", "Update.", 7),
             (None, "Still here.", 1 << 64), ("commentary", "A.", True), ("commentary", "B.", -1),
             ("commentary", "C.", 1.5), ("commentary", "D.", "4"), ("commentary", "E.", None),
             ("final_answer", "Done.", 23)]
    expected = [0, 8, 7, None, None, None, None, None, None, 23]
    messages = [(f"message-{n}", phase, text) for n, (phase, text, _) in enumerate(cases)]

    async def respond(request, _, writer):
        if request.index == 1:
            frames = _responses(messages)
            for n, item in enumerate(frames[-1]["response"]["output"]):
                item[METADATA] = {"turn_id": "fixture", "content_token_count": cases[n][2]}
            if retry:
                frames.pop()
        else:
            frames = _responses([(f"continue-{request.index}", "final_answer", "Next.")])
        await send_sse(writer, frames)

    async with http_endpoint(respond) as endpoint:
        _write_phase_settings(settings, workspace, endpoint)
        async with _desktop_socket(workspace, store) as (rpc, receive, events):
            tid = (await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture"))["thread"]["id"]
            await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": "Go."}])
            while (end := await receive()).get("method") != "turn/completed":
                pass
            assert end["params"]["turn"]["status"] == "completed"
            closed = [e["params"] for e in events if e.get("method") == "item/completed"]
            assert [e["item"]["id"] for e in closed[1:]] == [m[0] for m in messages] + (["continue-2"] if retry else [])
            assert [e["contentTokenCount"] for e in closed] == [None, *expected] + ([None] if retry else [])
            assert all("contentTokenCount" not in e["item"] for e in closed)
            assert all("contentTokenCount" not in e["params"] for e in events if e.get("method") == "item/started")
        snapshot = ConversationRepository(store).get_conversation(tid).context_snapshot
        assert "content_token_count" not in json.dumps(snapshot)
        async with _desktop_socket(workspace, store) as (rpc, receive, events):
            saved = await rpc("thread/resume", threadId=tid)
            assert "contentTokenCount" not in json.dumps(saved)
            await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": "Continue."}])
            while (end := await receive()).get("method") != "turn/completed":
                pass
            assert end["params"]["turn"]["status"] == "completed"
            assert [e["params"]["contentTokenCount"] for e in events if e.get("method") == "item/completed"] == [None, None]
        assert len(endpoint.requests) == 2 + int(retry)
        for request in endpoint.requests[1:]:
            assert "content_token_count" not in json.dumps(request.body)
            assert [i.get("id") for i in request.body["input"] if i.get("role") == "assistant"][:len(messages)] == [m[0] for m in messages]
