from __future__ import annotations

import asyncio
import hashlib
import json
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import httpx
import pytest
from fastapi import FastAPI

from backend.api import routes_health
from backend.app_server.protocol import INVALID_PARAMS, INVALID_REQUEST, JsonRpcError
from backend.app_server.service import AppServerService
from backend.conversations.repository import ConversationRepository
from backend.realtime.transport import RealtimeConfig


class _SessionStub:
    def __init__(self, notify_impl=None, send_request_impl=None) -> None:
        self.configured: dict[str, Any] | None = None
        self.notifications: list[tuple[str, dict[str, Any]]] = []
        self._notify_impl = notify_impl
        self._send_request_impl = send_request_impl
        self._next_id = 1

    def configure_initialize_state(self, **kwargs: Any) -> None:
        self.configured = dict(kwargs)

    def next_request_id(self) -> str:
        req_id = f"req_{self._next_id}"
        self._next_id += 1
        return req_id

    async def notify(self, method: str, params: dict[str, Any]) -> None:
        self.notifications.append((method, dict(params)))
        if self._notify_impl is not None:
            await self._notify_impl(method, params)

    async def send_request(self, method: str, params: dict[str, Any], **kwargs: Any) -> dict[str, Any]:
        if self._send_request_impl is not None:
            return await self._send_request_impl(method, params, **kwargs)
        return {"action": "accept", "content": {}}


async def _make_initialized_service(tmp_path: Path, *, mcp_manager: Any = None) -> tuple[AppServerService, _SessionStub]:
    service = AppServerService(
        repository=ConversationRepository(tmp_path / "store"),
        default_workspace=tmp_path,
        mcp_manager=mcp_manager,
    )
    session = _SessionStub()
    await service.handle_initialize(
        {"clientInfo": {"name": "Codex Desktop", "version": "1.0"}},
        session,  # type: ignore[arg-type]
    )
    service._sessions.add(session)  # type: ignore[arg-type]
    return service, session


@pytest.mark.asyncio
async def test_resolve_abandoned_elicitation_propagates_cancellation_and_completes_shielded_notify(tmp_path: Path) -> None:
    started = asyncio.Event()
    release = asyncio.Event()
    completed = asyncio.Event()

    async def slow_notify(_method: str, _params: dict[str, Any]) -> None:
        started.set()
        await release.wait()
        completed.set()

    service, session = await _make_initialized_service(tmp_path)
    session._notify_impl = slow_notify
    service._pending_mcp_elicitations[("srv", "42")] = {
        "thread_id": "t_1",
        "rpc_request_id": "rpc_42",
        "session": session,
        "req_task": None,
        "resolved": False,
    }

    task = asyncio.create_task(service.resolve_abandoned_elicitation("srv", "42"))
    await asyncio.wait_for(started.wait(), timeout=2.0)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task

    # Shielded notification continues running after caller cancellation.
    release.set()
    await asyncio.wait_for(completed.wait(), timeout=2.0)
    assert session.notifications == [
        ("serverRequest/resolved", {"threadId": "t_1", "requestId": "rpc_42"})
    ]


@pytest.mark.asyncio
async def test_resolve_abandoned_elicitation_contains_runtime_error_without_warning(tmp_path: Path) -> None:
    async def failing_notify(_method: str, _params: dict[str, Any]) -> None:
        raise RuntimeError("transport closed")

    service, session = await _make_initialized_service(tmp_path)
    session._notify_impl = failing_notify
    service._pending_mcp_elicitations[("srv", "7")] = {
        "thread_id": "t_7",
        "rpc_request_id": "rpc_7",
        "session": session,
        "req_task": None,
        "resolved": False,
    }

    assert await service.resolve_abandoned_elicitation("srv", "7") is True
    assert ("srv", "7") not in service._pending_mcp_elicitations


