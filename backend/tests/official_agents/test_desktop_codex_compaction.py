"""Opt in with MINICODE_TEST_CODEX_CLI pointing at the desktop app-server binary.

Only model responses are controlled. Use an isolated test HOME, temporary
directory and an outbound network policy restricted to loopback.
"""
import asyncio
import json
import os
from contextlib import asynccontextmanager
from pathlib import Path
from unittest.mock import AsyncMock

import pytest

from backend.official_agents.codex_pool import CodexDaemonPool
from backend.official_agents.codex_runtime import run_codex
from backend.official_agents.compaction import compact_official_session
from backend.official_agents.transport import AgentProtocolError


def response_stream(index, text):
    item = {"type": "message", "id": f"msg_{index}", "role": "assistant", "status": "completed",
            "content": [{"type": "output_text", "text": text, "annotations": []}]}
    response = {"id": f"resp_{index}", "status": "completed", "output": [item],
                "usage": {"input_tokens": 108, "output_tokens": 9, "total_tokens": 117}}
    events = [
        {"type": "response.created", "response": {**response, "status": "in_progress", "output": []}},
        {"type": "response.output_item.added", "output_index": 0,
         "item": {**item, "status": "in_progress", "content": []}},
        {"type": "response.output_text.delta", "output_index": 0, "content_index": 0,
         "item_id": item["id"], "delta": text},
        {"type": "response.output_item.done", "output_index": 0, "item": item},
        {"type": "response.completed", "response": response},
    ]
    return "".join(f"event: {event['type']}\ndata: {json.dumps(event)}\n\n" for event in events).encode()


@asynccontextmanager
async def local_responses(replies):
    requests, errors = [], []

    async def receive(reader, writer):
        try:
            headers = await reader.readuntil(b"\r\n\r\n")
            assert headers.startswith(b"POST /v1/responses ")
            assert b"\r\nauthorization:" not in headers.lower()
            length = next(int(line.split(b":", 1)[1]) for line in headers.split(b"\r\n")
                          if line.lower().startswith(b"content-length:"))
            requests.append(json.loads(await reader.readexactly(length)))
            reply = replies[len(requests) - 1]
            if reply is None:
                status, mime = "401 Unauthorized", "application/json"
                body = b'{"error":{"message":"controlled 401","type":"authentication_error"}}'
            else:
                status, mime = "200 OK", "text/event-stream"
                body = response_stream(len(requests), reply)
            writer.write((f"HTTP/1.1 {status}\r\nContent-Type: {mime}\r\nConnection: close\r\n"
                          f"Content-Length: {len(body)}\r\n\r\n").encode() + body)
            await writer.drain()
        except (AssertionError, ValueError, IndexError, StopIteration, OSError, asyncio.IncompleteReadError) as exc:
            errors.append(exc)
        finally:
            writer.close()
            await writer.wait_closed()

    async with await asyncio.start_server(receive, "127.0.0.1", 0) as server:
        try:
            yield server.sockets[0].getsockname()[1], requests
        finally:
            assert not errors


@pytest.mark.asyncio
@pytest.mark.parametrize("reject_first", [False, True], ids=["direct", "retry-401"])
async def test_desktop_compaction_survives_restart(tmp_path, monkeypatch, reject_first):
    binary = os.environ.get("MINICODE_TEST_CODEX_CLI")
    if not binary:
        pytest.skip("Set MINICODE_TEST_CODEX_CLI to run the desktop binary against loopback")
    assert Path(binary).is_absolute() and Path(binary).is_file()
    home = tmp_path / "profile"
    home.mkdir()
    env = {key: str(home) for key in ("HOME", "CFFIXED_USER_HOME", "CODEX_HOME", "TMPDIR", "TMP", "TEMP",
                                      "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME")}
    env.update(PATH=os.environ["PATH"], NO_PROXY="127.0.0.1", CODEX_DISABLE_UPDATE_NOTIFIER="1")
    spec = {"provider": "codex", "command": binary, "args": ["app-server"], "env": env, "cwd": str(tmp_path),
            "permission_mode": "plan", "persistent": True, "connection_id": "desktop-loopback"}
    pool = CodexDaemonPool()
    monkeypatch.setattr("backend.official_agents.codex_pool.default_codex_pool", lambda: pool)
    emit, save = AsyncMock(), AsyncMock()
    approve = AsyncMock(side_effect=AssertionError("Unexpected tool approval"))

    async def turn(prompt, session_id):
        result = await run_codex(spec, prompt=prompt, model="gpt-5.4", session_id=session_id,
                                 emit=emit, approve=approve, save_session=save)
        assert result["status"] == "completed"

    replies = ["first-response", *([None] if reject_first else []), "retained-summary", "next-response"]
    async with local_responses(replies) as (port, requests), asyncio.timeout(35):
        (home / "config.toml").write_text(
            'model_provider = "local"\ncli_auth_credentials_store = "file"\ncheck_for_update_on_startup = false\n'
            '[model_providers.local]\nname = "Loopback"\nwire_api = "responses"\n'
            f'base_url = "http://127.0.0.1:{port}/v1"\nrequest_max_retries = 0\nstream_max_retries = 0\n',
            encoding="utf-8")
        try:
            await turn("initial message", None)
            thread = save.await_args.args[0]
            if reject_first:
                with pytest.raises(AgentProtocolError):
                    await compact_official_session(spec, session_id=thread, model="gpt-5.4")
            result = await compact_official_session(spec, session_id=thread, model="gpt-5.4")
            assert result["status"] == "completed"
            await pool.invalidate(spec["connection_id"])
            await turn("follow up after restart", thread)
        finally:
            await pool.aclose()

    assert len(requests) == len(replies)
    assert all("first-response" in json.dumps(request["input"]) for request in requests[1:-1])
    assert "retained-summary" in json.dumps(requests[-1]["input"])
    assert [call.args[0] for call in save.await_args_list] == [thread, thread]
    assert [event.data["delta"] for call in emit.await_args_list
            if (event := call.args[0]).type == "agent_message.delta"] == ["first-response", "next-response"]
    approve.assert_not_awaited()
