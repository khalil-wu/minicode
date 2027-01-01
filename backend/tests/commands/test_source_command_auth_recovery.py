"""Real Source HTTP/provider command boundaries for one unauthorized recovery."""
from __future__ import annotations

import asyncio
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import socket
import threading

import httpx
import psutil
import pytest

from backend.application_network import (
    ApplicationNetworkController, ApplicationNetworkDenied, DestinationPolicy,
    SourceHttpOptions, application_http_client,
)
from backend.config import load_llm_settings
from backend.config_helpers import LLMSettings
from backend.llm.base import LLMMessage, LLMTurnContext, SideQueryOptions, StreamEventType
from backend.llm.command_auth import CommandBearerAuth, bind_auth_recovery_listener, command_auth_config
from backend.llm.native_compaction import native_compaction_windows
from backend.llm.openai_adapter import OpenAIAdapter, _openai_http_stream
from backend.network.native import SOURCE_COMMIT, SourceHttpStatusError, SourceTransportError
from backend.tests.providers.test_gcp_provider_chain import settings_for, token_command


@contextmanager
def recovery_endpoint(*, statuses=(401,), rejected_barrier=0, drop_after_delta=False):
    requests = []
    lock = threading.Lock()
    barrier = threading.Barrier(rejected_barrier) if rejected_barrier else None

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def do_POST(self):
            raw = self.rfile.read(int(self.headers["Content-Length"]))
            body = json.loads(raw)
            with lock:
                requests.append((self.path, dict(self.headers), raw, body))
                index = len(requests) - 1
            if barrier is not None and index < rejected_barrier:
                barrier.wait(timeout=5)
            status = statuses[index] if index < len(statuses) else 200
            if status != 200:
                result = b'{"message":"expired-command-token"}'
                media = "application/json"
            else:
                response = {"id": "response-fixture", "status": "completed", "model": body["model"],
                    "output": [{"id": "message-fixture", "type": "message", "role": "assistant", "status": "completed",
                        "content": [{"type": "output_text", "text": "RECOVERED", "annotations": []}]}],
                    "usage": {"input_tokens": 10, "output_tokens": 3, "total_tokens": 13}}
                if self.path == "/v1/responses/compact":
                    response["output"] = [{"id": "cmp-one", "type": "compaction", "encrypted_content": "opaque-state"}]
                if body.get("stream"):
                    events = [{"type": "response.output_text.delta", "item_id": "message-fixture",
                        "output_index": 0, "content_index": 0, "delta": "RECOVERED"}]
                    if not drop_after_delta:
                        events.append({"type": "response.completed", "response": response})
                    result = "".join("data: " + json.dumps(event) + "\n\n" for event in events).encode()
                    media = "text/event-stream"
                else:
                    result, media = json.dumps(response).encode(), "application/json"
            self.send_response(status)
            self.send_header("Content-Type", media)
            self.send_header("X-Request-Id", "source-auth-fixture")
            self.send_header("Content-Length", str(len(result) + (100 if drop_after_delta and status == 200 else 0)))
            self.end_headers()
            self.wfile.write(result)
            self.wfile.flush()
            if drop_after_delta and status == 200:
                self.connection.shutdown(socket.SHUT_WR)

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_port}/v1", requests
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


def command_adapter(tmp_path, url, *, policy=None):
    config = {"base_url": url, "auth": token_command(tmp_path, interval=0), "proxy_mode": "direct"}
    return OpenAIAdapter(load_llm_settings(settings_for(config), cwd=tmp_path), network_policy=policy)


def assert_token_retry(requests, tmp_path, *, path="/v1/responses"):
    assert len(requests) == 2
    headers = [httpx.Headers(row[1]) for row in requests]
    assert [header["authorization"] for header in headers] == ["Bearer token-1", "Bearer token-2"]
    assert requests[0][0] == requests[1][0] == path
    assert requests[0][2] == requests[1][2]
    assert {key: value for key, value in headers[0].items() if key != "authorization"} == {
        key: value for key, value in headers[1].items() if key != "authorization"}
    assert "minicode.command_auth" not in headers[0]
    assert "minicode.command_auth" not in requests[0][3]
    assert (tmp_path / "calls.json").read_text() == "2"