@pytest.mark.asyncio
async def test_handle_mcp_elicitation_consumes_background_notify_error_after_cancellation(tmp_path: Path) -> None:
    started = asyncio.Event()
    release = asyncio.Event()
    failed = asyncio.Event()

    async def slow_failing_notify(_method: str, _params: dict[str, Any]) -> None:
        started.set()
        await release.wait()
        failed.set()
        raise RuntimeError("late notify error")

    loop = asyncio.get_running_loop()
    loop_errors: list[dict[str, Any]] = []
    previous_handler = loop.get_exception_handler()
    loop.set_exception_handler(lambda _loop, ctx: loop_errors.append(ctx))
    try:
        service, session = await _make_initialized_service(tmp_path)
        session._notify_impl = slow_failing_notify

        task = asyncio.create_task(
            service._handle_mcp_elicitation({
                "_mcp_server_name": "srv",
                "mode": "form",
                "message": "Provide value",
                "requestedSchema": {"type": "object", "properties": {}},
            })
        )
        await asyncio.wait_for(started.wait(), timeout=2.0)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task

        release.set()
        await asyncio.wait_for(failed.wait(), timeout=2.0)
        # Allow done callback to run and ensure no unretrieved task exception.
        await asyncio.sleep(0.05)
        assert loop_errors == []
        assert service._pending_mcp_elicitations == {}
    finally:
        loop.set_exception_handler(previous_handler)


@pytest.mark.asyncio
async def test_handle_mcp_elicitation_cancellation_during_request_still_notifies_and_reraises(tmp_path: Path) -> None:
    req_started = asyncio.Event()
    req_cancelled = asyncio.Event()

    async def hanging_request(_method: str, _params: dict[str, Any], **_kwargs: Any) -> dict[str, Any]:
        req_started.set()
        try:
            await asyncio.Future()
        except asyncio.CancelledError:
            req_cancelled.set()
            raise

    async def failing_notify(_method: str, _params: dict[str, Any]) -> None:
        raise RuntimeError("socket gone")

    service, session = await _make_initialized_service(tmp_path)
    session._send_request_impl = hanging_request
    session._notify_impl = failing_notify

    task = asyncio.create_task(
        service._handle_mcp_elicitation({
            "_mcp_server_name": "srv",
            "mode": "form",
            "message": "Wait",
            "requestedSchema": {"type": "object", "properties": {}},
        })
    )
    await asyncio.wait_for(req_started.wait(), timeout=2.0)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task

    assert req_cancelled.is_set()
    assert len(session.notifications) == 1
    assert session.notifications[0][0] == "serverRequest/resolved"


@pytest.mark.asyncio
async def test_realtime_callbacks_track_admissions_and_guard_idle_unload(tmp_path: Path, monkeypatch) -> None:
    import backend.realtime.runtime as rt_mod

    connected_evt = asyncio.Event()
    stop_evt = asyncio.Event()

    class _FakeSocket:
        def __init__(self) -> None:
            self._sent_created = False

        async def recv(self) -> str:
            if not self._sent_created:
                self._sent_created = True
                return json.dumps({"type": "session.created", "session": {"id": "rt_sess_1"}})
            await stop_evt.wait()
            raise asyncio.CancelledError()

    async def fake_open(self) -> None:
        self.session_id = "rt_sess_1"
        self.socket = _FakeSocket()
        connected_evt.set()

    async def fake_close(self) -> None:
        stop_evt.set()

    monkeypatch.setattr(rt_mod.RealtimeConnection, "open", fake_open)
    monkeypatch.setattr(rt_mod.RealtimeConnection, "close", fake_close)

    service, session = await _make_initialized_service(tmp_path)
    started = await service.handle_thread_start({"cwd": str(tmp_path)}, session)  # type: ignore[arg-type]
    tid = started["thread"]["id"]

    monkeypatch.setattr(
        service,
        "_build_realtime_config_for_thread",
        lambda _record: RealtimeConfig(
            base_url="wss://realtime.example.invalid/v1/realtime",
            headers={},
            version="v2",
            model="gpt-4o-realtime-preview",
            configured=True,
            startup_context="",
        ),
    )

    # Plant a pending idle unload task before starting realtime.
    idle_task = asyncio.create_task(asyncio.sleep(60))
    service._idle_unloads[tid] = idle_task
    service._loaded_threads[tid] = 60.0

    await service.handle_thread_realtime_start(
        {"threadId": tid, "outputModality": "text", "version": "v2"},
        session,  # type: ignore[arg-type]
    )
    await asyncio.wait_for(connected_evt.wait(), timeout=2.0)

    owner = service.thread_runtime(service._store_id(), tid)
    runtime = owner.realtime_runtime
    assert runtime is not None and runtime.active is True
    # _active_changed() must have cancelled the pending idle unload on launch.
    assert tid not in service._idle_unloads
    await asyncio.gather(idle_task, return_exceptions=True)
    assert idle_task.cancelled()

    # Unsubscribe the session while realtime is active: idle unload must NOT be scheduled or execute.
    service._unsubscribe_thread(tid, session)  # type: ignore[arg-type]
    assert tid not in service._idle_unloads
    assert await service._unload_idle_thread(tid) is False

    # _track_admission must register the task in service._spawned_tasks and discard on completion.
    admission_gate = asyncio.Event()

    async def wait_admission() -> None:
        await admission_gate.wait()

    adm_task = asyncio.create_task(wait_admission())
    runtime.admissions.add(adm_task)
    runtime.track_admission(adm_task)
    assert adm_task in service._spawned_tasks

    # Even if runtime.active flips False, pending admission blocks idle unload.
    runtime.active = False
    assert await service._unload_idle_thread(tid) is False

    # Stop realtime: Batch 3 RealtimeRuntime.aclose() cancels and drains adm_task,
    # clears owner.realtime_runtime, removes adm_task from service._spawned_tasks,
    # and schedules idle unload once drained.
    runtime.active = True
    await service.handle_thread_realtime_stop({"threadId": tid}, session)  # type: ignore[arg-type]
    await asyncio.sleep(0)
    assert owner.realtime_runtime is None
    assert adm_task.done()
    assert adm_task.cancelled()
    assert adm_task not in service._spawned_tasks
    assert tid in service._idle_unloads

    await service.shutdown()


