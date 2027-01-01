"""Compare MiniCode with the installed Codex desktop app-server using only loopback."""
from __future__ import annotations

import asyncio
import json
import os
from pathlib import Path
from uuid import uuid4

import pytest
from websockets.asyncio.server import serve
from websockets.exceptions import ConnectionClosed

from backend.realtime.prompts import backend_prompt
from backend.realtime.protocol import Start, voices
from backend.realtime.transport import RealtimeConfig, RealtimeConnection


@pytest.mark.asyncio
async def test_desktop_voice_catalog_and_real_session_updates(tmp_path):
    binary = os.environ.get("MINICODE_TEST_CODEX_CLI")
    if not binary:
        pytest.skip("Set MINICODE_TEST_CODEX_CLI to the installed desktop CLI")
    assert Path(binary).is_absolute() and Path(binary).is_file()
    profile = tmp_path / "profile"
    profile.mkdir()
    env = {key: str(profile) for key in ("HOME", "CFFIXED_USER_HOME", "CODEX_HOME", "TMPDIR", "TMP", "TEMP",
                                          "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME")}
    env.update(PATH=os.environ["PATH"], GIT_ALLOW_PROTOCOL="file", GIT_TERMINAL_PROMPT="0",
               CODEX_DISABLE_UPDATE_NOTIFIER="1", OPENAI_API_KEY="loopback-only", NO_PROXY="127.0.0.1,localhost",
               HTTP_PROXY="http://127.0.0.1:1", HTTPS_PROXY="http://127.0.0.1:1")
    received = asyncio.Queue()

    async def capture(socket):
        try:
            async for frame in socket:
                payload = json.loads(frame)
                # The desktop runtime can prewarm /responses on a separate socket.
                if payload.get("type") == "session.update":
                    await received.put((socket.request.path, socket.request.headers.get("openai-alpha"), payload))
                    if socket.request.path.startswith("/v1/live?"):
                        await socket.send(json.dumps({"type": "session.started", "session": {"id": "loopback-voice"}}))
        except ConnectionClosed:
            pass

    async with serve(capture, "127.0.0.1", 0, close_timeout=1) as server:
        base = f"http://127.0.0.1:{server.sockets[0].getsockname()[1]}/v1"
        env["OPENAI_BASE_URL"] = base
        (profile / "config.toml").write_text(
            f'openai_base_url = "{base}"\nexperimental_realtime_ws_base_url = "{base}"\n'
            '[features]\nrealtime_conversation = true\n', encoding="utf-8",
        )
        cli = await asyncio.create_subprocess_exec(
            binary, "app-server", "--listen", "stdio://", env=env, cwd=tmp_path,
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
        )

        async def request(method, params, request_id=None):
            record = {"method": method, "params": params}
            if request_id is not None:
                record["id"] = request_id
            cli.stdin.write((json.dumps(record) + "\n").encode())
            await cli.stdin.drain()
            if request_id is None:
                return
            async with asyncio.timeout(10):
                while True:
                    line = await cli.stdout.readline()
                    assert line, "Desktop app-server closed before replying"
                    reply = json.loads(line)
                    if reply.get("id") == request_id:
                        assert "error" not in reply, reply.get("error")
                        return reply["result"]

        try:
            await request("initialize", {"clientInfo": {"name": "MiniCode", "version": "1.0.0"},
                                         "capabilities": {"experimentalApi": True}}, 1)
            await request("initialized", {})
            assert await request("thread/realtime/listVoices", {"threadId": str(uuid4())}, 2) == voices()
            for i, version in enumerate(("v1", "v2", "v3")):
                thread = await request("thread/start", {
                    "cwd": str(tmp_path), "ephemeral": True, "approvalPolicy": "never", "sandbox": "read-only",
                }, 3 + i * 3)
                thread_id = thread["thread"]["id"]
                params = {"threadId": thread_id, "outputModality": "audio", "version": version,
                          "transport": {"type": "websocket"}, "includeStartupContext": False}
                await request("thread/realtime/start", params, 4 + i * 3)
                reference = await asyncio.wait_for(received.get(), 5)
                await request("thread/realtime/stop", {"threadId": thread_id}, 5 + i * 3)
                start = Start.model_validate(params)
                config = RealtimeConfig(base, {}, version=version, proxy_mode="disabled")
                connection = RealtimeConnection(config, start, backend_prompt(start, config))
                try:
                    await asyncio.wait_for(connection.open(), 5)
                    actual = await asyncio.wait_for(received.get(), 5)
                    assert actual == reference
                finally:
                    await connection.close()
        finally:
            cli.stdin.close()
            try:
                await asyncio.wait_for(cli.wait(), 4)
            except asyncio.TimeoutError:
                cli.kill()
                await cli.wait()