@pytest.mark.asyncio
@pytest.mark.parametrize("route", ["stream", "side", "nonstream", "prepared"])
async def test_real_responses_callers_recover_without_rebuilding_or_reaccounting(tmp_path, route):
    class Hooks:
        requests = 0
        headers = 0

        async def emit_before_provider_request(self, payload):
            self.requests += 1
            return payload

        async def emit_before_provider_headers(self, headers):
            self.headers += 1
            headers["X-Hook-Fixture"] = "retained"

    hooks = Hooks()
    phases = []
    with recovery_endpoint() as (url, requests):
        adapter = command_adapter(tmp_path, url)
        transport = adapter._http_client._transport
        messages = [LLMMessage(role="user", content="one prepared request")]
        turn = LLMTurnContext(lifecycle_runtime=hooks)
        try:
            with bind_auth_recovery_listener(lambda phase, provider, message: phases.append((phase, provider, message))):
                if route == "stream":
                    events = [event async for event in adapter.stream_chat(messages, metadata=turn.request_metadata())]
                    assert any(event.type == StreamEventType.TEXT_CHUNK and event.content == "RECOVERED" for event in events)
                    assert sum(event.type == StreamEventType.DONE for event in events) == 1
                    assert not any(event.type == StreamEventType.ERROR for event in events)
                elif route == "side":
                    assert await adapter.side_query(messages, options=SideQueryOptions(operation="side_query"), turn_context=turn) == "RECOVERED"
                    assert len(turn.side_call_records) == 1
                    record = turn.side_call_records[0]
                    assert record["attempts"] == 1 and record["retry_count"] == 0
                    assert len(record["requests"]) == 1 and turn.usage.output_tokens == 3
                elif route == "nonstream":
                    response = await adapter._create_responses_request({"model": "gpt-6-astra", "input": [], "stream": False},
                        metadata=turn.request_metadata())
                    assert response.status == "completed"
                else:
                    sent, headers = await adapter._prepare_http_request({"model": "gpt-6-astra", "input": [], "stream": True},
                        metadata=turn.request_metadata(), base_headers=adapter._responses_headers())
                    original = json.dumps((sent, headers), sort_keys=True)
                    events = [event async for event in adapter._emit_responses_http_stream_events(sent,
                        metadata=turn.request_metadata(), prepared=(sent, headers))]
                    assert any(getattr(event, "type", "") == "response.completed" for event in events)
                    assert json.dumps((sent, headers), sort_keys=True) == original
            assert hooks.requests == hooks.headers == 1
            assert [phase for phase, _, _ in phases] == ["started", "completed"]
            assert all("token-" not in message for _, _, message in phases)
            assert not transport.requests
        finally:
            await adapter.aclose()
        assert transport.closed and not transport.requests
        assert_token_retry(requests, tmp_path)


@pytest.mark.asyncio
@pytest.mark.parametrize("second_status", [200, 401])
async def test_legacy_compact_refreshes_only_the_original_request_once(tmp_path, second_status):
    config = command_auth_config(token_command(tmp_path, interval=0), cwd=tmp_path)
    with recovery_endpoint(statuses=(401, second_status)) as (url, requests):
        adapter = OpenAIAdapter(LLMSettings(provider="custom", api_key="", base_url=url, model="gpt-6-astra",
            wire_api="responses", proxy_mode="direct", native_compaction=True, command_auth=config))
        turn = LLMTurnContext()
        phases = []
        try:
            with bind_auth_recovery_listener(lambda phase, *_args: phases.append(phase)):
                messages = [LLMMessage(role="user", content="retain these constraints")]
                if second_status == 401:
                    with pytest.raises(SourceHttpStatusError) as failure:
                        await adapter.compact_context(messages, turn_context=turn)
                    assert failure.value.status_code == 401
                else:
                    result = await adapter.compact_context(messages, turn_context=turn)
                    assert native_compaction_windows(result)[0]["output"] == [
                        {"id": "cmp-one", "type": "compaction", "encrypted_content": "opaque-state"}]
                    assert turn.usage.input_tokens == 10 and turn.usage.output_tokens == 3
            assert phases == ["started", "completed"]
            assert len(turn.side_call_records) == 1
            assert turn.side_call_records[0]["attempts"] == 1
            assert not adapter._http_client._transport.requests
        finally:
            await adapter.aclose()
        assert_token_retry(requests, tmp_path, path="/v1/responses/compact")


@pytest.mark.asyncio
async def test_legacy_compact_static_key_is_not_retried(tmp_path):
    with recovery_endpoint() as (url, requests):
        adapter = OpenAIAdapter(LLMSettings(provider="custom", api_key="fixture-static", base_url=url,
            model="gpt-6-astra", wire_api="responses", proxy_mode="direct", native_compaction=True))
        try:
            with pytest.raises(SourceHttpStatusError) as failure:
                await adapter.compact_context([LLMMessage(role="user", content="private")])
            assert failure.value.status_code == 401
        finally:
            await adapter.aclose()
        assert len(requests) == 1 and requests[0][0] == "/v1/responses/compact"
        assert httpx.Headers(requests[0][1])["authorization"] == "Bearer fixture-static"
        assert not (tmp_path / "calls.json").exists()