@pytest.mark.asyncio
async def test_mcp_status_list_upstream_schema_enums_and_ascii_cursor(tmp_path: Path) -> None:
    statuses = [
        {"name": "s_cancelled", "status": "cancelled", "auth_status": "unknown"},
        {"name": "s_canceled_us", "status": "canceled", "auth_status": "unsupported"},
        {"name": "s_disabled", "status": "offline", "enabled": False, "auth_status": "bearer_token"},
        {"name": "s_auth_req", "status": "error", "phase": "auth_required", "auth_status": "not_logged_in", "error": "401"},
        {"name": "s_failed_no_tools", "status": "error", "error": "boom", "auth_status": "oauth"},
        {"name": "s_failed_with_tools", "status": "error", "error": "stale", "auth_status": "oauth"},
    ]
    tools_map = {
        "s_failed_with_tools": [{"name": "cached_tool", "description": "d", "inputSchema": {"type": "object"}}],
    }

    class _FakeMcpManager:
        def get_all_status(self):
            return statuses

        def get_all_tools(self):
            return tools_map

        def get_server_config(self, _name: str):
            return None

        def get_client(self, _name: str):
            return None

    service, session = await _make_initialized_service(tmp_path, mcp_manager=_FakeMcpManager())
    result = await service.handle_mcp_status_list({}, session)  # type: ignore[arg-type]
    by_name = {item["name"]: item for item in result["data"]}

    expected_keys = {
        "name",
        "runtimeStatus",
        "pluginId",
        "httpOrigin",
        "serverInfo",
        "serverCapabilities",
        "toolListMeta",
        "tools",
        "toolsError",
        "resources",
        "resourceTemplates",
        "authStatus",
    }
    for item in by_name.values():
        assert set(item.keys()) == expected_keys
        assert "environmentId" not in item
        assert "resourcesError" not in item
        assert "resourceTemplatesError" not in item

    assert by_name["s_cancelled"]["runtimeStatus"] == "cancelled"
    assert by_name["s_cancelled"]["authStatus"] == "unknown"
    assert by_name["s_canceled_us"]["runtimeStatus"] == "cancelled"
    assert by_name["s_canceled_us"]["authStatus"] == "unsupported"
    assert by_name["s_disabled"]["runtimeStatus"] == "disabled"
    assert by_name["s_disabled"]["authStatus"] == "bearerToken"
    assert by_name["s_auth_req"]["runtimeStatus"] == "authenticationRequired"
    assert by_name["s_auth_req"]["authStatus"] == "notLoggedIn"
    assert by_name["s_failed_no_tools"]["runtimeStatus"] == "failed"
    assert by_name["s_failed_no_tools"]["toolsError"] == "boom"
    assert by_name["s_failed_no_tools"]["authStatus"] == "oAuth"
    assert by_name["s_failed_with_tools"]["runtimeStatus"] == "failed"
    assert by_name["s_failed_with_tools"]["toolsError"] is None

    # codex-rs mcp_processor.rs:552-558 returns INVALID_REQUEST for unparseable cursor strings.
    with pytest.raises(JsonRpcError) as exc_info:
        await service.handle_mcp_status_list({"cursor": "²"}, session)  # type: ignore[arg-type]
    assert exc_info.value.code == INVALID_REQUEST
    assert exc_info.value.message == "invalid cursor: ²"


