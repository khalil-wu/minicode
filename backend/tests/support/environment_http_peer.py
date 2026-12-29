"""WebSocket peer for executor HTTP requests and streamed response bodies."""
from __future__ import annotations

import asyncio
import base64
import json
from contextlib import asynccontextmanager

from websockets.asyncio.server import serve

from backend.environments import EnvironmentManager
from backend.tests.support.environment_peer import configure_remote


async def send_http_reply(socket, message, *, status=200, body=b"", headers=()):
    await socket.send(json.dumps({"id": message["id"], "result": {
        "status": status, "headers": list(headers), "bodyBase64": base64.b64encode(body).decode("ascii"),
    }}))


async def send_body_delta(socket, request_id, seq, chunk=b"", *, done=False, error=None):
    await socket.send(json.dumps({"method": "http/request/bodyDelta", "params": {
        "requestId": request_id, "seq": seq, "deltaBase64": base64.b64encode(chunk).decode("ascii"),
        "done": done, "error": error,
    }}))


@asynccontextmanager
async def http_environment(tmp_path, http_handler, *, env_capability=True):
    requests, tasks = [], []

    async def peer(socket):
        async for raw in socket:
            message = json.loads(raw)
            requests.append(message)
            method = message["method"]
            if method == "initialized":
                continue
            if method == "initialize":
                result = {"sessionId": "http-session", "environmentInfo": {"providerId": "owned-http-peer",
                          "capabilities": {"httpHeaderEnvVars": env_capability}}}
            elif method == "http/request":
                tasks.append(asyncio.create_task(http_handler(socket, message)))
                continue
            elif method == "environment/info":
                result = {"providerId": "owned-http-peer", "capabilities": {"httpHeaderEnvVars": env_capability}}
            else:
                result = {"status": "ready"}
            await socket.send(json.dumps({"id": message["id"], "result": result}))

    async with serve(peer, "127.0.0.1", 0) as server:
        configure_remote(tmp_path, {"url": f"ws://127.0.0.1:{server.sockets[0].getsockname()[1]}"})
        manager = EnvironmentManager(tmp_path)
        try:
            yield manager, manager.get_environment("remote"), requests
        finally:
            await manager.close()
            for task in tasks:
                if not task.done():
                    task.cancel()
            results = await asyncio.gather(*tasks, return_exceptions=True)
            failures = [result for result in results if isinstance(result, Exception)]
            if failures:
                raise ExceptionGroup("owned HTTP peer failed", failures)