@pytest.mark.asyncio
async def test_legacy_compact_cannot_refresh_another_credential_owner(tmp_path):
    config = command_auth_config(token_command(tmp_path, interval=0), cwd=tmp_path)
    issuing, other = CommandBearerAuth(config), CommandBearerAuth(config)
    with recovery_endpoint() as (url, requests):
        async with application_http_client(url, proxy_mode="direct", auth=issuing,
                source_options=SourceHttpOptions(codex_default_headers=False)) as client:
            settings = LLMSettings(provider="custom", api_key="", base_url=url, model="gpt-6-astra",
                wire_api="responses", proxy_mode="direct", native_compaction=True)
            adapter = OpenAIAdapter(settings, http_client=client, request_auth=other)
            try:
                with pytest.raises(SourceHttpStatusError) as failure:
                    await adapter.compact_context([LLMMessage(role="user", content="private")])
                assert failure.value.status_code == 401
            finally:
                await adapter.aclose()
        assert len(requests) == 1 and requests[0][0] == "/v1/responses/compact"
        assert httpx.Headers(requests[0][1])["authorization"] == "Bearer token-1"
        assert (tmp_path / "calls.json").read_text() == "1"
        assert other._token is None and other._generation == 0


@pytest.mark.asyncio
@pytest.mark.parametrize("statuses", [(401, 401), (403,), (503,)])
async def test_exhausted_or_other_native_status_retains_typed_error(tmp_path, statuses):
    with recovery_endpoint(statuses=statuses) as (url, requests):
        adapter = command_adapter(tmp_path, url)
        try:
            with pytest.raises(SourceHttpStatusError) as failure:
                await adapter.simple_chat([LLMMessage(role="user", content="same request")])
            assert failure.value.status_code == statuses[-1]
            assert failure.value.data["sourceCommit"] == SOURCE_COMMIT
            assert failure.value.data["body"] == '{"message":"expired-command-token"}'
            assert failure.value.response.headers["x-request-id"] == "source-auth-fixture"
            assert not adapter._http_client._transport.requests
        finally:
            await adapter.aclose()
        assert len(requests) == len(statuses)
        assert (tmp_path / "calls.json").read_text() == str(len(statuses))


@pytest.mark.asyncio
async def test_native_unauthorized_without_command_auth_does_not_retry(tmp_path):
    with recovery_endpoint() as (url, requests):
        adapter = OpenAIAdapter(LLMSettings(provider="custom", api_key="", base_url=url, model="gpt-6-astra",
            wire_api="responses", proxy_mode="direct"))
        try:
            with pytest.raises(SourceHttpStatusError) as failure:
                await adapter._create_responses_http({"model": "gpt-6-astra", "input": []})
            assert failure.value.status_code == 401
        finally:
            await adapter.aclose()
        assert len(requests) == 1 and not (tmp_path / "calls.json").exists()


@pytest.mark.asyncio
async def test_native_rejected_request_cannot_refresh_another_command_owner(tmp_path):
    config = command_auth_config(token_command(tmp_path, interval=0), cwd=tmp_path)
    issuing, other = CommandBearerAuth(config), CommandBearerAuth(config)
    with recovery_endpoint() as (url, requests):
        async with application_http_client(url, proxy_mode="direct", auth=issuing,
                source_options=SourceHttpOptions(codex_default_headers=False)) as client:
            with pytest.raises(SourceHttpStatusError):
                async with _openai_http_stream(client, "POST", url + "/responses", headers={},
                        json_payload={"model": "gpt-6-astra", "input": []}, request_auth=other):
                    pytest.fail("A different command owner cannot recover this request")
        assert len(requests) == 1 and (tmp_path / "calls.json").read_text() == "1"
        assert other._token is None and other._generation == 0


@pytest.mark.asyncio
async def test_simultaneous_rejected_generation_refreshes_actual_command_only_once(tmp_path):
    with recovery_endpoint(statuses=(401, 401), rejected_barrier=2) as (url, requests):
        adapter = command_adapter(tmp_path, url)
        try:
            messages = [LLMMessage(role="user", content="same simultaneous request")]
            assert await asyncio.gather(adapter.simple_chat(messages), adapter.simple_chat(messages)) == ["RECOVERED"] * 2
            assert not adapter._http_client._transport.requests
        finally:
            await adapter.aclose()
        assert [httpx.Headers(row[1])["authorization"] for row in requests] == ["Bearer token-1"] * 2 + ["Bearer token-2"] * 2
        assert len({row[2] for row in requests}) == 1
        assert (tmp_path / "calls.json").read_text() == "2"