@pytest.mark.asyncio
async def test_readyz_and_doctor_report_http_auth_and_trust_gates(tmp_path: Path, monkeypatch) -> None:
    app = FastAPI()
    app.include_router(routes_health.router)

    secret = "private-bridge-secret"
    runtime_token = "rt-token-batch2"
    endpoint = "http://127.0.0.1:9347"
    expected_fp = hashlib.sha256(f"{endpoint}\0{secret}".encode("utf-8")).hexdigest()

    monkeypatch.setenv("MINICODE_RUNTIME_TOKEN", runtime_token)
    monkeypatch.setenv("MINICODE_EMBEDDED_BROWSER_ENDPOINT", endpoint)
    monkeypatch.setenv("MINICODE_EMBEDDED_BROWSER_TOKEN", secret)
    monkeypatch.setattr(routes_health._state, "bootstrap", SimpleNamespace(config=object()))

    untrusted_ws = tmp_path / "untrusted"
    trusted_ws = tmp_path / "trusted"
    untrusted_ws.mkdir()
    trusted_ws.mkdir()
    (untrusted_ws / ".minicode").mkdir()
    (untrusted_ws / ".minicode" / "mcp.json").write_text("{invalid", encoding="utf-8")

    monkeypatch.setattr(
        "backend.workspace.trust.is_workspace_trusted",
        lambda path: Path(path).resolve() == trusted_ws.resolve(),
    )

    transport = httpx.ASGITransport(app=app, client=("127.0.0.1", 50000))
    async with httpx.AsyncClient(transport=transport, base_url="http://127.0.0.1:8000") as client:
        # Unauthenticated /readyz returns readiness without fingerprint.
        r_unauth = await client.get("/readyz")
        assert r_unauth.status_code == 200
        assert r_unauth.json() == {"status": "ok", "ready": True}
        assert "desktop_bridge_fingerprint" not in r_unauth.json()

        # Wrong token also omits fingerprint.
        r_wrong = await client.get("/readyz", headers={"x-minicode-token": "wrong"})
        assert r_wrong.status_code == 200
        assert "desktop_bridge_fingerprint" not in r_wrong.json()

        # Valid x-minicode-token and Bearer token both include exact fingerprint.
        for headers in (
            {"x-minicode-token": runtime_token},
            {"authorization": f"Bearer {runtime_token}"},
        ):
            r_auth = await client.get("/readyz", headers=headers)
            assert r_auth.status_code == 200
            assert r_auth.json()["desktop_bridge_fingerprint"] == expected_fp

        # Untrusted workspace rejected by /api/doctor/report with 403.
        r_untrusted = await client.get("/api/doctor/report", params={"workspace": str(untrusted_ws)})
        assert r_untrusted.status_code == 403
        assert "not trusted" in r_untrusted.json()["detail"].lower()

        # Trusted workspace accepted by /api/doctor/report.
        r_trusted = await client.get("/api/doctor/report", params={"workspace": str(trusted_ws)})
        assert r_trusted.status_code == 200
        body = r_trusted.json()
        assert "report" in body and "tags" in body
        assert body["report"]["schemaVersion"] == 1
        assert "doctor_overall_status" in body["tags"]

    # Tokenless mode: remote host and hostile origin omit fingerprint; loopback without Origin includes it.
    monkeypatch.delenv("MINICODE_RUNTIME_TOKEN", raising=False)
    remote_transport = httpx.ASGITransport(app=app, client=("10.0.0.5", 50000))
    async with httpx.AsyncClient(transport=remote_transport, base_url="http://10.0.0.5:8000") as client:
        r_remote = await client.get("/readyz")
        assert r_remote.status_code == 200
        assert "desktop_bridge_fingerprint" not in r_remote.json()

    async with httpx.AsyncClient(transport=transport, base_url="http://127.0.0.1:8000") as client:
        r_evil = await client.get("/readyz", headers={"origin": "https://evil.example"})
        assert r_evil.status_code == 200
        assert "desktop_bridge_fingerprint" not in r_evil.json()

        r_local = await client.get("/readyz")
        assert r_local.status_code == 200
        assert r_local.json()["desktop_bridge_fingerprint"] == expected_fp