@pytest.mark.asyncio
async def test_real_failed_refresh_does_not_resend_rejected_token(tmp_path):
    with recovery_endpoint() as (url, requests):
        adapter = command_adapter(tmp_path, url)
        await adapter._provider_request_auth.token()
        (tmp_path / "token.py").write_text("import sys;sys.exit(3)")
        try:
            with pytest.raises(OSError, match="exited with 3") as failure:
                await adapter.simple_chat([LLMMessage(role="user", content="do not reuse")])
            assert isinstance(failure.value.__context__, SourceHttpStatusError)
            assert adapter._provider_request_auth._token is None
            assert not adapter._http_client._transport.requests
        finally:
            await adapter.aclose()
        assert len(requests) == 1 and httpx.Headers(requests[0][1])["authorization"] == "Bearer token-1"


@pytest.mark.asyncio
@pytest.mark.parametrize("boundary", ["cancel", "revoke"])
async def test_refresh_in_flight_stops_command_and_never_resends(tmp_path, boundary):
    controller = ApplicationNetworkController()
    controller.publish(0, DestinationPolicy())
    with recovery_endpoint() as (url, requests):
        adapter = command_adapter(tmp_path, url, policy=controller.policy.for_current_generation())
        script = tmp_path / "token.py"
        script.write_text("import os,pathlib,time\np=pathlib.Path('calls.json')\n"
            "n=int(p.read_text())+1 if p.exists() else 1\np.write_text(str(n))\n"
            "if n>1:\n pathlib.Path('refresh-pid').write_text(str(os.getpid()))\n time.sleep(60)\nprint('token-'+str(n))\n")
        task = asyncio.create_task(adapter.simple_chat([LLMMessage(role="user", content="cancel refresh")]))
        pid_file = tmp_path / "refresh-pid"
        try:
            for _ in range(200):
                if pid_file.exists():
                    break
                if task.done():
                    await task
                await asyncio.sleep(.01)
            assert pid_file.exists()
            pid = int(pid_file.read_text())
            if boundary == "cancel":
                task.cancel()
            else:
                controller.invalidate()
            with pytest.raises(asyncio.CancelledError if boundary == "cancel" else ApplicationNetworkDenied):
                await task
            assert not psutil.pid_exists(pid)
            assert adapter._provider_request_auth._token is None
            assert not adapter._http_client._transport.requests
        finally:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
            await adapter.aclose()
        assert len(requests) == 1 and (tmp_path / "calls.json").read_text() == "2"


@pytest.mark.asyncio
@pytest.mark.parametrize("boundary", ["cancel", "revoke"])
async def test_completed_refresh_cannot_resend_after_cancellation_or_revocation(tmp_path, boundary):
    controller = ApplicationNetworkController()
    controller.publish(0, DestinationPolicy())
    with recovery_endpoint() as (url, requests):
        adapter = command_adapter(tmp_path, url, policy=controller.policy.for_current_generation())
        task = None

        def recovered(phase, _provider, _message):
            if phase == "completed":
                if boundary == "cancel":
                    task.cancel()
                else:
                    controller.invalidate()

        try:
            with bind_auth_recovery_listener(recovered):
                task = asyncio.create_task(adapter.simple_chat([LLMMessage(role="user", content="cancel before replay")]))
                with pytest.raises(asyncio.CancelledError if boundary == "cancel" else ApplicationNetworkDenied):
                    await task
            assert not adapter._http_client._transport.requests
        finally:
            await adapter.aclose()
        assert len(requests) == 1 and (tmp_path / "calls.json").read_text() == "2"


@pytest.mark.asyncio
async def test_real_stream_disconnect_after_first_delta_never_refreshes_or_replays(tmp_path):
    with recovery_endpoint(statuses=(), drop_after_delta=True) as (url, requests):
        adapter = command_adapter(tmp_path, url)
        deltas, phases = [], []
        try:
            with bind_auth_recovery_listener(lambda phase, *_args: phases.append(phase)):
                with pytest.raises(SourceTransportError):
                    async for event in adapter._emit_responses_http_stream_events({"model": "gpt-6-astra", "input": [], "stream": True}):
                        if getattr(event, "type", "") == "response.output_text.delta":
                            deltas.append(event.delta)
            assert deltas == ["RECOVERED"] and phases == []
            assert not adapter._http_client._transport.requests
        finally:
            await adapter.aclose()
        assert len(requests) == 1 and (tmp_path / "calls.json").read_text() == "1"


@pytest.mark.asyncio
async def test_ordinary_httpx_unauthorized_still_uses_same_command_owner(tmp_path):
    auth = CommandBearerAuth(command_auth_config(token_command(tmp_path, interval=0), cwd=tmp_path))
    with recovery_endpoint() as (url, requests):
        async with httpx.AsyncClient(auth=auth) as client:
            assert (await client.post(url + "/responses", json={"model": "gpt-6-astra", "input": []})).status_code == 200
        assert_token_retry(requests, tmp_path)
